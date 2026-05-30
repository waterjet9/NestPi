# NestPi

A smart home dashboard for Raspberry Pi with a touchscreen. Built with Flask + vanilla JS — no heavy frameworks.

Widgets include: clock & weather, to-do list (with daily recurring tasks), streak counter, Epic Games free games, news feed, device controls (TP-Link Kasa), music player (Navidrome), AI chat (Ollama), sensor readout, and more. Everything is draggable and resizable.

---

## Requirements

- Raspberry Pi (tested on Pi 5)
- Python 3.10+
- Touchscreen display
- Internet connection (for weather, news, Epic games)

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
- `navidromeUrl` / `navidromeUser` / `navidromePass` — only needed if you use the music widget
- `ollamaUrl` — only needed if you use the AI chat widget

### 4. Run the dashboard

```bash
source venv/bin/activate
python app.py
```

Open `http://localhost:5000` in a browser.

---

## Run as a system service (auto-start on boot)

Copy and edit the service file:

```bash
sudo cp nestpi.service /etc/systemd/system/nestpi.service
sudo nano /etc/systemd/system/nestpi.service
```

Replace `YOUR_USERNAME` and `/path/to/nestpi` with your actual username and the full path where you cloned the repo (e.g. `/home/pi/NestPi`).

Then enable and start it:

```bash
sudo systemctl daemon-reload
sudo systemctl enable nestpi
sudo systemctl start nestpi
```

---

## Kiosk mode (fullscreen on boot)

To launch the dashboard fullscreen on the Pi's touchscreen automatically, add this to your autostart file:

```
@chromium-browser --kiosk --noerrdialogs --disable-infobars --incognito http://localhost:5000
```

- **labwc**: `~/.config/labwc/autostart`
- **LXDE**: `~/.config/lxsession/LXDE-pi/autostart`

---

## Device control

NestPi supports TP-Link Kasa smart bulbs and switches using their local LAN protocol (no cloud required). Add your devices in the Devices widget and enter the device's local IP.

---

## Sensor widget

If you have a microcontroller (ESP32, Arduino, etc.) serving sensor data as JSON over HTTP, point NestPi at it in Settings. Expected format:

```json
{ "temperature": 22.5, "humidity": 48, "pressure": 1013 }
```
