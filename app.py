"""
NestPi — Smart Home Dashboard
Flask backend serving real data: weather from Open-Meteo, news from RSS feeds,
persistent tasks/devices/layout via JSON files.
"""

import html as html_lib
import json
import math
import os
import random
import re
import shutil
import subprocess
import time
import socket
import hashlib
import secrets
import threading
from pathlib import Path
from datetime import datetime
from struct import pack, unpack

import requests
import feedparser
from flask import Flask, render_template, jsonify, request, Response, stream_with_context
from werkzeug.utils import secure_filename

import voice_assistant

# ── Kasa Local Protocol (TP-Link XOR TCP, port 9999) ──

def _kasa_xor(data, key=171):
    result = bytearray()
    for byte in data:
        key = key ^ byte
        result.append(key)
    return bytes(result)

def kasa_send(ip, command, port=9999, timeout=5, retries=3):
    """Send an XOR-encrypted JSON command to a Kasa device and return the response.
    Retries up to `retries` times with short backoff (0.5s, 1s) for dropped connections."""
    payload = json.dumps(command).encode("utf-8")
    encrypted = pack(">I", len(payload)) + _kasa_xor(payload)
    last_exc = None
    delays = [0.5, 1.0]
    for attempt in range(retries):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.settimeout(timeout)
                sock.connect((ip, port))
                sock.sendall(encrypted)
                raw = b""
                while True:
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    raw += chunk
            length = unpack(">I", raw[:4])[0]
            return json.loads(_kasa_xor(raw[4:4+length], key=171))
        except Exception as e:
            last_exc = e
            if attempt < len(delays):
                time.sleep(delays[attempt])
    raise last_exc

def kasa_set_state(ip, **kwargs):
    """Set light state on a Kasa bulb/strip. kwargs: on_off, brightness, hue, saturation, color_temp."""
    state = {k: v for k, v in kwargs.items() if v is not None}
    return kasa_send(ip, {
        "smartlife.iot.smartbulb.lightingservice": {
            "transition_light_state": state
        }
    })

def _kasa_fire(ip, state, name):
    """Send a Kasa command in a background thread (non-blocking)."""
    try:
        kasa_set_state(ip, **state)
    except Exception as e:
        print(f"[Kasa] {name}: {e}")

def _url_fire(url, name):
    """Send an HTTP device command in a background thread (non-blocking)."""
    try:
        requests.get(url, timeout=3)
    except Exception as e:
        print(f"[Device] URL failed for {name}: {e}")


app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 10 * 1024 * 1024  # 10 MB upload limit


@app.after_request
def _no_cache_static(resp):
    """The kiosk is a long-lived WebKit window, so its HTTP cache would otherwise
    serve stale app.js/style.css after a live-reload. Force revalidation of every
    /static asset (paired with ?v= cache-busting in index.html) so updated code
    actually loads on screen."""
    if request.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    return resp

# Module-level lock protecting all JSON file writes
_file_lock = threading.Lock()

# ── Paths ──
DATA_DIR = Path(__file__).parent / "data"
LAYOUT_FILE   = DATA_DIR / "layout.json"
TASKS_FILE    = DATA_DIR / "tasks.json"
DEVICES_FILE  = DATA_DIR / "devices.json"
SETTINGS_FILE = DATA_DIR / "settings.json"
STREAK_FILE   = DATA_DIR / "streak.json"
ALARM_FILE    = DATA_DIR / "alarm.json"

STATIC_DIR      = Path(__file__).parent / "static"
BACKGROUNDS_DIR = STATIC_DIR / "backgrounds"
BACKGROUNDS_DIR.mkdir(parents=True, exist_ok=True)

# ── Settings defaults ──
DEFAULT_SETTINGS = {
    "tempUnit":        "F",
    # Colors are intentionally empty — themes control them unless user explicitly overrides
    "accentColor":     "",
    "cardBackground":  "",
    "cardOpacity":     0.92,
    "textColor":       "",
    "backgroundImage": "",
    "fontSize":        14,
    "borderRadius":    18,
    "weatherLat":      0.0,
    "weatherLon":      0.0,
    "newsCount":            3,
    "navidromeUrl":         "",
    "navidromeUser":        "",
    "navidromePass":        "",
    "ollamaUrl":            "http://localhost:11434",
    # Bob — voice assistant (see voice_assistant.py)
    "voiceEnabled":         True,
    "voiceMic":             "",              # "" = first detected capture device
    "voiceWakeWord":        "bob",
    "voiceModel":           "llama3.2:1b",  # fastest tool-capable model on Pi 5 CPU
}

_settings_cache: dict = {}

def get_settings():
    """Return settings merged with defaults. Loaded from disk once; kept in memory after that."""
    global _settings_cache
    if not _settings_cache:
        saved = read_json(SETTINGS_FILE, {})
        _settings_cache = {**DEFAULT_SETTINGS, **saved}
    return dict(_settings_cache)


# Bob — always-listening local voice assistant. The thread only starts in
# __main__ (the kiosk service), so importing app.py for scripts/dev never
# grabs the microphone.
bob = voice_assistant.BobAssistant(get_settings)


# ═══════════════════════════════════════════
#  JSON File Helpers
# ═══════════════════════════════════════════

def read_json(filepath, default=None):
    """Read a JSON file. Return default if missing or corrupt."""
    try:
        with open(filepath, "r") as f:
            return json.load(f)
    except (FileNotFoundError, json.JSONDecodeError):
        return default if default is not None else []


def write_json(filepath, data):
    """Write data to a JSON file (thread-safe and crash-safe).

    Writes to a temp file in the same directory, flushes it all the way to
    disk, then atomically renames it into place. A reader therefore never sees
    a half-written file. This matters on the Pi: a power cut in the middle of a
    plain open("w")+dump would truncate the JSON, and read_json would then treat
    it as corrupt and silently fall back to its default — losing tasks, layout,
    devices, or settings. os.replace is atomic on the same filesystem."""
    filepath = Path(filepath)
    tmp = filepath.parent / (filepath.name + ".tmp")
    with _file_lock:
        with open(tmp, "w") as f:
            json.dump(data, f, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, filepath)


# ═══════════════════════════════════════════
#  Weather Cache (Open-Meteo, free, no key)
# ═══════════════════════════════════════════

weather_cache = {"data": None, "fetched_at": 0}
WEATHER_TTL = 600  # refresh every 10 minutes

# NWS gridpoint/station lookup is stable per lat/lon, so cache it across fetches.
_nws_lookup_cache = {}  # {(lat_rounded, lon_rounded): {"stations": [...], "forecastHourly": url}}

NWS_HEADERS = {
    "User-Agent": "NestPi/1.0 (raspberry-pi-dashboard)",
    "Accept": "application/geo+json",
}

def _is_us_location(lat, lon):
    """Rough bounding box for the contiguous US + AK/HI — NWS only covers these."""
    if 24.0 <= lat <= 49.5 and -125.0 <= lon <= -66.5:  # CONUS
        return True
    if 51.0 <= lat <= 72.0 and (-170.0 <= lon <= -130.0):  # Alaska
        return True
    if 18.0 <= lat <= 23.0 and -161.0 <= lon <= -154.0:  # Hawaii
        return True
    return False


