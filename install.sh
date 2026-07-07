#!/usr/bin/env bash
#
# NestPi installer — sets up everything this app needs in one place:
#   - a local Python venv with the dependencies
#   - a settings.json (copied from the committed example) if missing
#   - the systemd service (generated from nestpi.service with your real paths)
#
# It is path-independent and idempotent: run it again any time to refresh the
# venv / reinstall the service / restart the dashboard.
#
# NOTE: the morning auto-tweak routine is a personal developer tool and is
# intentionally NOT managed here.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
USER_NAME="$(whoami)"
USER_UID="$(id -u)"

echo "[install] NestPi dir: $DIR"
echo "[install] user: $USER_NAME (uid $USER_UID)"

# 1. Python venv + dependencies
if [ ! -x "$DIR/venv/bin/python" ]; then
  echo "[install] creating virtualenv..."
  python3 -m venv "$DIR/venv"
fi
echo "[install] installing dependencies..."
"$DIR/venv/bin/pip" install -q --upgrade pip
"$DIR/venv/bin/pip" install -q -r "$DIR/requirements.txt"

# 1b. Voice assistant models (Bob) — downloaded once, ~100 MB total
mkdir -p "$DIR/models"
if [ ! -d "$DIR/models/vosk-small-en" ]; then
  echo "[install] downloading Vosk speech model..."
  curl -sL -o "$DIR/models/vosk-small.zip" \
    https://alphacephei.com/vosk/models/vosk-model-small-en-us-0.15.zip
  unzip -q -o "$DIR/models/vosk-small.zip" -d "$DIR/models"
  mv "$DIR/models/vosk-model-small-en-us-0.15" "$DIR/models/vosk-small-en"
  rm -f "$DIR/models/vosk-small.zip"
fi
if [ ! -f "$DIR/models/en_US-ryan-medium.onnx" ]; then
  echo "[install] downloading Piper voice..."
  "$DIR/venv/bin/python" -m piper.download_voices --data-dir "$DIR/models" en_US-ryan-medium
fi

# 2. Settings (runtime copy of the committed example)
if [ ! -f "$DIR/data/settings.json" ]; then
  echo "[install] seeding data/settings.json from example..."
  cp "$DIR/data/settings.example.json" "$DIR/data/settings.json"
fi

# 3. systemd service, generated from the committed template with real values
echo "[install] installing systemd service (needs sudo)..."
sed -e "s|YOUR_USERNAME|$USER_NAME|g" \
    -e "s|/path/to/nestpi|$DIR|g" \
    -e "s|/run/user/1000|/run/user/$USER_UID|g" \
    "$DIR/nestpi.service" | sudo tee /etc/systemd/system/nestpi.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now nestpi.service

# 4. Where others can reach the submit page
IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo "[install] done. NestPi is enabled and running."
if [ -n "${IP:-}" ]; then
  echo "[install] Add to-do items from any device on your Wi-Fi:"
  echo "          http://$IP:5000/add"
fi
echo "[install] manage with: sudo systemctl {status,restart,stop} nestpi"
