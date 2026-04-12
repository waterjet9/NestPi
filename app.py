"""
NestPi — Smart Home Dashboard
Flask backend serving real data: weather from Open-Meteo, news from RSS feeds,
persistent tasks/devices/layout via JSON files.
"""

import json
import random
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

# ── Kasa Local Protocol (TP-Link XOR TCP, port 9999) ──

def _kasa_xor(data, key=171):
    result = bytearray()
    for byte in data:
        key = key ^ byte
        result.append(key)
    return bytes(result)

def kasa_send(ip, command, port=9999, timeout=5):
    """Send an XOR-encrypted JSON command to a Kasa device and return the response."""
    payload = json.dumps(command).encode("utf-8")
    encrypted = pack(">I", len(payload)) + _kasa_xor(payload)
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

def kasa_set_state(ip, **kwargs):
    """Set light state on a Kasa bulb/strip. kwargs: on_off, brightness, hue, saturation, color_temp."""
    state = {k: v for k, v in kwargs.items() if v is not None}
    return kasa_send(ip, {
        "smartlife.iot.smartbulb.lightingservice": {
            "transition_light_state": state
        }
    })


app = Flask(__name__)

# ── Paths ──
DATA_DIR = Path(__file__).parent / "data"
LAYOUT_FILE   = DATA_DIR / "layout.json"
TASKS_FILE    = DATA_DIR / "tasks.json"
DEVICES_FILE  = DATA_DIR / "devices.json"
SETTINGS_FILE = DATA_DIR / "settings.json"
STREAK_FILE   = DATA_DIR / "streak.json"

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
}

def get_settings():
    """Return settings merged with defaults so new keys always exist."""
    saved = read_json(SETTINGS_FILE, {})
    return {**DEFAULT_SETTINGS, **saved}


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
    """Write data to a JSON file."""
    with open(filepath, "w") as f:
        json.dump(data, f, indent=2)


# ═══════════════════════════════════════════
#  Weather Cache (Open-Meteo, free, no key)
# ═══════════════════════════════════════════

weather_cache = {"data": None, "fetched_at": 0}
WEATHER_TTL = 600  # refresh every 10 minutes

def fetch_weather():
    """Fetch current weather from Open-Meteo API using saved settings."""
    try:
        s = get_settings()
        lat  = s.get("weatherLat", 29.9691)
        lon  = s.get("weatherLon", -95.6972)
        unit = "fahrenheit" if s.get("tempUnit", "F") == "F" else "celsius"
        spd  = "mph" if unit == "fahrenheit" else "kmh"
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
        }
        weather_cache["fetched_at"] = time.time()
    except Exception as e:
        print(f"[Weather] Fetch failed: {e}")
        if weather_cache["data"] is None:
            weather_cache["data"] = {
                "temp": "--", "humidity": "--", "wind": "--",
                "pressure": "--", "description": "Unavailable",
                "icon": "❓", "sunset": "--"
            }


def decode_weather(code):
    """Convert WMO weather code to description + emoji."""
    mapping = {
        0: ("Clear sky", "☀️"),
        1: ("Mainly clear", "🌤️"),
        2: ("Partly cloudy", "⛅"),
        3: ("Overcast", "☁️"),
        45: ("Foggy", "🌫️"),
        48: ("Rime fog", "🌫️"),
        51: ("Light drizzle", "🌦️"),
        53: ("Drizzle", "🌦️"),
        55: ("Dense drizzle", "🌧️"),
        61: ("Light rain", "🌦️"),
        63: ("Rain", "🌧️"),
        65: ("Heavy rain", "🌧️"),
        71: ("Light snow", "🌨️"),
        73: ("Snow", "❄️"),
        75: ("Heavy snow", "❄️"),
        80: ("Rain showers", "🌦️"),
        81: ("Moderate showers", "🌧️"),
        82: ("Violent showers", "⛈️"),
        95: ("Thunderstorm", "⛈️"),
        96: ("Thunderstorm + hail", "⛈️"),
        99: ("Thunderstorm + heavy hail", "⛈️"),
    }
    return mapping.get(code, ("Unknown", "🌡️"))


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
                feed = feedparser.parse(feed_url)
                for entry in feed.entries[:5]:
                    articles.append({
                        "headline": entry.get("title", "No title"),
                        "source": source_name,
                        "link": entry.get("link", ""),
                        "published": entry.get("published", ""),
                    })
            except Exception:
                continue

        random.shuffle(articles)
        news_cache["data"] = articles
        news_cache["fetched_at"] = time.time()
    except Exception as e:
        print(f"[News] Fetch failed: {e}")
        if news_cache["data"] is None:
            news_cache["data"] = []


# ═══════════════════════════════════════════
#  Background Fetch Thread
# ═══════════════════════════════════════════

def background_fetcher():
    """Periodically refresh weather and news in the background."""
    while True:
        now = time.time()
        if now - weather_cache["fetched_at"] >= WEATHER_TTL:
            fetch_weather()
        if now - news_cache["fetched_at"] >= NEWS_TTL:
            fetch_news()
        time.sleep(30)


# ═══════════════════════════════════════════
#  Routes — Pages
# ═══════════════════════════════════════════

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/version")
def get_version():
    """Returns a hash of all source files. Frontend polls this to auto-reload."""
    h = hashlib.md5()
    for filepath in [
        Path(__file__),
        Path(__file__).parent / "templates" / "index.html",
        Path(__file__).parent / "static" / "style.css",
        Path(__file__).parent / "static" / "app.js",
    ]:
        try:
            h.update(filepath.read_bytes())
        except FileNotFoundError:
            pass
    return jsonify({"version": h.hexdigest()})