def _nws_resolve(lat, lon):
    """Resolve lat/lon to a list of observation stations via NWS /points endpoint.
    Cached since gridpoints are stable."""
    key = (round(lat, 3), round(lon, 3))
    if key in _nws_lookup_cache:
        return _nws_lookup_cache[key]
    try:
        r = requests.get(
            f"https://api.weather.gov/points/{lat:.4f},{lon:.4f}",
            headers=NWS_HEADERS, timeout=8,
        )
        r.raise_for_status()
        props = r.json().get("properties", {})
        stations_url = props.get("observationStations")
        if not stations_url:
            return None
        s = requests.get(stations_url, headers=NWS_HEADERS, timeout=8)
        s.raise_for_status()
        stations = [
            feat["properties"]["stationIdentifier"]
            for feat in s.json().get("features", [])[:5]
            if feat.get("properties", {}).get("stationIdentifier")
        ]
        if not stations:
            return None
        info = {"stations": stations}
        _nws_lookup_cache[key] = info
        return info
    except Exception as e:
        print(f"[Weather/NWS] resolve failed: {e}")
        return None


def _nws_fetch_current(lat, lon):
    """Return (tempC, humidity, wind_kmh, pressurePa, shortDesc) from nearest station.
    Returns None if NWS is unavailable or stations have no recent data."""
    info = _nws_resolve(lat, lon)
    if not info:
        return None
    # Walk through nearest stations until one has a fresh observation.
    for station_id in info["stations"]:
        try:
            r = requests.get(
                f"https://api.weather.gov/stations/{station_id}/observations/latest",
                headers=NWS_HEADERS, timeout=8,
            )
            if r.status_code != 200:
                continue
            props = r.json().get("properties", {})
            temp = props.get("temperature", {}).get("value")
            if temp is None:
                continue
            hum  = props.get("relativeHumidity", {}).get("value")
            wind = props.get("windSpeed", {}).get("value")  # km/h per NWS spec
            pres = props.get("barometricPressure", {}).get("value")  # Pa
            desc = props.get("textDescription") or ""
            return {
                "tempC": temp,
                "humidity": hum,
                "windKmh": wind,
                "pressurePa": pres,
                "description": desc,
            }
        except Exception:
            continue
    return None


def _nws_description_to_icon(desc):
    """Map NWS textDescription (free-form) to our glyph + cleaned description."""
    d = (desc or "").lower()
    if not d:
        return ("Clear", decode_weather(0)[1])
    if "thunder" in d or "tstm" in d:
        return (desc, decode_weather(95)[1])
    if "snow" in d or "flurr" in d or "blizzard" in d:
        return (desc, decode_weather(73)[1])
    if "rain" in d or "shower" in d or "drizzle" in d:
        return (desc, decode_weather(63)[1])
    if "fog" in d or "mist" in d or "haze" in d:
        return (desc, decode_weather(45)[1])
    if "overcast" in d:
        return (desc, decode_weather(3)[1])
    if "mostly cloudy" in d or "partly cloudy" in d or "partly sunny" in d or "mostly sunny" in d:
        return (desc, decode_weather(2)[1])
    if "cloud" in d:
        return (desc, decode_weather(3)[1])
    if "clear" in d or "fair" in d or "sunny" in d:
        return (desc, decode_weather(0)[1])
    return (desc, decode_weather(0)[1])


def _fetch_sunset_openmeteo(lat, lon):
    """NWS doesn't give sunset directly; grab it from Open-Meteo's daily endpoint."""
    try:
        r = requests.get(
            "https://api.open-meteo.com/v1/forecast",
            params={"latitude": lat, "longitude": lon, "daily": "sunset", "timezone": "auto"},
            timeout=6,
        )
        r.raise_for_status()
        daily = r.json().get("daily", {})
        if daily.get("sunset"):
            try:
                return datetime.fromisoformat(daily["sunset"][0]).strftime("%-I:%M %p")
            except ValueError:
                return daily["sunset"][0]
    except Exception:
        pass
    return ""


def fetch_weather():
    """Fetch current weather. For US locations, prefer NWS (actual observations);
    fall back to Open-Meteo (model interpolation) elsewhere or when NWS is down."""
    try:
        s = get_settings()
        lat  = s.get("weatherLat", 0.0)
        lon  = s.get("weatherLon", 0.0)
        is_fahrenheit = s.get("tempUnit", "F") == "F"
        unit = "fahrenheit" if is_fahrenheit else "celsius"
        spd  = "mph" if is_fahrenheit else "kmh"

        # ── Try NWS first for US locations (actual station observations) ──
        if _is_us_location(lat, lon):
            obs = _nws_fetch_current(lat, lon)
            if obs is not None:
                tempC = obs["tempC"]
                temp = tempC * 9 / 5 + 32 if is_fahrenheit else tempC
                wind_kmh = obs["windKmh"] or 0
                wind = wind_kmh * 0.621371 if is_fahrenheit else wind_kmh
                pressure_hpa = (obs["pressurePa"] / 100.0) if obs["pressurePa"] else 0
                desc, icon = _nws_description_to_icon(obs["description"])
                weather_cache["data"] = {
                    "temp": round(temp),
                    "humidity": round(obs["humidity"]) if obs["humidity"] is not None else "--",
                    "wind": round(wind),
                    "pressure": round(pressure_hpa),
                    "description": desc,
                    "icon": icon,
                    "sunset": _fetch_sunset_openmeteo(lat, lon),
                    "unit": unit,
                    "speedUnit": spd,
                    "source": "NWS",
                }
                weather_cache["fetched_at"] = time.time()
                return

        # ── Fallback: Open-Meteo ──
        url = (
            f"https://api.open-meteo.com/v1/forecast?"
            f"latitude={lat}&longitude={lon}"
            f"&current=temperature_2m,relative_humidity_2m,"
            f"wind_speed_10m,weather_code,surface_pressure"
            f"&temperature_unit={unit}"
            f"&wind_speed_unit={spd}"
            f"&daily=sunset&timezone=auto"
        )
        resp = requests.get(url, timeout=10)
        resp.raise_for_status()
        raw = resp.json()
        current = raw.get("current", {})

        # Map WMO weather codes to descriptions and icons
        code = current.get("weather_code", 0)
        desc, icon = decode_weather(code)

        sunset = ""
        daily = raw.get("daily", {})
        if daily.get("sunset"):
            sunset_str = daily["sunset"][0]  # e.g. "2024-01-15T19:12"
            try:
                sunset_dt = datetime.fromisoformat(sunset_str)
                sunset = sunset_dt.strftime("%-I:%M %p")
            except ValueError:
                sunset = sunset_str

        weather_cache["data"] = {
            "temp": round(current.get("temperature_2m", 0)),
            "humidity": round(current.get("relative_humidity_2m", 0)),
            "wind": round(current.get("wind_speed_10m", 0)),
            "pressure": round(current.get("surface_pressure", 0)),
            "description": desc,
            "icon": icon,
            "sunset": sunset,
            "unit": unit,
            "speedUnit": spd,
            "source": "Open-Meteo",
        }
        weather_cache["fetched_at"] = time.time()
    except Exception as e:
        print(f"[Weather] Fetch failed: {e}")
        if weather_cache["data"] is None:
            weather_cache["data"] = {
                "temp": "--", "humidity": "--", "wind": "--",
                "pressure": "--", "description": "Unavailable",
                "icon": "?", "sunset": "--"
            }


