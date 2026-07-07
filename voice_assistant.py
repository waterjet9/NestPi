"""
Bob — NestPi's local voice assistant. Everything runs on-device:

  arecord (USB mic) ─► Vosk wake-word grammar ("bob") ─► chime
      ─► Vosk free-form speech-to-text ─► Ollama chat (with tools)
      ─► Piper text-to-speech ─► aplay (HDMI)

Efficiency: while idle, the recognizer runs with a two-token grammar
([wake word, "[unk]"]) so Kaldi's search space is tiny — this is what makes
always-on listening cheap enough for the Pi 5. The full-vocabulary recognizer
is only created for the few seconds after the wake word fires.

Tools call NestPi's own HTTP API on 127.0.0.1:5000 so device/task logic
(Kasa control, daily-task reset, write_json locking) is reused, not duplicated.

The mic is captured via `arecord` with a plughw: device so ALSA resamples any
mic to 16 kHz mono for us — no PortAudio dependency, and hot-unplugging just
ends the stream (we notice and go to "no-mic" until it returns).
"""

import json
import math
import os
import re
import shutil
import struct
import subprocess
import threading
import time
import wave

import requests

BASE_DIR    = os.path.dirname(os.path.abspath(__file__))
MODELS_DIR  = os.path.join(BASE_DIR, "models")
VOSK_MODEL  = os.path.join(MODELS_DIR, "vosk-small-en")
PIPER_VOICE = os.path.join(MODELS_DIR, "en_US-ryan-high.onnx")
CHIME_WAKE  = os.path.join(MODELS_DIR, "chime_wake.wav")
CHIME_FAIL  = os.path.join(MODELS_DIR, "chime_fail.wav")
TTS_WAV     = "/dev/shm/nestpi_bob_tts.wav"  # tmpfs — no SD-card wear per reply

SAMPLE_RATE  = 16000
CHUNK_BYTES  = 4000          # 0.125 s of S16_LE mono @ 16 kHz

# Playback must go through PipeWire (pw-play): the desktop session owns the
# audio devices, and raw ALSA (aplay) plays into the void while e.g. the
# browser's alarm chime is audible. aplay is only the headless fallback.
_PLAYER = ["pw-play"] if shutil.which("pw-play") else ["aplay", "-q"]

# Retried once when the configured (e.g. cloud) model is unreachable, so Bob
# still answers with the network down.
FALLBACK_MODEL = "llama3.2:1b"
NESTPI_API   = "http://127.0.0.1:5000/api"
COMMAND_MAX_SECS   = 12      # hard cap on one utterance
COMMAND_QUIET_SECS = 5       # give up if nothing was said at all
WAKE_CONF          = 0.90    # min per-word Vosk confidence to accept the wake word

# Kept deliberately short: on the Pi's CPU, prompt length is the dominant
# latency cost — every extra sentence here is real seconds per reply.
SYSTEM_PROMPT = (
    "You are Bob, the voice assistant of a smart-home dashboard. Input comes "
    "from speech recognition (expect small errors); your reply is spoken aloud. "
    "Reply in 1-2 short spoken sentences, no markdown or emoji. Use tools for "
    "live data or actions, never for greetings or chit-chat. Only "
    "restart/shutdown when explicitly asked. Now: {now}."
)


def _tool(name, desc, props=None, required=None):
    return {"type": "function", "function": {
        "name": name, "description": desc,
        "parameters": {"type": "object", "properties": props or {},
                       "required": required or []},
    }}


TOOL_SPECS = [
    _tool("get_weather", "Current outdoor weather at home."),
    _tool("list_devices", "List smart devices and on/off state."),
    _tool("control_device", "Turn a device on or off by name.",
          {"name": {"type": "string"},
           "state": {"type": "string", "enum": ["on", "off"]}},
          ["name", "state"]),
    _tool("list_tasks", "Read the to-do list."),
    _tool("add_task", "Add a to-do item.",
          {"text": {"type": "string"}}, ["text"]),
    _tool("music_control", "Control dashboard music playback.",
          {"action": {"type": "string",
                      "enum": ["play", "pause", "next", "previous"]}},
          ["action"]),
    _tool("restart_system", "Reboot this computer."),
    _tool("shutdown_system", "Power off this computer."),
]