# ═══════════════════════════════════════════
#  Routes — API
# ═══════════════════════════════════════════

# ── Settings ──

@app.route("/api/settings", methods=["GET"])
def api_get_settings():
    return jsonify(get_settings())

@app.route("/api/settings", methods=["POST"])
def api_save_settings():
    data = request.get_json()
    if not isinstance(data, dict):
        return jsonify({"error": "Expected an object"}), 400
    current = get_settings()
    current.update(data)
    write_json(SETTINGS_FILE, current)
    # If lat/lon or tempUnit changed, invalidate weather cache so it refetches
    if any(k in data for k in ("weatherLat", "weatherLon", "tempUnit")):
        weather_cache["fetched_at"] = 0
    return jsonify(current)

@app.route("/api/settings/background", methods=["POST"])
def upload_background():
    """Accept a background image file upload, save to static/backgrounds/."""
    if "file" not in request.files:
        return jsonify({"error": "No file"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "Empty filename"}), 400
    # Only allow image types
    allowed = {".jpg", ".jpeg", ".png", ".gif", ".webp"}
    suffix = Path(f.filename).suffix.lower()
    if suffix not in allowed:
        return jsonify({"error": "Invalid file type"}), 400
    dest = BACKGROUNDS_DIR / f.filename
    f.save(dest)
    url = f"/static/backgrounds/{f.filename}"
    # Save the URL into settings
    current = get_settings()
    current["backgroundImage"] = url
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
    if news_cache["data"] is None:
        fetch_news()
    # Serve a shuffled copy so the widget feels fresh each load
    pool = list(news_cache["data"])
    random.shuffle(pool)
    return jsonify(pool)


# ── Daily Quote ──

quote_cache = {"data": None, "fetched_at": 0}
QUOTE_TTL = 86400  # new quote every 24 hours

QUOTE_FALLBACK = [
    {"content": "The best way to predict the future is to invent it.", "author": "Alan Kay"},
    {"content": "Any sufficiently advanced technology is indistinguishable from magic.", "author": "Arthur C. Clarke"},
    {"content": "The only way to do great work is to love what you do.", "author": "Steve Jobs"},
    {"content": "First, solve the problem. Then, write the code.", "author": "John Johnson"},
    {"content": "Talk is cheap. Show me the code.", "author": "Linus Torvalds"},
]

def fetch_quote():
    """Fetch a random quote from quotable.io, fall back to local list."""
    try:
        resp = requests.get("https://api.quotable.io/random?minLength=40&maxLength=120", timeout=6)
        resp.raise_for_status()
        data = resp.json()
        quote_cache["data"] = {"content": data["content"], "author": data["author"]}
    except Exception:
        import random as _r
        quote_cache["data"] = _r.choice(QUOTE_FALLBACK)
    quote_cache["fetched_at"] = time.time()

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

def load_epic_claimed():
    if EPIC_CLAIMED_FILE.exists():
        return json.loads(EPIC_CLAIMED_FILE.read_text())
    return []

def save_epic_claimed(titles):
    EPIC_CLAIMED_FILE.write_text(json.dumps(titles))

@app.route("/api/epic")
def get_epic():
    now = time.time()
    if epic_cache["data"] is None or now - epic_cache["fetched_at"] >= EPIC_TTL:
        fetch_epic_games()
    claimed = load_epic_claimed()
    games = []
    for g in (epic_cache["data"] or []):
        g2 = dict(g)
        g2["claimed"] = g["title"] in claimed
        games.append(g2)
    return jsonify(games)

@app.route("/api/epic/claim", methods=["POST"])
def claim_epic():
    claimed = load_epic_claimed()
    titles = [g["title"] for g in (epic_cache["data"] or [])]
    for t in titles:
        if t not in claimed:
            claimed.append(t)
    save_epic_claimed(claimed)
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
    try:
        upstream = requests.get(url, stream=True, timeout=10)
        return Response(
            stream_with_context(upstream.iter_content(chunk_size=8192)),
            content_type=upstream.headers.get("Content-Type", "audio/mpeg"),
        )
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@app.route("/api/music/cover/<cover_id>")
def music_cover(cover_id):
    url, err = _subsonic_url("getCoverArt", f"id={cover_id}&size=120")
    if err:
        return jsonify({"error": err}), 400
    try:
        upstream = requests.get(url, stream=True, timeout=6)
        return Response(
            stream_with_context(upstream.iter_content(chunk_size=4096)),
            content_type=upstream.headers.get("Content-Type", "image/jpeg"),
        )
    except Exception as e:
        return jsonify({"error": str(e)}), 500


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
                    try:
                        kasa_set_state(kasa_ip, **state)
                    except Exception as e:
                        print(f"[Kasa] {device['name']}: {e}")
                else:
                    # Plain HTTP URL control
                    if "on" in data:
                        url = device.get("onUrl" if data["on"] else "offUrl", "")
                        if url:
                            try:
                                requests.get(url, timeout=3)
                            except Exception as e:
                                print(f"[Device] URL failed for {device['name']}: {e}")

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


# ═══════════════════════════════════════════
#  Start
# ═══════════════════════════════════════════

if __name__ == "__main__":
    # Initial data fetch
    print("[NestPi] Fetching weather...")
    fetch_weather()
    print("[NestPi] Fetching news...")
    fetch_news()
    print("[NestPi] Starting background fetcher...")

    fetcher = threading.Thread(target=background_fetcher, daemon=True)
    fetcher.start()

    print("[NestPi] Dashboard running at http://localhost:5000")
    app.run(host="0.0.0.0", port=5000, debug=True, use_reloader=True)