def decode_weather(code):
    """Convert WMO weather code to description + glyph.
    We deliberately use *text-style* Unicode glyphs (no VS16 ️ selector) so they
    render as crisp monochrome symbols on devices without a color emoji font
    installed (e.g. stock Raspberry Pi OS)."""
    mapping = {
        0:  ("Clear sky",      "\u2600"),    # ☀
        1:  ("Mainly clear",   "\u2600"),    # ☀
        2:  ("Partly cloudy",  "\u26C5"),    # ⛅
        3:  ("Overcast",       "\u2601"),    # ☁
        45: ("Foggy",          "\u2591"),    # ░ (light shade, reads as mist)
        48: ("Rime fog",       "\u2591"),    # ░
        51: ("Light drizzle",  "\u2602"),    # ☂
        53: ("Drizzle",        "\u2602"),    # ☂
        55: ("Dense drizzle",  "\u2602"),    # ☂
        61: ("Light rain",     "\u2602"),    # ☂
        63: ("Rain",           "\u2614"),    # ☔
        65: ("Heavy rain",     "\u2614"),    # ☔
        71: ("Light snow",     "\u2744"),    # ❄
        73: ("Snow",           "\u2744"),    # ❄
        75: ("Heavy snow",     "\u2744"),    # ❄
        80: ("Rain showers",   "\u2614"),    # ☔
        81: ("Moderate showers","\u2614"),   # ☔
        82: ("Violent showers","\u26A1"),    # ⚡
        95: ("Thunderstorm",   "\u26A1"),    # ⚡
        96: ("Thunderstorm + hail", "\u26A1"),
        99: ("Thunderstorm + heavy hail", "\u26A1"),
    }
    return mapping.get(code, ("Unknown", "\u2600"))


# ═══════════════════════════════════════════
#  News Cache (RSS feeds, free, no key)
# ═══════════════════════════════════════════

news_cache = {"data": None, "fetched_at": 0}
NEWS_TTL = 900  # refresh every 15 minutes

RSS_FEEDS = [
    ("https://feeds.bbci.co.uk/news/technology/rss.xml",             "BBC Tech"),
    ("https://rss.nytimes.com/services/xml/rss/nyt/Technology.xml",  "NY Times Tech"),
    ("https://feeds.arstechnica.com/arstechnica/index",              "Ars Technica"),
    ("https://www.theverge.com/rss/index.xml",                       "The Verge"),
    ("https://hnrss.org/frontpage",                                  "Hacker News"),
    ("https://www.wired.com/feed/rss",                               "Wired"),
    ("https://techcrunch.com/feed/",                                 "TechCrunch"),
    ("https://www.engadget.com/rss.xml",                             "Engadget"),
]


def fetch_news():
    """Fetch latest news headlines from RSS feeds, shuffled for variety."""
    try:
        articles = []
        for feed_url, source_name in RSS_FEEDS:
            try:
                resp = requests.get(feed_url, timeout=5)
                resp.raise_for_status()
                feed = feedparser.parse(resp.content)
                for entry in feed.entries[:5]:
                    articles.append({
                        "headline": entry.get("title", "No title"),
                        "source": source_name,
                        "link": entry.get("link", ""),
                        "published": entry.get("published", ""),
                    })
            except Exception:
                continue

        if articles:
            random.shuffle(articles)
            news_cache["data"] = articles
            news_cache["fetched_at"] = time.time()
        else:
            # Don't poison the cache with an empty result (e.g. network wasn't
            # ready at boot). Mark as "fetched a minute ago" so the background
            # thread retries on its next tick instead of waiting a full TTL.
            print("[News] No articles fetched — will retry shortly")
            news_cache["fetched_at"] = time.time() - (NEWS_TTL - 60)
            if news_cache["data"] is None:
                news_cache["data"] = []
    except Exception as e:
        print(f"[News] Fetch failed: {e}")
        news_cache["fetched_at"] = time.time() - (NEWS_TTL - 60)
        if news_cache["data"] is None:
            news_cache["data"] = []


# ═══════════════════════════════════════════
#  Background Fetch Thread
# ═══════════════════════════════════════════

def background_fetcher():
    """Periodically refresh weather, news, and free-game freebies in the background.
    Failed fetches leave `fetched_at` at its old value, so the next tick retries
    — important for recovering from boot-time network races on the Pi."""
    while True:
        now = time.time()
        if now - weather_cache["fetched_at"] >= WEATHER_TTL:
            fetch_weather()
        if now - news_cache["fetched_at"] >= NEWS_TTL:
            fetch_news()
        if now - epic_cache["fetched_at"] >= EPIC_TTL:
            fetch_epic_games()
        if now - steam_cache["fetched_at"] >= STEAM_TTL:
            fetch_steam_games()
        time.sleep(30)


# ═══════════════════════════════════════════
#  Routes — Pages
# ═══════════════════════════════════════════

@app.route("/")
def index():
    layout = read_json(LAYOUT_FILE, default=["clock", "weather", "sensors", "music",
                                              "devices", "calendar", "news", "tasks", "voice"])
    s = get_settings()
    safe_settings = {k: v for k, v in s.items() if k != "navidromePass"}
    safe_settings["navidromePassSet"] = bool(s.get("navidromePass"))
    return render_template("index.html",
                           version=compute_version(),
                           init_layout=json.dumps(layout),
                           init_settings=json.dumps(safe_settings))


@app.route("/add")
def add_page():
    """Lightweight LAN-facing page: others on the Wi-Fi submit a to-do here,
    which lands in the Tasks widget and pops a toast on the kiosk."""
    return render_template("add.html")


@app.route("/api/health")
def api_health():
    return jsonify({"ok": True})


_version_cache = {"hash": None, "mtimes": {}}
_VERSION_FILES = [
    Path(__file__),
    Path(__file__).parent / "templates" / "index.html",
    Path(__file__).parent / "static" / "style.css",
    Path(__file__).parent / "static" / "app.js",
]

def compute_version():
    """md5 of all source files, mtime-cached. Used both for live-reload polling
    and for cache-busting the static asset URLs embedded in index.html, so the
    long-lived kiosk actually loads updated code after a reload."""
    current_mtimes = {}
    for fp in _VERSION_FILES:
        try:
            current_mtimes[str(fp)] = fp.stat().st_mtime
        except FileNotFoundError:
            current_mtimes[str(fp)] = 0

    if _version_cache["hash"] is None or current_mtimes != _version_cache["mtimes"]:
        h = hashlib.md5()
        for fp in _VERSION_FILES:
            try:
                h.update(fp.read_bytes())
            except FileNotFoundError:
                pass
        _version_cache["hash"]   = h.hexdigest()
        _version_cache["mtimes"] = current_mtimes

    return _version_cache["hash"]


@app.route("/api/version")
def get_version():
    """Returns a hash of all source files. Frontend polls this to auto-reload."""
    return jsonify({"version": compute_version()})


# ═══════════════════════════════════════════
#  Routes — API
# ═══════════════════════════════════════════

# ── Settings ──

@app.route("/api/settings", methods=["GET"])
def api_get_settings():
    s = get_settings()
    s["navidromePassSet"] = bool(s.pop("navidromePass", ""))
    return jsonify(s)

