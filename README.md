# NestPi

A self-hosted smart home dashboard for a Raspberry Pi touchscreen. Built with Flask + vanilla JS — no heavy frameworks. All state lives in JSON files on disk; nothing goes to the cloud.

When you run it on the Pi, the app opens its **own fullscreen kiosk window** (via PyWebView) — you don't need a separate browser.

## Widgets

Every widget is draggable and resizable (tap the pencil/edit button). Available widgets:

- **Clock** — time & date
- **Weather** — live forecast (NWS for US locations, Open-Meteo elsewhere)
- **Clock + Weather** — combined card
- **Sensors** — live temperature, humidity, pressure & altitude from a microcontroller, plus Pi CPU temp
- **Devices** — smart-home controls (TP-Link Kasa bulbs/switches + plain on/off URLs)
- **Music** — audio player backed by a Navidrome/Subsonic server
- **News** — live headlines from tech RSS feeds
- **Calendar** — today's events
- **Tasks** — to-do list with daily recurring tasks
- **Streak** — daily streak counter
- **Free Games** — currently-free games on Epic & Steam, with claim tracking
- **Quote** — a daily motivational quote generated locally by Ollama
- **Voice** — voice assistant using the browser's built-in Web Speech API

---

## Requirements

- Raspberry Pi (tested on Pi 5) with a touchscreen
- Python 3.10+
- Internet connection (for weather, news, free-games feeds)
- Optional: a local [Ollama](https://ollama.com/) server for the Quote widget
- Optional: a Navidrome/Subsonic server for the Music widget

---

## Setup

### 1. Clone the repo

```bash
git clone https://github.com/waterjet9/NestPi.git
cd NestPi
```

### 2. Create a virtual environment and install dependencies

```bash
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

### 3. Configure your settings

```bash
cp data/settings.example.json data/settings.json
nano data/settings.json
```

Set your:
- `weatherLat` / `weatherLon` — your coordinates (find them on Google Maps)
- `tempUnit` — `"F"` or `"C"`
- `newsCount` — how many headlines the News widget shows
- `navidromeUrl` / `navidromeUser` / `navidromePass` — only needed for the Music widget
- `ollamaUrl` — only needed for the Quote widget (defaults to `http://localhost:11434`)

Most appearance settings (theme, colors, fonts, background image) are changed from the in-app Settings panel, not this file.

### 4. Run the dashboard

```bash
source venv/bin/activate
python app.py
```

On the Pi this opens a fullscreen PyWebView window. For headless/browser development on another machine:

```bash
venv/bin/python -c "from app import app; app.run(host='127.0.0.1', port=5000)"
```

Then open `http://localhost:5000` in a browser.

---

## Run as a system service (auto-start on boot)

The app launches its own fullscreen window, so the service is all you need — no separate browser/kiosk launcher.

Copy and edit the service file:

```bash
sudo cp nestpi.service /etc/systemd/system/nestpi.service
sudo nano /etc/systemd/system/nestpi.service
```

Replace `YOUR_USERNAME` and `/path/to/nestpi` with your actual username and the full path where you cloned the repo (e.g. `/home/pi/NestPi`). Also set `XDG_RUNTIME_DIR=/run/user/<your-uid>` (run `id -u` to find your uid) so PyWebView can reach the display.

Then enable and start it:

```bash
sudo systemctl daemon-reload
sudo systemctl enable nestpi
sudo systemctl start nestpi

sudo systemctl restart nestpi   # apply Python changes
sudo journalctl -u nestpi -f    # live logs
```

The frontend polls `/api/version` (an md5 of `app.py`, `index.html`, `style.css`, `app.js`) and auto-reloads when frontend files change — so editing `app.js`/`style.css`/`index.html` reloads the kiosk on its own. Changes to `app.py` still need a `systemctl restart`.

---

## Quick install / uninstall

Instead of the manual venv + service steps above, two scripts handle everything so the whole app stays self-contained and easy to remove:

```bash
./install.sh              # venv + deps + settings + systemd service, then enables & starts it
./uninstall.sh            # remove the systemd service, KEEP your data and venv
./uninstall.sh --purge    # also delete venv/ and all runtime data (keeps settings.example.json)
```

`install.sh` is idempotent — re-run it any time to refresh the venv or reinstall the service. It generates the systemd unit from `nestpi.service` with your real username/path/uid filled in automatically, and prints the LAN URL of the add-a-task page when done.

> The morning-update routine (below) is a personal developer tool and is **not** managed by these scripts — install/remove its cron entry yourself.

### Add to-do items from your phone

Once running, anyone on the same Wi-Fi can open **`http://<pi-ip>:5000/add`** (find the IP with `hostname -I`), type a to-do, and it appears in the Tasks widget with a brief popup on the dashboard.

> Note: this binds the dashboard to your whole local network, so other devices on the Wi-Fi can also reach Settings and device controls. Only enable on a trusted home network.

---

## Device control

NestPi controls TP-Link Kasa smart bulbs and switches over their local LAN protocol (XOR-encrypted TCP on port 9999 — no cloud account required). Add a device in the Devices widget and enter its local IP in the `kasaIp` field. Devices without a Kasa IP fall back to plain on/off HTTP URLs (`onUrl` / `offUrl`).

---

## Sensor widget

The Sensors widget reads from a microcontroller (ESP32/Arduino/etc.) that serves readings as JSON over HTTP. The endpoint is currently **hardcoded** in `app.py` as:

```python
SENSOR_URL = "http://10.10.40.47/api/data"
```

Change that constant to point at your own device. The endpoint is expected to return (an SHT40 + BMP280 setup):

```json
{
  "temperature_c": 22.5,
  "temperature_f": 72.5,
  "humidity": 48,
  "pressure_hpa": 1013,
  "altitude_m": 120,
  "bmp_temperature_c": 22.7,
  "sht40_ok": true,
  "bmp280_ok": true,
  "uptime_seconds": 3600
}
```

The widget also shows the Pi's own CPU temperature, read from `/sys/class/thermal`.

---

## Morning-update routine (optional)

`scripts/morning_update.sh` is a cron job (6:00 AM daily) that uses the Claude CLI to make one small, safe, **frontend-only** tweak to the dashboard each morning, validate it, roll back on failure, and show a popup note + question on the kiosk. The kiosk polls `static/morning_update.json` every 5 minutes; answers are logged to `data/morning_answers.jsonl`. This is a personal automation and is entirely optional — the dashboard runs fine without it.

---

## Data files

Runtime state lives in `data/` and is gitignored — only `data/settings.example.json` is committed. `settings.json`, `layout.json`, `tasks.json`, `streak.json`, `devices.json`, `epic_claimed.json`, `steam_claimed.json`, `feedback.json`, and the morning-routine files are created at runtime and never uploaded.
