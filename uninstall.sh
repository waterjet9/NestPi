#!/usr/bin/env bash
#
# NestPi uninstaller — removes the only thing this app installs outside its own
# folder: the systemd service.
#
#   ./uninstall.sh            remove the service, KEEP your data and venv
#   ./uninstall.sh --purge    also delete venv/ and all runtime data
#                             (keeps the committed data/settings.example.json)
#
# The personal morning cron is intentionally left untouched — remove it yourself
# with `crontab -e` if you ever want to.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "[uninstall] removing systemd service (needs sudo)..."
sudo systemctl disable --now nestpi.service 2>/dev/null || true
sudo rm -f /etc/systemd/system/nestpi.service
sudo systemctl daemon-reload

if [ "${1:-}" = "--purge" ]; then
  echo "[uninstall] purging venv/ and runtime data..."
  rm -rf "$DIR/venv"
  find "$DIR/data" -mindepth 1 ! -name 'settings.example.json' -delete
  echo "[uninstall] purged venv + runtime data (kept settings.example.json)."
else
  echo "[uninstall] service removed. venv/ and data/ kept."
  echo "[uninstall] run with --purge to remove them too."
fi
echo "[uninstall] note: the personal morning cron is left untouched."