@app.route("/api/settings", methods=["POST"])
def api_save_settings():
    global _settings_cache
    data = request.get_json()
    if not isinstance(data, dict):
        return jsonify({"error": "Expected an object"}), 400

    # Guard: empty navidromePass means "don't change it" — otherwise saving any
    # setting would silently wipe the stored password (server strips it from GET).
    if data.get("navidromePass") == "":
        data.pop("navidromePass", None)

    # Validate lat/lon if provided
    if "weatherLat" in data:
        lat = data["weatherLat"]
        if not isinstance(lat, (int, float)) or not math.isfinite(lat):
            return jsonify({"error": "Invalid latitude"}), 400
        data["weatherLat"] = max(-90.0, min(90.0, lat))
    if "weatherLon" in data:
        lon = data["weatherLon"]
        if not isinstance(lon, (int, float)) or not math.isfinite(lon):
            return jsonify({"error": "Invalid longitude"}), 400
        data["weatherLon"] = max(-180.0, min(180.0, lon))

    current = get_settings()
    current.update(data)
    _settings_cache = current
    write_json(SETTINGS_FILE, current)
    # If lat/lon or tempUnit changed, invalidate weather cache so it refetches
    if any(k in data for k in ("weatherLat", "weatherLon", "tempUnit")):
        weather_cache["fetched_at"] = 0
    # Voice settings changed → make Bob reopen his audio stream with new config
    if any(k in data for k in ("voiceEnabled", "voiceMic", "voiceWakeWord",
                               "voiceModel", "ollamaUrl")):
        bob.configure()
    return jsonify(current)

@app.route("/api/settings/background", methods=["POST"])
def upload_background():
    """Accept a background image file upload, save to static/backgrounds/."""
    global _settings_cache
    if "file" not in request.files:
        return jsonify({"error": "No file"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "Empty filename"}), 400
    # Only allow image types
    allowed = {".jpg", ".jpeg", ".png", ".gif", ".webp"}
    safe_name = secure_filename(f.filename)
    if not safe_name:
        return jsonify({"error": "Invalid filename"}), 400
    suffix = Path(safe_name).suffix.lower()
    if suffix not in allowed:
        return jsonify({"error": "Invalid file type"}), 400
    dest = BACKGROUNDS_DIR / safe_name
    # Guard against any remaining path traversal
    if not dest.resolve().is_relative_to(BACKGROUNDS_DIR.resolve()):
        return jsonify({"error": "Invalid path"}), 400
    f.save(dest)
    url = f"/static/backgrounds/{safe_name}"
    # Save the URL into settings (update the in-memory cache too, or the new
    # background stays invisible until the process restarts).
    current = get_settings()
    old_url = current.get("backgroundImage", "")
    # Delete the previously-uploaded wallpaper so old images don't pile up on
    # the SD card. Only ever touch files that actually live in backgrounds/.
    if old_url and old_url != url and old_url.startswith("/static/backgrounds/"):
        old_path = BACKGROUNDS_DIR / Path(old_url).name
        try:
            if old_path.resolve().is_relative_to(BACKGROUNDS_DIR.resolve()) and old_path.exists():
                old_path.unlink()
        except OSError:
            pass
    current["backgroundImage"] = url
    _settings_cache = current
    write_json(SETTINGS_FILE, current)
    return jsonify({"url": url})

# ── Layout ──

@app.route("/api/layout", methods=["GET"])
def get_layout():
    layout = read_json(LAYOUT_FILE, default=["clock", "weather", "sensors", "music",
                                               "devices", "calendar", "news", "tasks", "voice"])
    return jsonify(layout)


@app.route("/api/layout", methods=["POST"])
def save_layout():
    data = request.get_json()
    if isinstance(data, list):
        write_json(LAYOUT_FILE, data)
        return jsonify({"status": "ok"})
    return jsonify({"error": "Expected a list"}), 400


# ── Weather ──

@app.route("/api/weather")
def get_weather():
    if weather_cache["data"] is None:
        fetch_weather()
    return jsonify(weather_cache["data"])


# ── News ──

@app.route("/api/news")
def get_news():
    # Refetch on empty, not just None — otherwise an empty startup fetch
    # (e.g. boot before the network is ready) would stick for the full TTL.
    if not news_cache["data"]:
        fetch_news()
    pool = list(news_cache["data"] or [])
    random.shuffle(pool)
    return jsonify(pool)


# ── Daily Quote ──

quote_cache = {"data": None, "fetched_at": 0}
QUOTE_TTL = 86400  # new quote every 24 hours

# Model used for daily quote generation via the `claude -p` CLI.
QUOTE_MODEL = "claude-opus-4-8"

# Shown when the quote generator is unreachable so the widget never sits empty
# and the endpoint never returns null (which would crash the frontend renderer).
QUOTE_FALLBACK = [
    {"content": "It always seems impossible until it's done.", "author": "Nelson Mandela"},
    {"content": "Success is not final, failure is not fatal: it is the courage to continue that counts.", "author": "Winston Churchill"},
    {"content": "The way to get started is to quit talking and begin doing.", "author": "Walt Disney"},
    {"content": "Don't watch the clock; do what it does. Keep going.", "author": "Sam Levenson"},
    {"content": "Fall seven times, stand up eight.", "author": "Japanese Proverb"},
]

def fetch_quote():
    """Generate a daily quote via the `claude -p` CLI (Opus 4.8)."""
    prompt = (
        "Generate one original, motivational quote about perseverance and "
        "building a business — the kind that fires you up to keep going through "
        "hard days, stay disciplined, and push the business forward. Keep it "
        "punchy and uplifting. "
        # Hard length cap: the kiosk widget is small (7" 1280x600 screen) and
        # auto-fits the font to the text, so long quotes render unreadably tiny.
        "The quote must be at most 12 words. "
        "Reply with exactly two lines and nothing else:\n"
        "Line 1: the quote text\n"
        "Line 2: a short attribution (e.g. 'Ancient Proverb', 'Unknown', or an invented name)"
    )
    # The systemd service doesn't put ~/.local/bin on PATH, so resolve the
    # absolute path (falling back to a known install location).
    claude_bin = shutil.which("claude") or "/home/admin/.local/bin/claude"
    try:
        proc = subprocess.run(
            [claude_bin, "-p", prompt, "--model", QUOTE_MODEL],
            capture_output=True,
            text=True,
            timeout=120,
        )
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.strip() or f"exit code {proc.returncode}")
        text = proc.stdout.strip()
        lines = [l.strip() for l in text.splitlines() if l.strip()]
        content = lines[0].strip('"').strip() if lines else text
        author  = lines[1].lstrip('—–- ').strip() if len(lines) > 1 else "Unknown"
        quote_cache["data"] = {"content": content, "author": author}
        quote_cache["fetched_at"] = time.time()
    except Exception as e:
        print(f"[Quote] claude -p error: {e}")
        # Never leave the cache empty — that makes /api/quote return null and
        # re-run this slow call on every request. Serve a fallback and back off
        # so the next attempt is ~5 min away, not the next request.
        if quote_cache["data"] is None:
            quote_cache["data"] = random.choice(QUOTE_FALLBACK)
        quote_cache["fetched_at"] = time.time() - (QUOTE_TTL - 300)

@app.route("/api/quote")
def get_quote():
    now = time.time()
    if quote_cache["data"] is None or now - quote_cache["fetched_at"] >= QUOTE_TTL:
        fetch_quote()
    return jsonify(quote_cache["data"])

@app.route("/api/quote/refresh", methods=["POST"])
def refresh_quote():
    """Force a new quote immediately."""
    quote_cache["fetched_at"] = 0
    fetch_quote()
    return jsonify(quote_cache["data"])


# ── Epic Games Free Games ──

epic_cache = {"data": None, "fetched_at": 0}
EPIC_TTL = 3600  # refresh every hour (free games change weekly)

