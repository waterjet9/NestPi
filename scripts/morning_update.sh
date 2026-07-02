#!/usr/bin/env bash
# ════════════════════════════════════════════════════════════════════════
#  NestPi morning-update routine  —  runs daily at 6:00 AM via cron.
#
#  Each morning it makes ONE small, safe, FRONTEND-ONLY tweak to the
#  dashboard (static/app.js and/or static/style.css), validates it, rolls
#  back on failure, and writes a popup note + a question for the user.
#
#  Delivery: the kiosk's popup poller fetches static/morning_update.json
#  (cache-busted) every 5 min, and the dashboard live-reloads changed
#  frontend files (now reliable thanks to ?v= cache-busting in index.html),
#  so no process restart is needed. The backend (app.py) and Jinja-cached
#  index.html are force-restored every run — this routine is frontend-only.
#
#  The AGENT only writes a tiny note (summary + question). THIS WRAPPER owns
#  the final morning_update.json and the history log, so the id/date/timestamp
#  are always correct regardless of what the agent does.
# ════════════════════════════════════════════════════════════════════════
set -uo pipefail

REPO="/home/admin/artwork/nestpi"
export HOME="/home/admin"
export PATH="/home/admin/.local/bin:/usr/local/bin:/usr/bin:/bin"

LOG="$REPO/data/morning_cron.log"
UPDATE_JSON="$REPO/static/morning_update.json"
HISTORY="$REPO/data/morning_log.jsonl"
NOTE="$REPO/data/_morning_note.json"   # agent writes here; wrapper consumes it
TODAY="$(date +%Y-%m-%d)"
NICEDATE="$(date '+%A, %B %-d')"
NOW_ISO="$(date -Iseconds)"

cd "$REPO" || { echo "[morning] cannot cd to $REPO" >> "$LOG"; exit 1; }
echo "" >> "$LOG"
echo "===== morning run $(date '+%Y-%m-%d %H:%M:%S') =====" >> "$LOG"

# ── Back up files for deterministic rollback (no git, so we never clobber
#    unrelated uncommitted work). ──
BK="$(mktemp -d)"
cp static/app.js        "$BK/app.js"
cp static/style.css     "$BK/style.css"
cp app.py               "$BK/app.py"
cp templates/index.html "$BK/index.html"
rm -f "$NOTE"

# compose_update <summary> <question> [choices_json]  → writes morning_update.json + history line
# choices_json (optional) is a JSON array of strings; when present the popup shows
# them as multiple-choice answer buttons instead of the default Yes / No.
compose_update() {
  python3 - "$TODAY" "$NICEDATE" "$NOW_ISO" "$1" "$2" "${3:-[]}" "$UPDATE_JSON" "$HISTORY" <<'PY'
import json, sys
tid, nice, ts, summary, question, choices_raw, upath, hpath = sys.argv[1:9]
try:
    choices = json.loads(choices_raw)
    if not isinstance(choices, list):
        choices = []
except Exception:
    choices = []
rec = {"id": tid, "date": nice, "summary": summary, "question": question}
if choices:
    rec["choices"] = [str(c) for c in choices]
json.dump(rec, open(upath, "w"), indent=2)
with open(hpath, "a") as f:
    f.write(json.dumps({**rec, "ts": ts}) + "\n")
PY
}

# ── Pull the user's most recent answer to yesterday's question (if any) so the
#    agent can act on what the user actually wants. ──
ANSWERS_FILE="$REPO/data/morning_answers.jsonl"
LAST_ANSWER=""
if [ -f "$ANSWERS_FILE" ]; then
  LAST_ANSWER="$(python3 -c "
import json
try:
    lines=[l for l in open('$ANSWERS_FILE') if l.strip()]
    if lines:
        r=json.loads(lines[-1])
        print('You previously asked: \"%s\" The user answered: \"%s\". Take this into account.' % (r.get('question',''), r.get('answer','')))
except Exception:
    pass
" 2>/dev/null)"
fi
echo "[morning] last answer context: ${LAST_ANSWER:-<none>}" >> "$LOG"

PROMPT="You are the NestPi morning-update routine running unattended at 6 AM on the Raspberry Pi the dashboard lives on. The working directory is the nestpi repo (a Flask + vanilla-JS smart-home dashboard).

${LAST_ANSWER}