class BobAssistant:
    def __init__(self, get_settings):
        self._get_settings = get_settings
        self._lock = threading.Lock()
        self._state = "starting"
        self._heard = ""
        self._reply = ""
        self._error = ""
        self._updated = time.time()
        self._config_gen = 0          # bumped by configure() → streams restart
        self._trigger = threading.Event()   # push-to-talk from the widget
        self._ui_commands = []        # commands the browser must execute (music)
        self._vosk_model = None
        self._piper_voice = None
        self._thread = None

    # ── Public API (called from Flask routes) ──

    def start(self):
        if self._thread:
            return
        self._thread = threading.Thread(target=self._run, daemon=True, name="bob-voice")
        self._thread.start()

    def configure(self):
        """Settings changed — make the listen loop re-read config and restart its stream."""
        self._config_gen += 1

    def trigger(self):
        """Push-to-talk: behave as if the wake word was just heard."""
        self._trigger.set()

    def status(self, pop_commands=False):
        with self._lock:
            out = {
                "state": self._state,
                "heard": self._heard,
                "reply": self._reply,
                "error": self._error,
                "updated": self._updated,
            }
            if pop_commands:
                out["commands"], self._ui_commands = self._ui_commands, []
            else:
                out["commands"] = []
        return out

    def say(self, text):
        """Speak arbitrary text (used by the Settings 'test voice' button)."""
        threading.Thread(target=self._speak, args=(text,), daemon=True).start()

    @staticmethod
    def list_mics():
        """Parse `arecord -l` into selectable capture devices."""
        mics = []
        try:
            out = subprocess.run(["arecord", "-l"], capture_output=True, text=True,
                                 timeout=5).stdout
        except Exception:
            return mics
        for m in re.finditer(r"card (\d+): (\S+) \[([^\]]+)\], device (\d+): [^\[]*\[([^\]]+)\]", out):
            card_num, card_id, card_name, dev_num, dev_name = m.groups()
            mics.append({
                # CARD=name is stable across reboots, unlike card numbers
                "id": f"plughw:CARD={card_id},DEV={dev_num}",
                "label": f"{card_name} — {dev_name}",
            })
        return mics

    # ── Config ──

    def _config(self):
        s = self._get_settings()
        return {
            "gen":       self._config_gen,
            "enabled":   bool(s.get("voiceEnabled", True)),
            "mic":       (s.get("voiceMic") or "").strip(),
            "wake":      (s.get("voiceWakeWord") or "bob").strip().lower(),
            "ollamaUrl": (s.get("ollamaUrl") or "http://localhost:11434").rstrip("/"),
            "model":     (s.get("voiceModel") or "llama3.2:3b").strip(),
        }

    def _set(self, state=None, heard=None, reply=None, error=""):
        with self._lock:
            if state is not None:
                self._state = state
            if heard is not None:
                self._heard = heard
            if reply is not None:
                self._reply = reply
            self._error = error
            self._updated = time.time()

    # ── Main loop ──

    def _run(self):
        _ensure_chimes()
        while True:
            try:
                cfg = self._config()
                if not cfg["enabled"]:
                    self._set(state="off")
                    self._wait_for_change(cfg)
                    continue
                mic = cfg["mic"] or self._first_mic()
                if not mic:
                    self._set(state="no-mic", error="No microphone detected — plug in a USB mic")
                    self._wait_for_change(cfg, timeout=5)
                    continue
                self._ensure_vosk()
                self._listen(mic, cfg)
            except Exception as e:
                print(f"[Bob] listener error: {e}")
                self._set(state="error", error=str(e))
                time.sleep(5)

    def _wait_for_change(self, cfg, timeout=None):
        """Sleep until settings change (or timeout). Cheap poll — no audio open."""
        start = time.time()
        while cfg["gen"] == self._config_gen:
            if timeout is not None and time.time() - start > timeout:
                return
            if self._trigger.is_set() and not cfg["enabled"]:
                self._trigger.clear()  # ignore push-to-talk while disabled
            time.sleep(0.5)

    def _first_mic(self):
        mics = self.list_mics()
        return mics[0]["id"] if mics else None

    def _spawn_arecord(self, mic):
        return subprocess.Popen(
            ["arecord", "-q", "-D", mic, "-f", "S16_LE", "-r", str(SAMPLE_RATE),
             "-c", "1", "-t", "raw"],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )

    def _listen(self, mic, cfg):
        """One wake-word listening session. Returns to _run when the stream dies,
        settings change, or after finishing an interaction (stream is reopened
        fresh so Bob never hears his own reply)."""
        from vosk import KaldiRecognizer
        self._trigger.clear()  # drop push-to-talk taps from before this session
        proc = self._spawn_arecord(mic)
        try:
            # Grammar-limited recognizer: wake word or [unk]. This is the
            # low-CPU idle state — the whole point of the Vosk approach.
            wake_rec = KaldiRecognizer(self._vosk_model, SAMPLE_RATE,
                                       json.dumps([cfg["wake"], "[unk]"]))
            wake_rec.SetWords(True)
            self._set(state="idle", error="")
            while True:
                if cfg["gen"] != self._config_gen:
                    return
                if self._trigger.is_set():
                    self._trigger.clear()
                    self._interact(proc, cfg)
                    return
                chunk = proc.stdout.read(CHUNK_BYTES)
                if not chunk:
                    self._set(state="no-mic", error="Microphone disconnected")
                    time.sleep(3)
                    return
                # Only confident *final* results count. The two-token grammar
                # makes Vosk eager to hear the wake word in any speech, so
                # partial results are far too trigger-happy — the confidence
                # gate on the endpointed result does the real filtering.
                if wake_rec.AcceptWaveform(chunk) and \
                        self._wake_heard(wake_rec.Result(), cfg["wake"]):
                    self._interact(proc, cfg)
                    return
        finally:
            if proc.poll() is None:
                proc.kill()
            if proc.stdout:
                proc.stdout.close()

    @staticmethod
    def _wake_heard(result_json, wake):
        r = json.loads(result_json)
        if wake not in r.get("text", ""):
            return False
        wanted = set(wake.split())
        confs = [w.get("conf", 0.0) for w in r.get("result", [])
                 if w.get("word") in wanted]
        return bool(confs) and min(confs) >= WAKE_CONF

    def _interact(self, proc, cfg):
        """Wake word heard: chime, capture one utterance, answer it."""
        from vosk import KaldiRecognizer
        _play(CHIME_WAKE)  # non-blocking — cue plays while we start capturing
        self._set(state="listening", heard="", reply="", error="")

        rec = KaldiRecognizer(self._vosk_model, SAMPLE_RATE)
        text, spoke = "", False
        start = time.time()
        while time.time() - start < COMMAND_MAX_SECS:
            chunk = proc.stdout.read(CHUNK_BYTES)
            if not chunk:
                break
            if rec.AcceptWaveform(chunk):
                # Vosk endpointer detected end-of-utterance
                text = json.loads(rec.Result()).get("text", "")
                if text:
                    break
            else:
                if json.loads(rec.PartialResult()).get("partial"):
                    spoke = True
                elif not spoke and time.time() - start > COMMAND_QUIET_SECS:
                    break  # woke Bob but said nothing
        if not text:
            text = json.loads(rec.FinalResult()).get("text", "")

        # Stop the mic for the think/speak phase — Bob must not hear himself.
        if proc.poll() is None:
            proc.kill()

        if not text:
            _play(CHIME_FAIL)
            self._set(state="idle")
            return

        self._set(state="thinking", heard=text)
        try:
            reply = self._ask_ollama(text, cfg)
        except Exception as e:
            print(f"[Bob] ollama error ({cfg['model']}): {e}")
            reply = None
            if cfg["model"] != FALLBACK_MODEL:
                # Cloud model unreachable (offline?) — answer with the local one.
                try:
                    reply = self._ask_ollama(text, {**cfg, "model": FALLBACK_MODEL})
                except Exception as e2:
                    print(f"[Bob] fallback error: {e2}")
            if reply is None:
                reply = "Sorry, I couldn't reach my language model. Check the Ollama server in settings."
                self._set(error=str(e))
        self._set(state="speaking", reply=reply)
        self._speak(reply)
        self._set(state="idle")

    # ── Ollama ──

    def _ask_ollama(self, text, cfg):
        messages = [
            {"role": "system",
             "content": SYSTEM_PROMPT.format(now=time.strftime("%A, %B %d %Y, %I:%M %p"))},
            {"role": "user", "content": text},
        ]
        for _ in range(5):  # tool-call rounds
            resp = requests.post(
                f"{cfg['ollamaUrl']}/api/chat",
                json={"model": cfg["model"], "messages": messages, "stream": False,
                      "tools": TOOL_SPECS, "keep_alive": "60m",
                      # num_predict bounds generation time — replies are spoken,
                      # so anything past a couple of sentences is waste anyway
                      "options": {"temperature": 0.4, "num_predict": 200}},
                timeout=180,
            )
            resp.raise_for_status()
            msg = resp.json().get("message", {})
            messages.append(msg)
            calls = msg.get("tool_calls") or []
            if not calls:
                return _cleanup_for_speech(msg.get("content", "")) or \
                    "Sorry, I came up empty on that one."
            for call in calls:
                fn = call.get("function", {})
                result = self._run_tool(fn.get("name", ""), fn.get("arguments") or {})
                messages.append({"role": "tool", "content": json.dumps(result)})
        return "Sorry, I got stuck working on that one."

    # ── Tools (call NestPi's own HTTP API so existing logic is reused) ──

    def _run_tool(self, name, args):
        try:
            return self._run_tool_inner(name, args)
        except Exception as e:
            return {"error": f"tool failed: {e}"}

    def _run_tool_inner(self, name, args):
        if name == "get_weather":
            w = requests.get(f"{NESTPI_API}/weather", timeout=10).json() or {}
            keys = ("temp", "temperature", "desc", "description", "wind",
                    "windSpeed", "humidity", "unit", "feels_like", "high", "low")
            slim = {k: w[k] for k in keys if k in w}
            return slim or w

        if name == "list_devices":
            devs = requests.get(f"{NESTPI_API}/devices", timeout=10).json()
            return [{"name": d.get("name"), "on": d.get("on", False)} for d in devs]

        if name == "control_device":
            want = (args.get("name") or "").strip().lower()
            state = args.get("state") == "on"
            devs = requests.get(f"{NESTPI_API}/devices", timeout=10).json()
            match = next((d for d in devs if d.get("name", "").lower() == want), None)
            if match is None:  # fuzzy: substring either way
                match = next((d for d in devs
                              if want in d.get("name", "").lower()
                              or d.get("name", "").lower() in want), None)
            if match is None:
                return {"error": "no such device",
                        "available": [d.get("name") for d in devs]}
            requests.patch(f"{NESTPI_API}/devices/{match['id']}",
                           json={"on": state}, timeout=10)
            return {"ok": True, "device": match.get("name"),
                    "now": "on" if state else "off"}

        if name == "list_tasks":
            tasks = requests.get(f"{NESTPI_API}/tasks", timeout=10).json()
            return [{"text": t.get("text"), "done": t.get("done", False)}
                    for t in tasks]

        if name == "add_task":
            task_text = (args.get("text") or "").strip()
            if not task_text:
                return {"error": "empty task text"}
            requests.post(f"{NESTPI_API}/tasks",
                          json={"text": task_text, "from": "Bob"}, timeout=10)
            return {"ok": True, "added": task_text}

        if name == "music_control":
            action = args.get("action", "")
            if action not in ("play", "pause", "next", "previous"):
                return {"error": "unknown action"}
            with self._lock:
                self._ui_commands.append({"type": "music", "action": action})
            return {"ok": True, "action": action,
                    "note": "sent to the dashboard's music player"}

        if name == "restart_system":
            threading.Timer(6.0, lambda: subprocess.run(
                ["sudo", "-n", "reboot"], timeout=30)).start()
            return {"ok": True, "note": "rebooting in a few seconds — say goodbye"}

        if name == "shutdown_system":
            threading.Timer(6.0, lambda: subprocess.run(
                ["sudo", "-n", "shutdown", "-h", "now"], timeout=30)).start()
            return {"ok": True, "note": "powering off in a few seconds — say goodbye"}

        return {"error": f"unknown tool {name}"}

    # ── Speech output ──

    def _ensure_vosk(self):
        if self._vosk_model is None:
            import vosk
            vosk.SetLogLevel(-1)
            self._vosk_model = vosk.Model(VOSK_MODEL)

    def _ensure_piper(self):
        if self._piper_voice is None:
            from piper import PiperVoice
            self._piper_voice = PiperVoice.load(PIPER_VOICE)
        return self._piper_voice

    def _speak(self, text):
        text = (text or "").strip()
        if not text:
            return
        try:
            voice = self._ensure_piper()
            with wave.open(TTS_WAV, "wb") as w:
                voice.synthesize_wav(text, w)
            subprocess.run(_PLAYER + [TTS_WAV], timeout=120,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception as e:
            print(f"[Bob] TTS failed: {e}")


# ── Chimes: short instrument-panel tones, generated once at first run ──

def _write_tone(path, notes, secs=0.14, rate=22050, volume=0.4):
    """notes: list of frequencies played back-to-back, each with an exp decay."""
    frames = bytearray()
    n = int(rate * secs)
    for freq in notes:
        for i in range(n):
            t = i / rate
            amp = volume * math.exp(-6 * t / secs)
            frames += struct.pack("<h", int(32767 * amp * math.sin(2 * math.pi * freq * t)))
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(bytes(frames))


def _ensure_chimes():
    try:
        if not os.path.exists(CHIME_WAKE):
            _write_tone(CHIME_WAKE, [880, 1318.5])       # A5 → E6: "I'm listening"
        if not os.path.exists(CHIME_FAIL):
            _write_tone(CHIME_FAIL, [392, 261.6])        # G4 → C4: "didn't catch that"
    except Exception as e:
        print(f"[Bob] chime generation failed: {e}")


def _play(path):
    """Fire-and-forget wav playback on the session's default output."""
    if os.path.exists(path):
        subprocess.Popen(_PLAYER + [path],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _cleanup_for_speech(text):
    """Make LLM output safe/pleasant for TTS: no think-blocks, no markdown,
    symbols spelled out, and proper end punctuation so Piper phrases naturally."""
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.DOTALL)
    text = re.sub(r"[*_#`]+", "", text)
    text = (text.replace("°F", " degrees Fahrenheit")
                .replace("°C", " degrees Celsius")
                .replace("°", " degrees")
                .replace("%", " percent"))
    text = re.sub(r"\s*[—–]\s*", ", ", text)   # dashes become spoken pauses
    text = re.sub(r"\s+", " ", text).strip()
    if text and text[-1] not in ".!?":
        text += "."
    if len(text) > 500:  # cut at a sentence boundary — replies should be spoken-short
        cut = text[:500]
        dot = cut.rfind(". ")
        text = cut[:dot + 1] if dot > 100 else cut
    return text