def fetch_epic_games():
    """Fetch currently free games from Epic Games Store."""
    try:
        url = "https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions"
        resp = requests.get(url, timeout=10)
        resp.raise_for_status()
        elements = resp.json()["data"]["Catalog"]["searchStore"]["elements"]

        free = []
        for game in elements:
            promotions = game.get("promotions")
            if not promotions:
                continue
            offers = promotions.get("promotionalOffers")
            if not offers or not offers[0]["promotionalOffers"]:
                continue

            # Check if actually free: discountPrice == 0
            price_info = game.get("price", {}).get("totalPrice", {})
            if price_info.get("discountPrice", -1) != 0:
                continue

            offer = offers[0]["promotionalOffers"][0]

            # Find a thumbnail image
            thumb = ""
            for img in game.get("keyImages", []):
                if img.get("type") in ("Thumbnail", "OfferImageWide", "DieselStoreFrontWide"):
                    thumb = img.get("url", "")
                    break
            if not thumb:
                imgs = game.get("keyImages", [])
                thumb = imgs[0]["url"] if imgs else ""

            # Build store URL
            slug = ""
            mappings = game.get("catalogNs", {}).get("mappings", [])
            if mappings:
                slug = mappings[0].get("pageSlug", "")
            if not slug:
                slug = game.get("productSlug") or game.get("urlSlug") or ""
            slug = slug.rstrip("/")

            store_url = f"https://store.epicgames.com/en-US/p/{slug}" if slug else ""
            original = price_info.get("fmtPrice", {}).get("originalPrice", "")

            free.append({
                "title": game.get("title", "Unknown"),
                "image": thumb,
                "url": store_url,
                "endDate": offer.get("endDate", ""),
                "originalPrice": original,
            })

        epic_cache["data"] = free
        epic_cache["fetched_at"] = time.time()
    except Exception as e:
        print(f"[Epic] Fetch failed: {e}")
        if epic_cache["data"] is None:
            epic_cache["data"] = []


EPIC_CLAIMED_FILE = DATA_DIR / "epic_claimed.json"

def load_claimed(path):
    """Return claimed game titles as a list. Tolerates the old plain-list file
    format and the current {title: timestamp} dict format."""
    if path.exists():
        try:
            raw = json.loads(path.read_text())
            return list(raw) if isinstance(raw, list) else list(raw.keys())
        except (json.JSONDecodeError, ValueError):
            return []
    return []


def save_claimed(path, cache, titles):
    """Persist claimed titles as {title: timestamp}, merging in `titles` and pruning
    entries that are neither in the current feed (`cache`) nor claimed within the last
    30 days. (We keep unknown titles for 30 days to survive TTL gaps between refreshes.)"""
    current_titles = {g["title"] for g in (cache.get("data") or [])}
    cutoff = time.time() - 30 * 86400

    raw = {}
    if path.exists():
        try:
            raw = json.loads(path.read_text())
            if isinstance(raw, list):
                # Migrate old plain list — treat all as claimed now
                raw = {t: time.time() for t in raw}
        except (json.JSONDecodeError, ValueError):
            raw = {}

    for t in titles:
        raw.setdefault(t, time.time())

    pruned = {t: ts for t, ts in raw.items() if t in current_titles or ts >= cutoff}
    path.write_text(json.dumps(pruned))

@app.route("/api/epic")
def get_epic():
    now = time.time()
    if epic_cache["data"] is None or now - epic_cache["fetched_at"] >= EPIC_TTL:
        fetch_epic_games()
    claimed = load_claimed(EPIC_CLAIMED_FILE)
    games = []
    for g in (epic_cache["data"] or []):
        g2 = dict(g)
        g2["claimed"] = g["title"] in claimed
        games.append(g2)
    return jsonify(games)

@app.route("/api/epic/claim", methods=["POST"])
def claim_epic():
    titles = [g["title"] for g in (epic_cache["data"] or [])]
    save_claimed(EPIC_CLAIMED_FILE, epic_cache, titles)
    return jsonify({"ok": True})


# ── Steam Free Games (limited-time 100%-off, free to keep) ──
# Mirrors the Epic widget. Steam has no official free-promo API, so we read the
# store's featuredcategories JSON and keep only items discounted 100% (final
# price 0) — those are claim-and-keep-forever promos, not free-to-play titles.

steam_cache = {"data": None, "fetched_at": 0}
STEAM_TTL = 3600  # refresh every hour

def fetch_steam_games():
    """Fetch currently 100%-off (free to keep) games from the Steam store.

    Uses the store search endpoint filtered to free + on-special — the same view
    as the site's "Free" + discount filter — which surfaces limited-time 100%-off
    promos that the curated featuredcategories list misses. The endpoint returns
    JSON with a `results_html` blob, so we pull the fields out of each result row."""
    try:
        url = ("https://store.steampowered.com/search/results/"
               "?query&start=0&count=50&dynamic_data=&sort_by=&cc=us"
               "&maxprice=free&specials=1&infinite=1&json=1")
        resp = requests.get(url, timeout=10, headers={"Accept-Language": "en-US,en"})
        resp.raise_for_status()
        markup = resp.json().get("results_html", "")

        free = []
        # Split into individual result rows, then extract fields per row.
        rows = re.split(r'(?=<a\b[^>]*class="[^"]*search_result_row)', markup)
        for row in rows:
            m_app = re.search(r'data-ds-appid="(\d+)"', row)
            if not m_app:
                continue
            # Keep only genuinely-free (100% off) entries, not merely cheap ones.
            if 'data-discount="100"' not in row and 'data-price-final="0"' not in row:
                continue
            appid = m_app.group(1)
            m_name = re.search(r'<span class="title">([^<]+)</span>', row)
            title = html_lib.unescape(m_name.group(1)).strip() if m_name else "Unknown"
            m_href = re.search(r'href="([^"]+)"', row)
            store_url = m_href.group(1).split("?")[0] if m_href else f"https://store.steampowered.com/app/{appid}"
            m_img = re.search(r'<div class="search_capsule"><img[^>]*src="([^"]+)"', row)
            image = m_img.group(1) if m_img else ""
            # Original price lives in the discount block's aria-label, e.g.
            # "100% off. $1.99 normally, discounted to $0.00"
            m_orig = re.search(r'aria-label="[^"]*?(\$[\d.,]+)\s+normally', row)
            original = m_orig.group(1) if m_orig else ""
            free.append({
                "title": title,
                "image": image,
                "url": store_url,
                "endDate": "",  # the search view doesn't expose the promo end time
                "originalPrice": original,
            })

        steam_cache["data"] = free
        steam_cache["fetched_at"] = time.time()
    except Exception as e:
        print(f"[Steam] Fetch failed: {e}")
        if steam_cache["data"] is None:
            steam_cache["data"] = []


STEAM_CLAIMED_FILE = DATA_DIR / "steam_claimed.json"

@app.route("/api/steam")
def get_steam():
    now = time.time()
    if steam_cache["data"] is None or now - steam_cache["fetched_at"] >= STEAM_TTL:
        fetch_steam_games()
    claimed = load_claimed(STEAM_CLAIMED_FILE)
    games = []
    for g in (steam_cache["data"] or []):
        g2 = dict(g)
        g2["claimed"] = g["title"] in claimed
        games.append(g2)
    return jsonify(games)

@app.route("/api/steam/claim", methods=["POST"])
def claim_steam():
    titles = [g["title"] for g in (steam_cache["data"] or [])]
    save_claimed(STEAM_CLAIMED_FILE, steam_cache, titles)
    return jsonify({"ok": True})


# ── Combined Free Games (Epic + Steam in one widget) ──
# The frontend shows a single "Free Games" widget backed by these two routes.
# They reuse the Epic and Steam caches/claimed-files above; we just merge the
# two lists and tag each entry with its store so the card can show a badge.