Make ONE small, safe, genuine improvement to the dashboard. STRICT RULES:
- You may ONLY edit static/app.js and/or static/style.css. NEVER edit app.py, templates/index.html, or anything under data/ except the one note file named below.
- IMPROVE, don't decorate. Good: fixing a rough edge, misalignment, contrast/readability problem, text overflow, awkward spacing, inconsistent styling between widgets, or a small UX friction. BANNED: decorative flourishes — bouncing/pulsing/floating icons, shimmer, glow, gradients-for-their-own-sake, or any animation that runs continuously (the WebKitGTK kiosk compositor never sleeps while one is running). If you can't find a genuine improvement, change nothing — that is a valid outcome.
- Stay strictly inside the existing \"Flight Deck\" design language (tokens in :root of style.css): flat hairline-bordered cards, tick-mark rules, phosphor amber/cyan on slate, Rajdhani display / IBM Plex Sans body / IBM Plex Mono for numeric readouts, per-widget live LEDs, three themes (dark, light daylight-cockpit, night-ops red). Do not introduce new colors, fonts, radii, or shadows outside those tokens.
- Keep it SMALL, reversible and low-risk. Do NOT add new backend dependencies, network calls, or large rewrites.
- Match the existing code style. Do not break existing behavior. When unsure, make a smaller change.
- After editing, run: node --check static/app.js   — it MUST pass.

Then write the file data/_morning_note.json describing your change for the user's popup. Use these keys:
  {\"summary\": \"<1-3 sentences, first person, describing exactly what you changed and why it's nice>\", \"question\": \"<one friendly question asking what the user would like you to add or improve next>\", \"choices\": [\"<answer 1>\", \"<answer 2>\", ...]}
The \"choices\" key is OPTIONAL: include 2-4 short tappable answers ONLY if the question is naturally multiple-choice; otherwise omit it and the popup will offer Yes / No. Frame the question so its answer tells you what to build next.

Do NOT write any other file. If no safe change is worth making, revert your edits and still write data/_morning_note.json with a summary saying no change was made today plus a good question. Keep the whole job minimal and quick."

# ── Run the agent (headless, no prompts, limited tools) ──
claude -p "$PROMPT" \
  --model claude-fable-5 \
  --permission-mode bypassPermissions \
  --allowedTools "Read,Edit,Write,Bash" \
  >> "$LOG" 2>&1
echo "[morning] claude exit code: $?" >> "$LOG"

# ── Always restore backend/template files: the routine is frontend-only. ──
cp "$BK/app.py"     app.py
cp "$BK/index.html" templates/index.html

# ── Health check / validation ──
FAIL=""
if ! node --check static/app.js >> "$LOG" 2>&1; then
  FAIL="the JavaScript didn't pass a syntax check"
fi

CODE="$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:5000/ 2>/dev/null || echo 000)"
echo "[morning] live app HTTP $CODE" >> "$LOG"

# ── Read the agent's note (summary + question + optional choices), with fallbacks ──
SUMMARY=""; QUESTION=""; CHOICES="[]"
if [ -f "$NOTE" ]; then
  SUMMARY="$(python3 -c "import json,sys;print(json.load(open('$NOTE')).get('summary',''))" 2>/dev/null)"
  QUESTION="$(python3 -c "import json,sys;print(json.load(open('$NOTE')).get('question',''))" 2>/dev/null)"
  CHOICES="$(python3 -c "import json,sys;print(json.dumps(json.load(open('$NOTE')).get('choices',[])))" 2>/dev/null)"
  [ -z "$CHOICES" ] && CHOICES="[]"
fi

if [ -n "$FAIL" ]; then
  echo "[morning] HEALTH CHECK FAILED ($FAIL) — rolling back frontend" >> "$LOG"
  cp "$BK/app.js"    static/app.js
  cp "$BK/style.css" static/style.css
  compose_update \
    "This morning's tweak didn't pass its health check ($FAIL), so I rolled it back. Your dashboard is untouched and safe." \
    "Want me to try a different kind of improvement tomorrow? Tell me what you'd like me to focus on."
else
  [ -z "$SUMMARY" ]  && SUMMARY="I looked things over this morning but didn't find a safe tweak worth making, so I left the dashboard as-is."
  [ -z "$QUESTION" ] && QUESTION="What part of the dashboard would you most like me to improve next?"
  compose_update "$SUMMARY" "$QUESTION" "$CHOICES"
  echo "[morning] success" >> "$LOG"
fi

rm -f "$NOTE"
rm -rf "$BK"
echo "[morning] done $(date '+%H:%M:%S')" >> "$LOG"