@app.route("/api/games")
def get_games():
    now = time.time()
    if epic_cache["data"] is None or now - epic_cache["fetched_at"] >= EPIC_TTL:
        fetch_epic_games()
    if steam_cache["data"] is None or now - steam_cache["fetched_at"] >= STEAM_TTL:
        fetch_steam_games()
    epic_claimed = load_claimed(EPIC_CLAIMED_FILE)
    steam_claimed = load_claimed(STEAM_CLAIMED_FILE)
    games = []
    for g in (epic_cache["data"] or []):
        g2 = dict(g)
        g2["store"] = "Epic"
        g2["claimed"] = g["title"] in epic_claimed
        games.append(g2)
    for g in (steam_cache["data"] or []):
        g2 = dict(g)
        g2["store"] = "Steam"
        g2["claimed"] = g["title"] in steam_claimed
        games.append(g2)
    return jsonify(games)

@app.route("/api/games/claim", methods=["POST"])
def claim_games():
    """Mark every currently-shown Epic and Steam freebie as claimed at once."""
    save_claimed(EPIC_CLAIMED_FILE, epic_cache, [g["title"] for g in (epic_cache["data"] or [])])
    save_claimed(STEAM_CLAIMED_FILE, steam_cache, [g["title"] for g in (steam_cache["data"] or [])])
    return jsonify({"ok": True})


# ── Report-a-problem feedback (local-only) ──

FEEDBACK_FILE = DATA_DIR / "feedback.json"

@app.route("/api/feedback", methods=["GET"])
def get_feedback():
    return jsonify(read_json(FEEDBACK_FILE, []))

@app.route("/api/feedback", methods=["POST"])
def post_feedback():
    data = request.get_json(silent=True) or {}
    category = (data.get("category") or "").strip()
    if not category:
        return jsonify({"error": "category required"}), 400
    reports = read_json(FEEDBACK_FILE, [])
    if not isinstance(reports, list):
        reports = []
    reports.append({
        "ts": datetime.now().isoformat(timespec="seconds"),
        "category": category,
        "note": (data.get("note") or "").strip(),
    })
    write_json(FEEDBACK_FILE, reports[-200:])  # keep the last 200
    return jsonify({"ok": True})


# ── Morning-update question answers ──
# The morning popup shows a question; the user's answer is logged here so the
# next morning run (scripts/morning_update.sh) can act on what the user wants.

MORNING_ANSWERS_FILE = DATA_DIR / "morning_answers.jsonl"
# Last morning note the user has dismissed/answered. Persisted server-side because
# the kiosk's WebKit has localStorage disabled — without this the popup re-appears
# (and re-asks its question) on every Pi restart.
MORNING_SEEN_FILE = DATA_DIR / "morning_seen.json"

@app.route("/api/morning/answer", methods=["POST"])
def morning_answer():
    data = request.get_json(silent=True) or {}
    answer = (data.get("answer") or "").strip()
    if not answer:
        return jsonify({"error": "answer required"}), 400
    entry = {
        "ts": datetime.now().isoformat(timespec="seconds"),
        "id": data.get("id"),
        "question": (data.get("question") or "").strip(),
        "answer": answer,
    }
    with _file_lock:
        with open(MORNING_ANSWERS_FILE, "a") as f:
            f.write(json.dumps(entry) + "\n")
    return jsonify({"ok": True})


@app.route("/api/morning/seen", methods=["GET", "POST"])
def morning_seen():
    # GET returns the last note the user dismissed; POST records one. This is what
    # makes a dismissed popup stay gone across restarts (only a new id pops again).
    if request.method == "GET":
        return jsonify(read_json(MORNING_SEEN_FILE, {"id": None}))
    data = request.get_json(silent=True) or {}
    seen_id = (str(data.get("id")) if data.get("id") is not None else "").strip()
    if not seen_id:
        return jsonify({"error": "id required"}), 400
    write_json(MORNING_SEEN_FILE, {
        "id": seen_id,
        "ts": datetime.now().isoformat(timespec="seconds"),
    })
    return jsonify({"ok": True})


# ── Navidrome / Subsonic Music API ──

def _subsonic_url(endpoint, extra_params=""):
    s = get_settings()
    base = s.get("navidromeUrl", "").rstrip("/")
    user = s.get("navidromeUser", "")
    pwd  = s.get("navidromePass", "")
    if not base or not user:
        return None, "Navidrome not configured"
    salt  = secrets.token_hex(6)
    token = hashlib.md5((pwd + salt).encode()).hexdigest()
    url = (f"{base}/rest/{endpoint}"
           f"?u={user}&t={token}&s={salt}&v=1.16.1&c=nestpi&f=json"
           f"{('&' + extra_params) if extra_params else ''}")
    return url, None

@app.route("/api/music/songs")
def music_songs():
    url, err = _subsonic_url("getRandomSongs", "size=30")
    if err:
        return jsonify({"error": err}), 400
    try:
        resp = requests.get(url, timeout=6)
        data = resp.json().get("subsonic-response", {})
        songs = data.get("randomSongs", {}).get("song", [])
        return jsonify([{
            "id":       s.get("id"),
            "title":    s.get("title", "Unknown"),
            "artist":   s.get("artist", "Unknown"),
            "album":    s.get("album", ""),
            "duration": s.get("duration", 0),
            "coverArt": s.get("coverArt"),
        } for s in songs])
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/music/stream/<song_id>")
def music_stream(song_id):
    url, err = _subsonic_url("stream", f"id={song_id}&maxBitRate=192&format=mp3")
    if err:
        return jsonify({"error": err}), 400
    # Forward any Range header so the browser's <audio> element can seek.
    fwd = {}
    if request.headers.get("Range"):
        fwd["Range"] = request.headers["Range"]
    try:
        upstream = requests.get(url, headers=fwd, stream=True, timeout=10)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    # NOTE: do not use a `with` block here — it would close the upstream
    # connection before Flask lazily iterates the generator, leaving an
    # empty body. The generator owns the connection and closes it when done.
    def generate():
        try:
            for chunk in upstream.iter_content(chunk_size=8192):
                if chunk:
                    yield chunk
        finally:
            upstream.close()

    resp_headers = {"Accept-Ranges": "bytes"}
    for h in ("Content-Length", "Content-Range"):
        if h in upstream.headers:
            resp_headers[h] = upstream.headers[h]
    return Response(
        stream_with_context(generate()),
        status=upstream.status_code,
        content_type=upstream.headers.get("Content-Type", "audio/mpeg"),
        headers=resp_headers,
    )

@app.route("/api/music/cover/<cover_id>")
def music_cover(cover_id):
    url, err = _subsonic_url("getCoverArt", f"id={cover_id}&size=300")
    if err:
        return jsonify({"error": err}), 400
    try:
        upstream = requests.get(url, stream=True, timeout=6)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

    # Same lifetime concern as music_stream: the generator, not a `with`
    # block, must keep the upstream connection alive during streaming.
    def generate():
        try:
            for chunk in upstream.iter_content(chunk_size=4096):
                if chunk:
                    yield chunk
        finally:
            upstream.close()

    return Response(
        stream_with_context(generate()),
        content_type=upstream.headers.get("Content-Type", "image/jpeg"),
    )


# ── Streak Counter ──

STREAK_DEFAULT = {
    "count":     0,
    "lastDate":  "",
    "startDate": "",
    "label":     "Day Streak",
}

@app.route("/api/streak", methods=["GET"])
def get_streak():
    data = {**STREAK_DEFAULT, **read_json(STREAK_FILE, {})}
    today = datetime.now().strftime("%Y-%m-%d")
    if data["lastDate"] != today:
        data["count"]    += 1
        data["lastDate"]  = today
        if not data["startDate"]:
            data["startDate"] = today
        write_json(STREAK_FILE, data)
    return jsonify(data)

@app.route("/api/streak", methods=["PATCH"])
def update_streak():
    data = {**STREAK_DEFAULT, **read_json(STREAK_FILE, {})}
    body = request.get_json()
    if "label" in body:
        data["label"] = body["label"]
    if "count" in body:
        data["count"] = body["count"]
    write_json(STREAK_FILE, data)
    return jsonify(data)

@app.route("/api/streak/reset", methods=["POST"])
def reset_streak():
    today = datetime.now().strftime("%Y-%m-%d")
    data  = {**STREAK_DEFAULT, "count": 0, "lastDate": today, "startDate": today}
    write_json(STREAK_FILE, data)
    return jsonify(data)


# ── Alarm ──
# Persisted server-side because the kiosk's WebKit has localStorage disabled.
# The frontend does all the actual clock-watching and sound; this is just state.

ALARM_DEFAULT = {
    "enabled":        False,
    "time":           "07:00",  # 24h HH:MM
    "volume":         0.3,      # peak master gain 0–1 — capped so it wakes without blasting
    "rampSeconds":    90,       # fade-in time from a whisper to peak
    "autoOffMinutes": 10,       # self-silence so you never have to get up to stop it
}

@app.route("/api/alarm", methods=["GET"])
def get_alarm():
    return jsonify({**ALARM_DEFAULT, **read_json(ALARM_FILE, {})})

@app.route("/api/alarm", methods=["POST"])
def set_alarm():
    data = {**ALARM_DEFAULT, **read_json(ALARM_FILE, {})}
    body = request.get_json() or {}
    if "enabled" in body:
        data["enabled"] = bool(body["enabled"])
    if "time" in body:
        try:
            datetime.strptime(str(body["time"]), "%H:%M")
        except ValueError:
            return jsonify({"error": "time must be HH:MM"}), 400
        data["time"] = str(body["time"])
    if "volume" in body:
        try:
            data["volume"] = min(1.0, max(0.05, float(body["volume"])))
        except (TypeError, ValueError):
            return jsonify({"error": "volume must be a number"}), 400
    if "autoOffMinutes" in body:
        try:
            data["autoOffMinutes"] = min(60, max(1, int(body["autoOffMinutes"])))
        except (TypeError, ValueError):
            return jsonify({"error": "autoOffMinutes must be an integer"}), 400
    write_json(ALARM_FILE, data)
    return jsonify(data)


# ── Tasks (full CRUD) ──

def _reset_daily_tasks(tasks):
    """Reset any daily tasks whose done_date is not today."""
    today = datetime.now().strftime("%Y-%m-%d")
    changed = False
    for task in tasks:
        if task.get("daily") and task.get("done") and task.get("done_date") != today:
            task["done"] = False
            task["done_date"] = None
            changed = True
    return changed


@app.route("/api/tasks", methods=["GET"])
def get_tasks():
    tasks = read_json(TASKS_FILE, [])
    if _reset_daily_tasks(tasks):
        write_json(TASKS_FILE, tasks)
    return jsonify(tasks)


@app.route("/api/tasks", methods=["POST"])
def add_task():
    tasks = read_json(TASKS_FILE, [])
    data = request.get_json()
    new_id = max((t["id"] for t in tasks), default=0) + 1
    task = {
        "id": new_id,
        "text": data.get("text", "New task"),
        "done": False,
        "color": data.get("color", "#f5b942"),
        "daily": bool(data.get("daily", False)),
        "done_date": None,
        "from": (data.get("from") or "").strip()[:40],
        "remote": bool(data.get("remote", False)),
    }
    tasks.append(task)
    write_json(TASKS_FILE, tasks)
    return jsonify(task), 201


@app.route("/api/tasks/<int:task_id>", methods=["PATCH"])
def update_task(task_id):
    tasks = read_json(TASKS_FILE, [])
    data = request.get_json()
    today = datetime.now().strftime("%Y-%m-%d")
    for task in tasks:
        if task["id"] == task_id:
            if "done" in data:
                task["done"] = data["done"]
                if task.get("daily"):
                    task["done_date"] = today if data["done"] else None
            if "text" in data:
                task["text"] = data["text"]
            write_json(TASKS_FILE, tasks)
            return jsonify(task)
    return jsonify({"error": "Not found"}), 404


@app.route("/api/tasks/<int:task_id>", methods=["DELETE"])
def delete_task(task_id):
    tasks = read_json(TASKS_FILE, [])
    tasks = [t for t in tasks if t["id"] != task_id]
    write_json(TASKS_FILE, tasks)
    return jsonify({"status": "ok"})


# ── Devices ──

@app.route("/api/devices", methods=["GET"])
def get_devices():
    return jsonify(read_json(DEVICES_FILE, []))


@app.route("/api/devices", methods=["POST"])
def add_device():
    devices = read_json(DEVICES_FILE, [])
    data = request.get_json()
    new_id = max((d["id"] for d in devices), default=-1) + 1
    device = {
        "id":         new_id,
        "name":       data.get("name", "New Device"),
        "icon":       data.get("icon", "💡"),
        "on":         False,
        "status":     "Off",
        "type":       data.get("type", "light"),
        "onUrl":      data.get("onUrl", ""),
        "offUrl":     data.get("offUrl", ""),
        "kasaIp":     data.get("kasaIp", ""),
        "brightness": 100,
        "hue":        30,
        "saturation": 80,
    }
    devices.append(device)
    write_json(DEVICES_FILE, devices)
    return jsonify(device), 201


@app.route("/api/devices/<int:device_id>", methods=["PATCH"])
def update_device(device_id):
    devices = read_json(DEVICES_FILE, [])
    data = request.get_json()
    for device in devices:
        if device["id"] == device_id:
            # Persist metadata changes
            for field in ["name", "icon", "onUrl", "offUrl", "kasaIp"]:
                if field in data:
                    device[field] = data[field]

            kasa_ip = device.get("kasaIp", "").strip()

            # Handle power / brightness / color
            is_control = any(k in data for k in ("on", "brightness", "hue", "saturation"))
            if is_control:
                if "on" in data:
                    device["on"]     = data["on"]
                    device["status"] = "On" if data["on"] else "Off"
                for field in ("brightness", "hue", "saturation"):
                    if field in data:
                        device[field] = data[field]

                if kasa_ip:
                    # Build Kasa light state
                    state = {}
                    if "on" in data:
                        state["on_off"] = 1 if data["on"] else 0
                    if "brightness" in data:
                        state["brightness"] = data["brightness"]
                        state["on_off"] = 1
                    if "hue" in data or "saturation" in data:
                        state["hue"]        = device.get("hue", 30)
                        state["saturation"] = device.get("saturation", 80)
                        state["brightness"] = device.get("brightness", 100)
                        state["color_temp"] = 0
                        state["on_off"]     = 1
                    _state = state
                    _name  = device["name"]
                    threading.Thread(
                        target=lambda ip=kasa_ip, s=_state, n=_name: _kasa_fire(ip, s, n),
                        daemon=True,
                    ).start()
                else:
                    # Plain HTTP URL control
                    if "on" in data:
                        url = device.get("onUrl" if data["on"] else "offUrl", "")
                        if url:
                            _name = device["name"]
                            threading.Thread(
                                target=lambda u=url, n=_name: _url_fire(u, n),
                                daemon=True,
                            ).start()

            write_json(DEVICES_FILE, devices)
            return jsonify(device)
    return jsonify({"error": "Not found"}), 404


@app.route("/api/devices/<int:device_id>", methods=["DELETE"])
def delete_device(device_id):
    devices = read_json(DEVICES_FILE, [])
    devices = [d for d in devices if d["id"] != device_id]
    write_json(DEVICES_FILE, devices)
    return jsonify({"ok": True})


DEFAULT_DEVICES = [
    {"id": 0, "name": "Room Light",  "icon": "💡", "on": False, "status": "Off", "type": "light",  "onUrl": "", "offUrl": "", "kasaIp": "", "brightness": 100, "hue": 30, "saturation": 80},
    {"id": 1, "name": "Room Switch", "icon": "🔌", "on": False, "status": "Off", "type": "switch", "onUrl": "", "offUrl": "", "kasaIp": "", "brightness": 100, "hue": 30, "saturation": 80},
]

@app.route("/api/devices/reset", methods=["POST"])
def reset_devices():
    write_json(DEVICES_FILE, DEFAULT_DEVICES)
    return jsonify(DEFAULT_DEVICES)


# ── Bob — voice assistant (pipeline lives in voice_assistant.py) ──

@app.route("/api/voice/status")
def voice_status():
    # pop=1 (the kiosk's poll) also drains queued browser commands (music
    # control). Other clients should poll without pop so they don't steal them.
    pop = request.args.get("pop") == "1"
    return jsonify(bob.status(pop_commands=pop))


@app.route("/api/voice/trigger", methods=["POST"])
def voice_trigger():
    """Push-to-talk from the widget — same flow as hearing the wake word."""
    bob.trigger()
    return jsonify({"ok": True})


@app.route("/api/voice/mics")
def voice_mics():
    return jsonify(bob.list_mics())


@app.route("/api/voice/models")
def voice_models():
    """List models available on the configured Ollama server (settings dropdown)."""
    url = (get_settings().get("ollamaUrl") or "http://localhost:11434").rstrip("/")
    try:
        tags = requests.get(f"{url}/api/tags", timeout=5).json()
        return jsonify([m["name"] for m in tags.get("models", [])])
    except Exception as e:
        return jsonify({"error": str(e)}), 502


@app.route("/api/voice/say", methods=["POST"])
def voice_say():
    """Speak a test phrase — used by the Settings 'Test voice' button."""
    data = request.get_json() or {}
    text = (data.get("text") or "").strip()[:300]
    if not text:
        return jsonify({"error": "No text"}), 400
    bob.say(text)
    return jsonify({"ok": True})


# ── Sensors (live from microcontroller at 10.10.40.47) ──

SENSOR_URL = "http://10.10.40.47/api/data"

@app.route("/api/sensors")
def get_sensors():
    # Real CPU temperature from the Pi itself
    cpu_temp = None
    try:
        with open("/sys/class/thermal/thermal_zone0/temp", "r") as f:
            cpu_temp = round(int(f.read().strip()) / 1000, 1)
    except (FileNotFoundError, ValueError):
        pass

    # Live readings from microcontroller (SHT40 + BMP280)
    try:
        resp = requests.get(SENSOR_URL, timeout=5)
        resp.raise_for_status()
        raw = resp.json()
        return jsonify({
            "temperature": raw.get("temperature_c"),
            "temperature_f": raw.get("temperature_f"),
            "humidity": raw.get("humidity"),
            "pressure": raw.get("pressure_hpa"),
            "altitude": raw.get("altitude_m"),
            "bmp_temperature": raw.get("bmp_temperature_c"),
            "sht40_ok": raw.get("sht40_ok"),
            "bmp280_ok": raw.get("bmp280_ok"),
            "sensor_uptime": raw.get("uptime_seconds"),
            "cpu_temp": cpu_temp,
        })
    except Exception as e:
        print(f"[Sensors] Microcontroller unreachable: {e}")
        return jsonify({
            "temperature": None,
            "humidity": None,
            "pressure": None,
            "altitude": None,
            "cpu_temp": cpu_temp,
            "error": "Sensor offline",
        })


@app.route("/api/exit", methods=["POST"])
def exit_app():
    """Shut down the app cleanly."""
    import os, signal
    os.kill(os.getpid(), signal.SIGTERM)
    return "", 204


# ═══════════════════════════════════════════
#  Start
# ═══════════════════════════════════════════

def _kill_duplicate_instances():
    """Terminate any other process already running this same app.py, so
    repeated manual/dev launches (or a lingering systemd-managed copy) don't
    pile up in the background eating RAM and fighting over port 5000."""
    import psutil

    this_pid = os.getpid()
    this_script = os.path.abspath(__file__)
    for proc in psutil.process_iter(["pid", "cmdline", "cwd"]):
        if proc.info["pid"] == this_pid:
            continue
        try:
            cmdline = proc.info["cmdline"] or []
            match = False
            for arg in cmdline:
                if not arg.endswith("app.py"):
                    continue
                candidate = arg if os.path.isabs(arg) else os.path.join(proc.info["cwd"] or "", arg)
                if os.path.abspath(candidate) == this_script:
                    match = True
                    break
            if not match:
                continue

            print(f"[NestPi] Duplicate instance found (PID {proc.info['pid']}), terminating...")
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except psutil.TimeoutExpired:
                print(f"[NestPi] PID {proc.info['pid']} didn't exit in time, killing...")
                proc.kill()
        except (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess):
            continue


if __name__ == "__main__":
    _kill_duplicate_instances()

    import webview

    class Api:
        def __init__(self):
            self._window = None
        def set_window(self, window):
            self._window = window
        def close(self):
            if self._window:
                self._window.destroy()

    api_bridge = Api()

    # Wait briefly for the network before the initial fetches. On the Pi, this
    # script often launches before Wi-Fi is associated, and blowing 10s per
    # timed-out request at boot means the UI loads with "Unavailable" stuck on
    # every card. Quick TCP probe to a known host; skip initial fetch if down
    # and let the background fetcher pick it up 30s later.
    def _network_ready(timeout=1.0):
        try:
            with socket.create_connection(("1.1.1.1", 53), timeout=timeout):
                return True
        except OSError:
            return False

    print("[NestPi] Waiting for network...")
    network_up = False
    for _ in range(15):  # up to ~15s
        if _network_ready():
            network_up = True
            break
        time.sleep(1)

    if network_up:
        print("[NestPi] Fetching weather...")
        fetch_weather()
        print("[NestPi] Fetching news...")
        fetch_news()
    else:
        print("[NestPi] Network not ready — background fetcher will retry.")

    print("[NestPi] Starting background fetcher...")

    fetcher = threading.Thread(target=background_fetcher, daemon=True)
    fetcher.start()

    print("[NestPi] Starting Bob (voice assistant)...")
    bob.start()

    # Run Flask in a background thread — PyWebView must own the main thread
    flask_thread = threading.Thread(
        target=lambda: app.run(host="0.0.0.0", port=5000, debug=False, use_reloader=False),
        daemon=True,
    )
    flask_thread.start()

    # Wait until Flask is actually responding before opening the window
    for _ in range(30):
        try:
            requests.get("http://127.0.0.1:5000/api/layout", timeout=1)
            break
        except Exception:
            time.sleep(0.5)

    print("[NestPi] Opening window...")
    window = webview.create_window(
        "NestPi",
        "http://127.0.0.1:5000",
        fullscreen=True,
        frameless=True,
        js_api=api_bridge,
    )
    api_bridge.set_window(window)
    webview.start()
