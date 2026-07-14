/* ═══════════════════════════════════════════════════
   NestPi Dashboard — Frontend JavaScript
   Fetches real data from Flask API, manages layout,
   drag-and-drop, and all widget interactivity.
   ═══════════════════════════════════════════════════ */

// ── Widget Registry ──
const WIDGET_REGISTRY = {
  clock:        { name: 'Clock',         icon: '\u{1F550}', desc: 'Time & date',           size: 'normal' },
  weather:      { name: 'Weather',       icon: '\u26C5',    desc: 'Live forecast',         size: 'normal' },
  clockweather: { name: 'Clock + Weather', icon: '\u{1F324}', desc: 'Time, date & forecast', size: 'wide'   },
  music:    { name: 'Music',    icon: '\u{1F3B5}', desc: 'Audio player',          size: 'wide'   },
  sensors:  { name: 'Sensors',  icon: '\u{1F321}', desc: 'Temp, humidity & more', size: 'wide'   },
  devices:  { name: 'Devices',  icon: '\u{1F4A1}', desc: 'Smart home controls',   size: 'normal' },
  news:     { name: 'News',     icon: '\u{1F4F0}', desc: 'Live headlines',        size: 'tall'   },
  calendar: { name: 'Calendar', icon: '\u{1F4C5}', desc: 'Today\'s events',      size: 'normal' },
  tasks:    { name: 'Tasks',    icon: '\u2705',     desc: 'To-do list',            size: 'large'  },
  voice:    { name: 'Bob',      icon: '\u{1F3A4}', desc: 'Voice assistant',        size: 'normal' },
  streak:   { name: 'Streak',   icon: '\u{1F525}', desc: 'Daily counter',           size: 'normal' },
  games:    { name: 'Free Games', icon: '\u{1F3AE}', desc: 'Free on Epic & Steam',  size: 'wide'   },
  quote:    { name: 'Quote',     icon: '\u{1F4AC}', desc: 'Daily inspiration',      size: 'wide'   },
  alarm:    { name: 'Alarm',     icon: '⏰',    desc: 'Wake-up alarm',          size: 'normal' },
};

// ── Shared date + DOM helpers (used by the clock / weather / sensor widgets) ──
const DAY_NAMES = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };

// ── State ──
let layout = [];
let editMode = false;
let dragSource = null;
let settings = {};
const startTime = Date.now();
let updateIntervals = [];

// ═══════════════════════════════════════════
//  API Helpers
// ═══════════════════════════════════════════

// Which widgets' header LEDs reflect which API endpoint (first path segment).
// A successful fetch turns the LED green, a failure coral — a glanceable
// "is this instrument live?" indicator on every data-driven widget.
const LED_ENDPOINTS = {
  weather: ['weather', 'clockweather'],
  sensors: ['sensors'],
  news:    ['news'],
  games:   ['games'],
  quote:   ['quote'],
  tasks:   ['tasks'],
  devices: ['devices'],
  music:   ['music'],
  alarm:   ['alarm'],
  voice:   ['voice'],
};

function setWidgetLive(path, ok) {
  const key = path.split('?')[0].split('/')[0];
  const ids = LED_ENDPOINTS[key];
  if (!ids) return;
  ids.forEach(id => {
    const el = document.querySelector(`.widget[data-widget-id="${id}"]`);
    if (el) el.dataset.live = ok ? 'ok' : 'err';
  });
}

async function api(path, options = {}) {
  let resp;
  try {
    resp = await fetch('/api/' + path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
  } catch (e) {
    setWidgetLive(path, false);
    throw e;
  }
  if (!resp.ok) {
    setWidgetLive(path, false);
    const text = await resp.text().catch(() => resp.statusText);
    throw new Error(`API ${path} → HTTP ${resp.status}: ${text}`);
  }
  setWidgetLive(path, true);
  return resp.json();
}

// Single-flight retry scheduler: if a fetch returns unhealthy data (e.g. the Pi
// booted before the network was up), re-run it on a short cadence until fresh
// data arrives. Only one retry per key is ever queued.
const _retryTimers = {};
function scheduleRetry(key, fn, ms = 30000) {
  if (_retryTimers[key]) return;
  _retryTimers[key] = setTimeout(() => {
    delete _retryTimers[key];
    try { fn(); } catch (e) { console.error('[retry]', key, e); }
  }, ms);
}

// ═══════════════════════════════════════════
//  Layout Load/Save (from Flask/JSON file)
// ═══════════════════════════════════════════

function sizeToColsRows(size) {
  if (size === 'wide')  return { cols: 2, rows: 1 };
  if (size === 'tall')  return { cols: 1, rows: 2 };
  if (size === 'large') return { cols: 2, rows: 2 };
  return { cols: 1, rows: 1 };
}

// The old separate 'epic' and 'steam' widgets were merged into one 'games'
// widget. Migrate any saved layout that still references them: rewrite to
// 'games' and dedupe (a layout with both collapses to a single slot).
const WIDGET_ALIASES = { epic: 'games', steam: 'games' };

function normalizeLayout(raw) {
  const seen = new Set();
  const out = [];
  raw.forEach(item => {
    let norm;
    if (typeof item === 'string') {
      const id = WIDGET_ALIASES[item] || item;
      const reg = WIDGET_REGISTRY[id];
      const d = sizeToColsRows(reg?.size || 'normal');
      norm = { id, cols: d.cols, rows: d.rows };
    } else {
      const id = WIDGET_ALIASES[item.id] || item.id;
      norm = { id, cols: item.cols || 1, rows: item.rows || 1 };
      if (item.replaceWith) norm.replaceWith = item.replaceWith;
    }
    if (!WIDGET_REGISTRY[norm.id] || seen.has(norm.id)) return;
    seen.add(norm.id);
    out.push(norm);
  });
  return out;
}

async function loadLayout() {
  // Use server-embedded data if available (avoids fetch issues in PyWebView)
  if (window.__NESTPI_INIT__?.layout) {
    const raw = window.__NESTPI_INIT__.layout;
    delete window.__NESTPI_INIT__.layout;
    layout = normalizeLayout(Array.isArray(raw) && raw.length ? raw : Object.keys(WIDGET_REGISTRY));
    return;
  }
  try {
    const raw = await api('layout');
    layout = normalizeLayout(Array.isArray(raw) && raw.length ? raw : Object.keys(WIDGET_REGISTRY));
  } catch {
    layout = normalizeLayout(Object.keys(WIDGET_REGISTRY));
  }
}

async function saveLayout() {
  await api('layout', {
    method: 'POST',
    body: JSON.stringify(layout),
  });
}

// ═══════════════════════════════════════════
//  Settings
// ═══════════════════════════════════════════

async function loadSettings() {
  // Use server-embedded data if available (avoids fetch issues in PyWebView)
  if (window.__NESTPI_INIT__?.settings) {
    settings = window.__NESTPI_INIT__.settings;
    delete window.__NESTPI_INIT__.settings;
    applySettings(settings);
    return;
  }
  try {
    settings = await api('settings');
    applySettings(settings);
  } catch {
    settings = {};
  }
}

async function saveSettings(partial) {
  try {
    settings = await api('settings', {
      method: 'POST',
      body: JSON.stringify(partial),
    });
    applySettings(settings);
  } catch (e) {
    console.error('[Settings] Save failed:', e);
  }
}

function applySettings(s) {
  const root = document.documentElement;

  // Colors — only override theme if user explicitly set them, otherwise let theme CSS win
  if (s.accentColor) {
    root.style.setProperty('--accent', s.accentColor);
  } else {
    root.style.removeProperty('--accent');
  }
  if (s.textColor) {
    root.style.setProperty('--text-primary', s.textColor);
  } else {
    root.style.removeProperty('--text-primary');
  }
  if (s.cardBackground) {
    const opacity = s.cardOpacity ?? 0.92;
    const hex = s.cardBackground.replace('#', '');
    const r = parseInt(hex.substring(0,2), 16);
    const g = parseInt(hex.substring(2,4), 16);
    const b = parseInt(hex.substring(4,6), 16);
    root.style.setProperty('--bg-card', `rgba(${r},${g},${b},${opacity})`);
    root.style.setProperty('--bg-card-hover', `rgba(${Math.min(r+10,255)},${Math.min(g+10,255)},${Math.min(b+10,255)},0.97)`);
  } else {
    root.style.removeProperty('--bg-card');
    root.style.removeProperty('--bg-card-hover');
  }

  // Non-color settings — always apply
  if (s.borderRadius != null) root.style.setProperty('--radius-lg', s.borderRadius + 'px');
  if (s.fontSize != null)     root.style.setProperty('--base-scale', (s.fontSize / 14).toFixed(3));

  if (s.backgroundImage) {
    document.body.style.backgroundImage = `url('${s.backgroundImage}')`;
    document.body.style.backgroundSize = 'cover';
    document.body.style.backgroundPosition = 'center';
  } else {
    document.body.style.backgroundImage = '';
  }
}

function getCssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function rgbaToHex(val) {
  if (!val || val.startsWith('#')) return val || '#000000';
  const m = val.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!m) return '#000000';
  return '#' + [m[1], m[2], m[3]].map(n => parseInt(n).toString(16).padStart(2,'0')).join('');
}

function renderSettingsPanel() {
  const body = document.getElementById('settingsBody');
  if (!body) return;

  const tempUnit = settings.tempUnit || 'F';
  // Read current theme colors as picker defaults if user hasn't customized them
  const curAccent = settings.accentColor || getCssVar('--accent') || '#d9a030';
  const curText   = settings.textColor   || getCssVar('--text-primary') || '#c8c4be';
  const curCard   = settings.cardBackground || rgbaToHex(getCssVar('--bg-card')) || '#0f1016';

  body.innerHTML = `
    <!-- Temperature & Location -->
    <div class="settings-section">
      <div class="settings-section-title">Weather & Units</div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Temperature Unit</div>
        </div>
        <div class="unit-toggle settings-control">
          <button id="unitF" class="${tempUnit === 'F' ? 'active' : ''}">°F</button>
          <button id="unitC" class="${tempUnit === 'C' ? 'active' : ''}">°C</button>
        </div>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Location</div>
          <div class="settings-desc">Latitude &amp; Longitude for weather</div>
        </div>
        <div class="settings-coord-row settings-control">
          <input type="number" step="0.0001" class="settings-input" id="settingsLat"
            placeholder="Lat" value="${settings.weatherLat ?? ''}">
          <input type="number" step="0.0001" class="settings-input" id="settingsLon"
            placeholder="Lon" value="${settings.weatherLon ?? ''}">
        </div>
      </div>
    </div>

    <!-- Appearance -->
    <div class="settings-section">
      <div class="settings-section-title">Appearance</div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Custom Colors</div>
          <div class="settings-desc">${settings.accentColor || settings.textColor || settings.cardBackground ? 'Overriding theme colors' : 'Using theme colors'}</div>
        </div>
        <button class="settings-reset-btn settings-control" id="settingsResetColors">Reset to theme</button>
      </div>

      <div class="settings-row">
        <div class="settings-label">Accent Color</div>
        <input type="color" class="settings-color settings-control" id="settingsAccent"
          value="${curAccent}">
      </div>

      <div class="settings-row">
        <div class="settings-label">Card Color</div>
        <input type="color" class="settings-color settings-control" id="settingsCard"
          value="${curCard}">
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Card Opacity</div>
        </div>
        <input type="range" min="0.3" max="1" step="0.01"
          class="settings-range settings-control" id="settingsOpacity"
          value="${settings.cardOpacity ?? 0.92}">
      </div>

      <div class="settings-row">
        <div class="settings-label">Text Color</div>
        <input type="color" class="settings-color settings-control" id="settingsText"
          value="${curText}">
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Font Size</div>
        </div>
        <input type="range" min="10" max="22" step="1"
          class="settings-range settings-control" id="settingsFont"
          value="${settings.fontSize ?? 14}">
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Border Radius</div>
        </div>
        <input type="range" min="0" max="32" step="1"
          class="settings-range settings-control" id="settingsRadius"
          value="${settings.borderRadius ?? 18}">
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Background Image</div>
          <div class="settings-desc">Upload or paste a URL</div>
        </div>
        <div class="settings-control" style="display:flex;gap:8px;align-items:center;">
          <input type="text" class="settings-input" id="settingsBgUrl"
            placeholder="https://..." value="${settings.backgroundImage || ''}"
            style="width:140px;">
          <label class="settings-upload-btn">
            Upload
            <input type="file" id="settingsBgFile" accept="image/*" style="display:none;">
          </label>
        </div>
      </div>
    </div>

    <!-- Widgets -->
    <div class="settings-section">
      <div class="settings-section-title">Widgets</div>

      <div class="settings-row">
        <div>
          <div class="settings-label">News Headlines</div>
          <div class="settings-desc" id="newsCountLabel">${settings.newsCount ?? 3} articles</div>
        </div>
        <input type="range" min="1" max="8" step="1"
          class="settings-range settings-control" id="settingsNewsCount"
          value="${settings.newsCount ?? 3}">
      </div>
    </div>

    <!-- Devices -->
    <div class="settings-section">
      <div class="settings-section-title">Devices</div>
      <div id="settingsDeviceList" class="settings-device-list">Loading...</div>
      <div class="settings-add-device">
        <input type="text" class="settings-input" id="newDeviceName" placeholder="Device name" style="flex:1;">
        <input type="text" class="settings-input" id="newDeviceIcon" placeholder="💡" maxlength="2" style="width:44px;text-align:center;">
        <button class="settings-upload-btn" id="addDeviceBtn">+ Add</button>
      </div>
    </div>

    <!-- Voice assistant -->
    <div class="settings-section">
      <div class="settings-section-title">Voice Assistant — Bob</div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Enabled</div>
          <div class="settings-desc">Always-on wake word listening</div>
        </div>
        <div class="unit-toggle settings-control">
          <button id="voiceOn" class="${settings.voiceEnabled !== false ? 'active' : ''}">On</button>
          <button id="voiceOff" class="${settings.voiceEnabled === false ? 'active' : ''}">Off</button>
        </div>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Wake Word</div>
          <div class="settings-desc">Short, two syllables works best</div>
        </div>
        <input type="text" class="settings-input settings-control" id="settingsWakeWord"
          placeholder="bob" value="${escapeHtml(settings.voiceWakeWord || 'bob')}">
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Microphone</div>
          <div class="settings-desc">USB mics appear here when plugged in</div>
        </div>
        <select class="settings-input settings-control" id="settingsVoiceMic">
          <option value="">Auto (first mic found)</option>
        </select>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Ollama Server</div>
          <div class="settings-desc">Local Pi, or a faster machine on your LAN</div>
        </div>
        <input type="text" class="settings-input settings-control" id="settingsOllama"
          placeholder="http://localhost:11434" value="${settings.ollamaUrl || ''}">
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Model</div>
          <div class="settings-desc">Models on the Ollama server</div>
        </div>
        <select class="settings-input settings-control" id="settingsVoiceModel">
          <option value="${escapeHtml(settings.voiceModel || 'llama3.2:1b')}" selected>${escapeHtml(settings.voiceModel || 'llama3.2:1b')}</option>
        </select>
      </div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Test Voice</div>
          <div class="settings-desc">Speaks a sample line on the speakers</div>
        </div>
        <button class="settings-upload-btn settings-control" id="voiceTestBtn">Speak</button>
      </div>
    </div>

    <!-- Integrations -->
    <div class="settings-section">
      <div class="settings-section-title">Integrations</div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Navidrome URL</div>
          <div class="settings-desc">e.g. http://10.10.40.50:4533</div>
        </div>
        <input type="text" class="settings-input settings-control" id="settingsNavidrome"
          placeholder="http://..." value="${settings.navidromeUrl || ''}">
      </div>

      <div class="settings-row">
        <div class="settings-label">Navidrome User</div>
        <input type="text" class="settings-input settings-control" id="settingsNavUser"
          placeholder="username" value="${settings.navidromeUser || ''}">
      </div>

      <div class="settings-row">
        <div class="settings-label">Navidrome Password</div>
        <input type="password" class="settings-input settings-control" id="settingsNavPass"
          placeholder="password" value="${settings.navidromePass || ''}">
      </div>

    </div>

    <div style="display:flex;gap:8px;margin-top:4px;">
      <button class="settings-save-btn" id="settingsSave" style="flex:1;">Save Settings</button>
      <button class="settings-reset-all-btn" id="settingsResetAll">Reset All</button>
    </div>
  `;

  // Live preview — color + range inputs update CSS immediately
  document.getElementById('settingsAccent').addEventListener('input', e => {
    document.documentElement.style.setProperty('--accent', e.target.value);
  });
  document.getElementById('settingsText').addEventListener('input', e => {
    document.documentElement.style.setProperty('--text-primary', e.target.value);
  });
  document.getElementById('settingsCard').addEventListener('input', updateCardPreview);
  document.getElementById('settingsOpacity').addEventListener('input', updateCardPreview);
  document.getElementById('settingsFont').addEventListener('input', e => {
    document.documentElement.style.setProperty('--base-scale', (parseInt(e.target.value) / 14).toFixed(3));
  });
  document.getElementById('settingsRadius').addEventListener('input', e => {
    document.documentElement.style.setProperty('--radius-lg', e.target.value + 'px');
  });

  // News count label
  document.getElementById('settingsNewsCount').addEventListener('input', e => {
    document.getElementById('newsCountLabel').textContent = `${e.target.value} articles`;
  });

  // Reset colors to theme
  document.getElementById('settingsResetColors').addEventListener('click', async () => {
    await saveSettings({ accentColor: '', cardBackground: '', textColor: '' });
    renderSettingsPanel(); // Refresh pickers to show theme values
  });

  // Voice toggle + test button
  document.getElementById('voiceOn').addEventListener('click', () => {
    document.getElementById('voiceOn').classList.add('active');
    document.getElementById('voiceOff').classList.remove('active');
  });
  document.getElementById('voiceOff').addEventListener('click', () => {
    document.getElementById('voiceOff').classList.add('active');
    document.getElementById('voiceOn').classList.remove('active');
  });
  document.getElementById('voiceTestBtn').addEventListener('click', async () => {
    const btn = document.getElementById('voiceTestBtn');
    btn.textContent = 'Speaking…';
    try {
      await api('voice/say', { method: 'POST', body: JSON.stringify({ text: "Hello, I'm Bob. If you can hear me, my voice is working." }) });
    } catch (e) { console.error('[Bob] test failed:', e); }
    setTimeout(() => { btn.textContent = 'Speak'; }, 2000);
  });

  // Populate mic + model dropdowns asynchronously (keep saved value selected
  // even if it isn't in the list right now — e.g. mic temporarily unplugged).
  (async () => {
    try {
      const mics = await api('voice/mics');
      const sel = document.getElementById('settingsVoiceMic');
      if (!sel) return;
      mics.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m.id; opt.textContent = m.label;
        sel.appendChild(opt);
      });
      const saved = settings.voiceMic || '';
      if (saved && !mics.some(m => m.id === saved)) {
        const opt = document.createElement('option');
        opt.value = saved; opt.textContent = saved + ' (unplugged)';
        sel.appendChild(opt);
      }
      sel.value = saved;
    } catch (e) { console.error('[Bob] mic list failed:', e); }
  })();
  (async () => {
    try {
      const models = await api('voice/models');
      const sel = document.getElementById('settingsVoiceModel');
      if (!sel || !Array.isArray(models)) return;
      const saved = settings.voiceModel || 'llama3.2:1b';
      sel.innerHTML = '';
      if (!models.includes(saved)) models.unshift(saved);
      models.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m; opt.textContent = m;
        sel.appendChild(opt);
      });
      sel.value = saved;
    } catch (e) { console.error('[Bob] model list failed:', e); }
  })();

  // Temp unit toggle
  document.getElementById('unitF').addEventListener('click', () => {
    document.getElementById('unitF').classList.add('active');
    document.getElementById('unitC').classList.remove('active');
  });
  document.getElementById('unitC').addEventListener('click', () => {
    document.getElementById('unitC').classList.add('active');
    document.getElementById('unitF').classList.remove('active');
  });

  // Background image file upload
  document.getElementById('settingsBgFile').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const form = new FormData();
    form.append('file', file);
    try {
      const resp = await fetch('/api/settings/background', { method: 'POST', body: form });
      const result = await resp.json();
      if (result.url) {
        document.getElementById('settingsBgUrl').value = result.url;
        document.body.style.backgroundImage = `url('${result.url}')`;
        document.body.style.backgroundSize = 'cover';
      }
    } catch (e) {
      console.error('[Settings] Upload failed:', e);
    }
  });

  // Save
  document.getElementById('settingsSave').addEventListener('click', async () => {
    const unitF = document.getElementById('unitF').classList.contains('active');
    const partial = {
      tempUnit:        unitF ? 'F' : 'C',
      accentColor:     document.getElementById('settingsAccent').value,
      cardBackground:  document.getElementById('settingsCard').value,
      cardOpacity:     parseFloat(document.getElementById('settingsOpacity').value),
      textColor:       document.getElementById('settingsText').value,
      fontSize:        parseInt(document.getElementById('settingsFont').value),
      borderRadius:    parseInt(document.getElementById('settingsRadius').value),
      backgroundImage: document.getElementById('settingsBgUrl').value.trim(),
      weatherLat:      parseFloat(document.getElementById('settingsLat').value),
      weatherLon:      parseFloat(document.getElementById('settingsLon').value),
      newsCount:            parseInt(document.getElementById('settingsNewsCount').value),
      navidromeUrl:    document.getElementById('settingsNavidrome').value.trim(),
      navidromeUser:   document.getElementById('settingsNavUser').value.trim(),
      navidromePass:   document.getElementById('settingsNavPass').value,
      ollamaUrl:       document.getElementById('settingsOllama').value.trim(),
      voiceEnabled:    document.getElementById('voiceOn').classList.contains('active'),
      voiceWakeWord:   (document.getElementById('settingsWakeWord').value.trim() || 'bob').toLowerCase(),
      voiceMic:        document.getElementById('settingsVoiceMic').value,
      voiceModel:      document.getElementById('settingsVoiceModel').value,
    };
    await saveSettings(partial);

    // Refresh weather + sensors if unit or location changed
    fetchWeather();
    const sensorBody = document.getElementById('widget-body-sensors');
    if (sensorBody) fetchSensors();

    // Refresh news count immediately
    const newsBody = document.getElementById('widget-body-news');
    if (newsBody) fetchNews(newsBody);

    // Close panel
    document.getElementById('settingsOverlay').classList.remove('visible');
  });

  // Device management
  async function loadSettingsDevices() {
    const devices = await api('devices');
    const list = document.getElementById('settingsDeviceList');
    if (!list) return;
    if (!devices.length) {
      list.innerHTML = '<div style="color:var(--text-secondary);font-size:12px;padding:4px 0;">No devices yet</div>';
      return;
    }
    list.innerHTML = devices.map(d => `
      <div class="settings-device-card" data-id="${d.id}">
        <div class="settings-device-row">
          <span class="settings-device-icon">${d.icon}</span>
          <input class="settings-input settings-device-name" value="${escapeHtml(d.name)}" data-id="${d.id}" style="flex:1;" placeholder="Name">
          <button class="settings-device-del" data-id="${d.id}" title="Delete">✕</button>
        </div>
        <div class="settings-device-urls">
          <input class="settings-input settings-device-kasaip" value="${escapeHtml(d.kasaIp||'')}" data-id="${d.id}" placeholder="Kasa IP  e.g. 10.10.40.x  (TP-Link Kasa)">
          <div style="display:flex;align-items:center;gap:4px;"><span style="color:var(--text-secondary);font-size:11px;">— or plain HTTP —</span></div>
          <input class="settings-input settings-device-onurl" value="${escapeHtml(d.onUrl||'')}" data-id="${d.id}" placeholder="ON url  e.g. http://device/on">
          <input class="settings-input settings-device-offurl" value="${escapeHtml(d.offUrl||'')}" data-id="${d.id}" placeholder="OFF url  e.g. http://device/off">
        </div>
        <button class="settings-device-save" data-id="${d.id}">Save</button>
      </div>
    `).join('');

    list.querySelectorAll('.settings-device-save').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.dataset.id);
        const card = list.querySelector(`.settings-device-card[data-id="${id}"]`);
        const name   = card.querySelector('.settings-device-name').value;
        const kasaIp = card.querySelector('.settings-device-kasaip').value.trim();
        const onUrl  = card.querySelector('.settings-device-onurl').value.trim();
        const offUrl = card.querySelector('.settings-device-offurl').value.trim();
        await api(`devices/${id}`, { method: 'PATCH', body: JSON.stringify({ name, kasaIp, onUrl, offUrl }) });
        const devBody = document.getElementById('widget-body-devices');
        if (devBody) fetchDevices(devBody);
        btn.textContent = 'Saved ✓';
        setTimeout(() => { btn.textContent = 'Save'; }, 1500);
      });
    });

    list.querySelectorAll('.settings-device-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.dataset.id);
        await fetch(`/api/devices/${id}`, { method: 'DELETE' });
        await loadSettingsDevices();
        const devBody = document.getElementById('widget-body-devices');
        if (devBody) fetchDevices(devBody);
      });
    });
  }
  loadSettingsDevices();

  document.getElementById('addDeviceBtn').addEventListener('click', async () => {
    const name = document.getElementById('newDeviceName').value.trim();
    if (!name) return;
    const icon = document.getElementById('newDeviceIcon').value.trim() || '💡';
    await api('devices', { method: 'POST', body: JSON.stringify({ name, icon }) });
    document.getElementById('newDeviceName').value = '';
    document.getElementById('newDeviceIcon').value = '';
    await loadSettingsDevices();
    const devBody = document.getElementById('widget-body-devices');
    if (devBody) fetchDevices(devBody);
  });

  // Reset All (settings + layout + devices)
  document.getElementById('settingsResetAll').addEventListener('click', async () => {
    if (!confirm('Reset everything to factory defaults?\n\nThis clears all settings, widget layout, and devices.')) return;
    // Reset settings
    await saveSettings({
      tempUnit: 'F', accentColor: '', cardBackground: '', cardOpacity: 0.92,
      textColor: '', backgroundImage: '', fontSize: 14, borderRadius: 18,
      weatherLat: 29.9691, weatherLon: -95.6972, newsCount: 3,
      navidromeUrl: '', navidromeUser: '', navidromePass: '',
      ollamaUrl: 'http://localhost:11434',
      voiceEnabled: true, voiceWakeWord: 'bob', voiceMic: '', voiceModel: 'llama3.2:1b',
    });
    // Reset layout to defaults
    layout = normalizeLayout(Object.keys(WIDGET_REGISTRY));
    await saveLayout();
    // Reset devices to defaults
    await fetch('/api/devices/reset', { method: 'POST' });
    renderDashboard();
    fetchWeather();
    document.getElementById('settingsOverlay').classList.remove('visible');
  });
}

// ── Report-a-problem panel ──
// Multiple-choice "what's broken" + optional note, saved to data/feedback.json
// (local-only). A read-only recent list lets you review reports on-device.
const FEEDBACK_CATEGORIES = [
  'Weather', 'News', 'Music', 'Free Games',
  'Tasks', 'Sensors / Devices', 'Clock / Calendar',
  'Layout / display glitch', "App won't update / reload", 'Something else',
];

function renderFeedbackPanel() {
  const body = document.getElementById('feedbackBody');
  if (!body) return;

  body.innerHTML = `
    <div class="settings-section">
      <div class="settings-section-title">What's broken?</div>
      <div class="feedback-cats" id="feedbackCats">
        ${FEEDBACK_CATEGORIES.map(c =>
          `<button type="button" class="feedback-cat" data-cat="${escapeHtml(c)}">${escapeHtml(c)}</button>`
        ).join('')}
      </div>
    </div>
    <div class="settings-section">
      <div class="settings-section-title">Details (optional)</div>
      <textarea class="feedback-note" id="feedbackNote" rows="3"
        placeholder="What were you doing? What went wrong?"></textarea>
      <button class="settings-reset-btn feedback-submit" id="feedbackSubmit" disabled>Send report</button>
      <div class="feedback-status" id="feedbackStatus"></div>
    </div>
    <div class="settings-section">
      <div class="settings-section-title">Recent reports</div>
      <div class="feedback-recent" id="feedbackRecent">Loading…</div>
    </div>
  `;

  let selected = null;
  const submitBtn = document.getElementById('feedbackSubmit');
  body.querySelectorAll('.feedback-cat').forEach(btn => {
    btn.addEventListener('click', () => {
      body.querySelectorAll('.feedback-cat').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      selected = btn.dataset.cat;
      submitBtn.disabled = false;
    });
  });

  submitBtn.addEventListener('click', async () => {
    if (!selected) return;
    submitBtn.disabled = true;
    const status = document.getElementById('feedbackStatus');
    try {
      await api('feedback', {
        method: 'POST',
        body: JSON.stringify({ category: selected, note: document.getElementById('feedbackNote').value.trim() }),
      });
      status.textContent = '✔ Thanks — report saved.';
      status.className = 'feedback-status ok';
      setTimeout(() => document.getElementById('feedbackOverlay')?.classList.remove('visible'), 1200);
    } catch (e) {
      console.error('[feedback]', e);
      status.textContent = 'Could not save — try again.';
      status.className = 'feedback-status err';
      submitBtn.disabled = false;
    }
  });

  // Populate the recent-reports list (read-only, newest first).
  (async () => {
    const recent = document.getElementById('feedbackRecent');
    try {
      const items = await api('feedback');
      if (!recent) return;
      if (!items.length) { recent.textContent = 'No reports yet.'; return; }
      recent.innerHTML = items.slice(-8).reverse().map(r => {
        const when = r.ts ? new Date(r.ts).toLocaleString() : '';
        return `<div class="feedback-recent-row">
          <span class="feedback-recent-cat">${escapeHtml(r.category || '—')}</span>
          <span class="feedback-recent-when">${escapeHtml(when)}</span>
          ${r.note ? `<div class="feedback-recent-note">${escapeHtml(r.note)}</div>` : ''}
        </div>`;
      }).join('');
    } catch (e) {
      if (recent) recent.textContent = 'Could not load reports.';
    }
  })();
}

function updateCardPreview() {
  const hex = document.getElementById('settingsCard').value.replace('#', '');
  const r = parseInt(hex.substring(0,2), 16);
  const g = parseInt(hex.substring(2,4), 16);
  const b = parseInt(hex.substring(4,6), 16);
  const opacity = document.getElementById('settingsOpacity').value;
  document.documentElement.style.setProperty('--bg-card', `rgba(${r},${g},${b},${opacity})`);
}

// ═══════════════════════════════════════════
//  Render Dashboard
// ═══════════════════════════════════════════

const SIZE_PRESETS = [
  { label: 'S',  cols: 1, rows: 1 },
  { label: 'M',  cols: 2, rows: 1 },
  { label: 'L',  cols: 1, rows: 2 },
  { label: 'XL', cols: 2, rows: 2 },
];

function renderDashboard() {
  const grid = document.getElementById('widgetGrid');

  // Tear down music audio if the music widget was just removed
  if (musicAudio && !layout.some(it => it.id === 'music')) {
    try { musicAudio.pause(); musicAudio.src = ''; } catch (_) {}
    musicAudio = null;
  }

  grid.innerHTML = '';

  layout.forEach((item, index) => {
    const widgetId = item.id;
    const reg = WIDGET_REGISTRY[widgetId];
    if (!reg) return;

    const el = document.createElement('div');
    el.className = 'widget';
    el.dataset.widgetId = widgetId;
    el.dataset.cols = item.cols;
    el.dataset.rows = item.rows;
    el.style.animationDelay = `${index * 0.06}s`;
    el.draggable = editMode;

    // Remove button
    const removeBtn = document.createElement('button');
    removeBtn.className = 'remove-btn';
    removeBtn.innerHTML = '&times;';
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      removeWidget(widgetId);
    });
    el.appendChild(removeBtn);

    // Header
    const header = document.createElement('div');
    header.className = 'widget-header';
    header.innerHTML = `
      <span class="widget-title"><i class="widget-led"></i>${reg.name}</span>
      <div class="widget-icon">${reg.icon}</div>
    `;
    el.appendChild(header);

    // Body
    const body = document.createElement('div');
    body.className = 'widget-body';
    body.id = `widget-body-${widgetId}`;
    el.appendChild(body);

    // Size preset bar (shown in edit mode)
    const sizeBar = document.createElement('div');
    sizeBar.className = 'widget-size-bar';
    SIZE_PRESETS.forEach(sz => {
      const btn = document.createElement('button');
      btn.className = 'size-preset-btn' + (item.cols === sz.cols && item.rows === sz.rows ? ' active' : '');
      btn.textContent = sz.label;
      btn.title = `${sz.cols}×${sz.rows}`;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = layout.findIndex(l => l.id === widgetId);
        if (idx !== -1) {
          layout[idx] = { ...layout[idx], cols: sz.cols, rows: sz.rows };
          saveLayout();
          renderDashboard();
        }
      });
      sizeBar.appendChild(btn);
    });
    el.appendChild(sizeBar);

    // Replace-with picker (edit mode, freebie widgets only): once everything's
    // claimed, hand this slot to the chosen widget. See fetchFreebies().
    if (REPLACEABLE_WIDGETS.includes(widgetId)) {
      const repBar = document.createElement('div');
      repBar.className = 'widget-replace-bar';
      const sel = document.createElement('select');
      sel.className = 'widget-replace-select';
      sel.title = 'When all games are claimed, show this instead';
      // Exclude self and the other freebie widget — a freebie can't host another
      // freebie because each re-renders into its own fixed slot id.
      const opts = ['<option value="">When claimed: stay</option>'].concat(
        Object.keys(WIDGET_REGISTRY)
          .filter(id => !REPLACEABLE_WIDGETS.includes(id))
          .map(id => `<option value="${id}"${item.replaceWith === id ? ' selected' : ''}>When claimed: ${WIDGET_REGISTRY[id].name}</option>`)
      );
      sel.innerHTML = opts.join('');
      sel.addEventListener('click', (e) => e.stopPropagation());
      sel.addEventListener('change', (e) => {
        e.stopPropagation();
        const idx = layout.findIndex(l => l.id === widgetId);
        if (idx === -1) return;
        const next = { ...layout[idx] };
        if (sel.value) next.replaceWith = sel.value;
        else delete next.replaceWith;
        layout[idx] = next;
        saveLayout();
        renderDashboard();
      });
      repBar.appendChild(sel);
      el.appendChild(repBar);
    }

    // Drag events
    el.addEventListener('dragstart', handleDragStart);
    el.addEventListener('dragend', handleDragEnd);
    el.addEventListener('dragover', handleDragOver);
    el.addEventListener('dragenter', handleDragEnter);
    el.addEventListener('dragleave', handleDragLeave);
    el.addEventListener('drop', handleDrop);

    // Touch drag
    el.addEventListener('touchstart', handleTouchStart, { passive: false });
    el.addEventListener('touchmove', handleTouchMove, { passive: false });
    el.addEventListener('touchend', handleTouchEnd);

    grid.appendChild(el);
  });

  // Pin row heights before content renders so widgets paint into
  // correctly-sized cells (sizing only needs the spans set above).
  sizeGridRows();

  // Render each widget's content
  renderAllWidgets();
  startUpdates();
  setupAutoresize();
}

// ═══════════════════════════════════════════
//  Grid row sizing — uniform rows, pinned in px
// ═══════════════════════════════════════════
//
// The CSS fallback is grid-auto-rows: minmax(110px, 1fr), but fr rows are only
// stable while the grid's height is definite AND no widget's intrinsic content
// outgrows its cell. The grid takes its height from flex-basis (its own
// content), so one long news/task list makes the grid taller than the screen,
// the fr rows go content-sized (uneven), and the --widget-scale observer then
// scales fonts up because the row grew — feeding the growth back until text
// clips. So after every render (and on resize) we compute how many rows the
// layout occupies and pin grid-auto-rows to an explicit pixel height that
// exactly fills the visible area. Content can no longer influence row height:
// rows stay uniform, and dense layouts degrade to scrolling at the 110px floor.

const GRID_MIN_ROW_H = 110; // keep in sync with the CSS minmax() floor

// Sparse row-flow auto-placement (what the browser does), just to count how
// many rows the items occupy. cols/rows are the widget spans.
function _countGridRows(items, colCount) {
  const occ = []; // occ[row][col] = true when taken
  let curR = 0, curC = 0;
  for (const it of items) {
    const w = Math.min(Math.max(it.cols, 1), colCount);
    const h = Math.max(it.rows, 1);
    let r = curR, c = curC;
    for (;;) {
      if (c + w > colCount) { r += 1; c = 0; continue; }
      let free = true;
      for (let dr = 0; dr < h && free; dr++) {
        const row = occ[r + dr];
        if (!row) continue;
        for (let dc = 0; dc < w; dc++) {
          if (row[c + dc]) { free = false; break; }
        }
      }
      if (free) break;
      c += 1;
    }
    for (let dr = 0; dr < h; dr++) {
      if (!occ[r + dr]) occ[r + dr] = [];
      for (let dc = 0; dc < w; dc++) occ[r + dr][c + dc] = true;
    }
    curR = r;
    curC = c + w;
  }
  return occ.length;
}

function sizeGridRows() {
  const grid = document.getElementById('widgetGrid');
  const area = grid && grid.parentElement;
  if (!grid || !area) return;
  // ≤500px-tall screens use the media query's minmax(110px, auto) — that
  // branch deliberately lets rows grow to content and scrolls, because
  // nothing useful fits when the viewport is split into thirds. Pinning
  // there would cram tall widgets into ~130px cells.
  if (!grid.children.length || window.matchMedia('(max-height: 500px)').matches) {
    grid.style.gridAutoRows = '';
    return;
  }

  const cs = getComputedStyle(grid);
  const gap = parseFloat(cs.rowGap) || 8;
  // Computed grid-template-columns resolves repeat(auto-fill, …) to the used
  // px track list; count tracks there, with an arithmetic fallback matching
  // the CSS minmax(170px, 1fr) column definition.
  const colCount = (cs.gridTemplateColumns.match(/px/g) || []).length ||
    Math.max(1, Math.floor((grid.clientWidth + gap) / (170 + gap)));

  const items = Array.from(grid.children).map(el => ({
    cols: parseInt(el.dataset.cols, 10) || 1,
    rows: parseInt(el.dataset.rows, 10) || 1,
  }));
  const rows = _countGridRows(items, colCount);

  const acs = getComputedStyle(area);
  const availH = area.clientHeight
    - (parseFloat(acs.paddingTop) || 0) - (parseFloat(acs.paddingBottom) || 0);
  if (rows <= 0 || availH <= 0) return;

  const rowH = Math.max(GRID_MIN_ROW_H, Math.floor((availH - (rows - 1) * gap) / rows));
  const px = rowH + 'px';
  if (grid.style.gridAutoRows !== px) grid.style.gridAutoRows = px;
}

// Re-pin on viewport changes (VNC/RDP connects resize the kiosk display).
window.addEventListener('resize', () => requestAnimationFrame(sizeGridRows));

// ═══════════════════════════════════════════
//  Autoresize — widgets scale their content with their size
// ═══════════════════════════════════════════
//
// A ResizeObserver watches each widget and writes --widget-scale onto it
// based on sqrt(area / baseArea). CSS uses this (together with --base-scale
// from the user's font-size setting) to scale hero text and icons.

const AUTORESIZE_BASE_W = 180;
const AUTORESIZE_BASE_H = 130;
const AUTORESIZE_MIN = 0.85;
const AUTORESIZE_MAX = 2.6;

let _resizeObserver = null;
let _resizeRafId = 0;
const _pendingScales = new Map(); // element → scale string

function _flushResizeScales() {
  _resizeRafId = 0;
  let quoteResized = false;
  _pendingScales.forEach((scale, el) => {
    if (el.dataset.widgetScale !== scale) {
      el.dataset.widgetScale = scale;
      el.style.setProperty('--widget-scale', scale);
      // The quote's base font follows --widget-scale, so a resize can push the
      // fitted text out of bounds — refit it (also covers a quote rendered
      // into the Free Games slot via replace-with).
      if (el.querySelector('.quote-body')) quoteResized = true;
    }
  });
  _pendingScales.clear();
  if (quoteResized) fitQuoteText();
}

function setupAutoresize() {
  if (typeof ResizeObserver === 'undefined') return;
  if (_resizeObserver) _resizeObserver.disconnect();

  _resizeObserver = new ResizeObserver(entries => {
    for (const entry of entries) {
      const { width, height } = entry.contentRect;
      if (width <= 0 || height <= 0) continue;
      const ratio = (width * height) / (AUTORESIZE_BASE_W * AUTORESIZE_BASE_H);
      let scale = Math.sqrt(ratio);
      if (scale < AUTORESIZE_MIN) scale = AUTORESIZE_MIN;
      if (scale > AUTORESIZE_MAX) scale = AUTORESIZE_MAX;
      _pendingScales.set(entry.target, scale.toFixed(3));
    }
    // Defer the style write to the next frame so we don't mutate layout inside
    // the observer callback (that causes "ResizeObserver loop" warnings).
    if (!_resizeRafId) _resizeRafId = requestAnimationFrame(_flushResizeScales);
  });

  document.querySelectorAll('.widget').forEach(el => _resizeObserver.observe(el));
}

// ═══════════════════════════════════════════
//  Widget Renderers
// ═══════════════════════════════════════════

// Render a single widget's content into a body container by its registry id.
// Shared by renderAllWidgets() and the "replace-with" path (Feature 2), which
// needs to render a different widget into a slot (e.g. Free Games → Quote when
// all games are claimed).
function renderWidgetById(id, body) {
  if (!body) return;
  switch (id) {
    case 'clock':        renderClock(body); break;
    case 'weather':      renderWeather(body); break;
    case 'clockweather': renderClockWeather(body); break;
    case 'music':    renderMusic(body); break;
    case 'sensors':  renderSensors(body); break;
    case 'devices':  renderDevices(body); break;
    case 'news':     renderNews(body); break;
    case 'calendar': renderCalendar(body); break;
    case 'tasks':    renderTasks(body); break;
    case 'voice':    renderVoice(body); break;
    case 'streak':   renderStreak(body); break;
    case 'games':    renderGames(body); break;
    case 'quote':    renderQuote(body); break;
    case 'alarm':    renderAlarm(body); break;
  }
}

function renderAllWidgets() {
  layout.forEach(item => {
    renderWidgetById(item.id, document.getElementById(`widget-body-${item.id}`));
  });
}

// ── Replace-with (Feature 2) ──
// The Free Games widget can be configured in edit mode to hand its slot over to
// another widget once every current game is claimed. It keeps polling; when new
// unclaimed games appear it takes the slot back automatically.
const REPLACEABLE_WIDGETS = ['games'];

function getReplaceWith(widgetId) {
  const item = layout.find(it => it.id === widgetId);
  const rw = item && item.replaceWith;
  if (rw && rw !== widgetId && WIDGET_REGISTRY[rw]) return rw;
  return null;
}

// If a replacement is configured for this slot, render it into `body` and
// return true; otherwise return false so the caller renders its own content.
function maybeRenderReplacement(widgetId, body) {
  const rw = getReplaceWith(widgetId);
  if (!rw || !body) return false;
  renderWidgetById(rw, body);
  return true;
}

// ── Clock ──

function renderClock(container) {
  container.innerHTML = `
    <div class="clock-time" id="clockTime">--:--</div>
    <div class="clock-date" id="clockDate">Loading...</div>
    <div class="clock-alarm" id="clockAlarm" style="display:none;"></div>
  `;
  updateClock();
}

function updateClock() {
  const now = new Date();
  const h = now.getHours();
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  const timeEl = document.getElementById('clockTime');
  const dateEl = document.getElementById('clockDate');
  if (timeEl) {
    timeEl.innerHTML = `${h12}:${m}<span class="clock-seconds">${s}</span><span class="clock-period">${period}</span>`;
  }
  if (dateEl) {
    dateEl.textContent = `${DAY_NAMES[now.getDay()]}, ${MONTH_NAMES[now.getMonth()]} ${now.getDate()}`;
  }
  _setAlarmIndicator('clockAlarm');
}

// ── Alarm (wake-up) ──
// Config lives server-side in data/alarm.json (kiosk WebKit has no localStorage).
// The tone is a soft two-note sine chime that fades in from a whisper to a
// capped peak volume over rampSeconds, then silences itself after
// autoOffMinutes — loud enough to wake you, never so loud you're forced out of
// bed just to shut it up.

let alarmCfg = { enabled: false, time: '07:00', volume: 0.3, rampSeconds: 90, autoOffMinutes: 10 };
let _alarmCfgLoaded = false;
let _alarmFiredFor = '';    // "date HH:MM" guard so one alarm fires exactly once
let _alarmSnoozeUntil = 0;  // epoch ms; >0 while snoozing
let _alarmRinging = false;

async function fetchAlarmCfg() {
  try {
    alarmCfg = await api('alarm');
    _alarmCfgLoaded = true;
    updateAlarmWidget();
  } catch (e) { console.error('[Alarm]', e); }
}

function alarmDisplayTime(t) {
  const [h, m] = (t || '07:00').split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

// Small annunciator on the clock / clock+weather widgets — visible only when armed.
function _setAlarmIndicator(id) {
  const el = document.getElementById(id);
  if (!el) return;
  if (_alarmSnoozeUntil > Date.now()) {
    el.style.display = '';
    el.textContent = `ALM ▸ SNZ ${_snoozeRemainingText()}`;
  } else if (alarmCfg.enabled) {
    el.style.display = '';
    el.textContent = `ALM ▸ ${alarmDisplayTime(alarmCfg.time)}`;
  } else {
    el.style.display = 'none';
  }
}

function renderAlarm(container) {
  container.innerHTML = `
    <div class="alarm-body">
      <div class="alarm-readout" id="alarmReadout">
        <div class="alarm-time" id="alarmTime">--:--</div>
        <div class="alarm-state" id="alarmState">OFF</div>
      </div>
      <div class="alarm-actions">
        <button class="alarm-arm-btn" id="alarmArmBtn">ARM</button>
        <button class="alarm-set-btn" id="alarmSetBtn">SET</button>
      </div>
    </div>
  `;
  document.getElementById('alarmReadout').addEventListener('click', openAlarmEditor);
  document.getElementById('alarmSetBtn').addEventListener('click', openAlarmEditor);
  document.getElementById('alarmArmBtn').addEventListener('click', async () => {
    try {
      alarmCfg = await api('alarm', { method: 'POST', body: JSON.stringify({ enabled: !alarmCfg.enabled }) });
      if (!alarmCfg.enabled) { _alarmSnoozeUntil = 0; if (_alarmRinging) alarmStopRing(); }
      updateAlarmWidget();
    } catch (e) { console.error('[Alarm]', e); }
  });
  if (_alarmCfgLoaded) updateAlarmWidget(); else fetchAlarmCfg();
}

function updateAlarmWidget() {
  const t = document.getElementById('alarmTime');
  const s = document.getElementById('alarmState');
  const b = document.getElementById('alarmArmBtn');
  if (t) t.textContent = alarmDisplayTime(alarmCfg.time);
  if (s) {
    const snoozing = _alarmSnoozeUntil > Date.now();
    s.textContent = snoozing ? 'SNOOZED' : (alarmCfg.enabled ? 'ARMED' : 'OFF');
    s.classList.toggle('armed', !!alarmCfg.enabled);
  }
  if (b) {
    b.textContent = alarmCfg.enabled ? 'DISARM' : 'ARM';
    b.classList.toggle('armed', !!alarmCfg.enabled);
  }
}

// ── Alarm editor (compact touch overlay: big steppers, no keyboard) ──

let _alarmEditorBuilt = false;
let _alarmEdit = { h12: 7, m: 0, pm: false, volume: 0.3, autoOffMinutes: 10 };

function buildAlarmEditor() {
  if (_alarmEditorBuilt) return;
  _alarmEditorBuilt = true;
  const overlay = document.createElement('div');
  overlay.className = 'alarm-overlay';
  overlay.id = 'alarmOverlay';
  overlay.innerHTML = `
    <div class="alarm-card">
      <div class="alarm-card-title">SET ALARM</div>
      <div class="alarm-picker">
        <div class="alarm-stepper">
          <button class="alarm-step-btn" data-step="h+">▲</button>
          <div class="alarm-step-val" id="alarmEditH">7</div>
          <button class="alarm-step-btn" data-step="h-">▼</button>
        </div>
        <div class="alarm-picker-colon">:</div>
        <div class="alarm-stepper">
          <button class="alarm-step-btn" data-step="m+">▲</button>
          <div class="alarm-step-val" id="alarmEditM">00</div>
          <button class="alarm-step-btn" data-step="m-">▼</button>
        </div>
        <button class="alarm-ampm-btn" id="alarmEditAP">AM</button>
      </div>
      <div class="alarm-opt-label">Volume · fades in soft, tops out here</div>
      <div class="alarm-opt-row" id="alarmVolRow">
        <button data-vol="0.15">SOFT</button>
        <button data-vol="0.3">MEDIUM</button>
        <button data-vol="0.5">LOUD</button>
      </div>
      <div class="alarm-opt-label">Auto-off · stops by itself, stay in bed</div>
      <div class="alarm-opt-row" id="alarmOffRow">
        <button data-off="5">5 MIN</button>
        <button data-off="10">10 MIN</button>
        <button data-off="15">15 MIN</button>
      </div>
      <div class="alarm-card-actions">
        <button class="alarm-cancel-btn" id="alarmCancelBtn">CANCEL</button>
        <button class="alarm-save-btn" id="alarmSaveBtn">SAVE &amp; ARM</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);

  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAlarmEditor(); });
  document.getElementById('alarmCancelBtn').addEventListener('click', closeAlarmEditor);

  overlay.querySelectorAll('.alarm-step-btn').forEach(btn => btn.addEventListener('click', () => {
    const s = btn.dataset.step;
    if (s === 'h+') _alarmEdit.h12 = _alarmEdit.h12 % 12 + 1;
    if (s === 'h-') _alarmEdit.h12 = (_alarmEdit.h12 + 10) % 12 + 1;
    // Minutes move in 5-min notches — fast to reach any wake time by touch
    if (s === 'm+') _alarmEdit.m = (Math.floor(_alarmEdit.m / 5) * 5 + 5) % 60;
    if (s === 'm-') _alarmEdit.m = (Math.ceil(_alarmEdit.m / 5) * 5 + 55) % 60;
    renderAlarmEditorVals();
  }));
  document.getElementById('alarmEditAP').addEventListener('click', () => {
    _alarmEdit.pm = !_alarmEdit.pm;
    renderAlarmEditorVals();
  });
  document.getElementById('alarmVolRow').querySelectorAll('button').forEach(btn =>
    btn.addEventListener('click', () => { _alarmEdit.volume = parseFloat(btn.dataset.vol); renderAlarmEditorVals(); }));
  document.getElementById('alarmOffRow').querySelectorAll('button').forEach(btn =>
    btn.addEventListener('click', () => { _alarmEdit.autoOffMinutes = parseInt(btn.dataset.off); renderAlarmEditorVals(); }));

  document.getElementById('alarmSaveBtn').addEventListener('click', async () => {
    const h24 = (_alarmEdit.h12 % 12) + (_alarmEdit.pm ? 12 : 0);
    const time = `${String(h24).padStart(2, '0')}:${String(_alarmEdit.m).padStart(2, '0')}`;
    try {
      alarmCfg = await api('alarm', { method: 'POST', body: JSON.stringify({
        time, enabled: true,
        volume: _alarmEdit.volume,
        autoOffMinutes: _alarmEdit.autoOffMinutes,
      })});
      _alarmFiredFor = '';
      _alarmSnoozeUntil = 0;
      updateAlarmWidget();
      closeAlarmEditor();
    } catch (e) { console.error('[Alarm]', e); }
  });
}

function renderAlarmEditorVals() {
  set('alarmEditH', String(_alarmEdit.h12));
  set('alarmEditM', String(_alarmEdit.m).padStart(2, '0'));
  set('alarmEditAP', _alarmEdit.pm ? 'PM' : 'AM');
  document.getElementById('alarmVolRow')?.querySelectorAll('button').forEach(b =>
    b.classList.toggle('active', parseFloat(b.dataset.vol) === _alarmEdit.volume));
  document.getElementById('alarmOffRow')?.querySelectorAll('button').forEach(b =>
    b.classList.toggle('active', parseInt(b.dataset.off) === _alarmEdit.autoOffMinutes));
}

function openAlarmEditor() {
  buildAlarmEditor();
  const [h, m] = (alarmCfg.time || '07:00').split(':').map(Number);
  _alarmEdit = {
    h12: h % 12 || 12,
    m: m,
    pm: h >= 12,
    volume: Number(alarmCfg.volume) || 0.3,
    autoOffMinutes: Number(alarmCfg.autoOffMinutes) || 10,
  };
  renderAlarmEditorVals();
  document.getElementById('alarmOverlay').classList.add('visible');
}

function closeAlarmEditor() {
  document.getElementById('alarmOverlay')?.classList.remove('visible');
}

// ── Alarm sound engine (Web Audio) ──

let _alarmCtx = null, _alarmMaster = null, _alarmChimeTimer = null, _alarmOffTimer = null;
let _alarmPrimed = false;

function _alarmEnsureCtx() {
  if (!_alarmCtx) _alarmCtx = new (window.AudioContext || window.webkitAudioContext)();
  if (_alarmCtx.state === 'suspended') _alarmCtx.resume().catch(() => {});
  return _alarmCtx;
}

// WebKitGTK (the kiosk) allows audio without a user gesture, but desktop
// browsers used for dev don't — prime the context on any touch once an alarm
// is in play so the tone can start unattended later.
document.addEventListener('pointerdown', () => {
  if (_alarmPrimed || !(alarmCfg.enabled || hasWidget('alarm'))) return;
  try { _alarmEnsureCtx(); _alarmPrimed = true; } catch (e) { /* no Web Audio */ }
});

// One gentle two-note chime (C5→E5 sines with slow attack), repeated by a
// timer while ringing. Loudness comes from the master gain ramp, not the notes.
function _alarmChime() {
  const ctx = _alarmCtx;
  if (!ctx || !_alarmMaster) return;
  const t0 = ctx.currentTime;
  [[523.25, 0], [659.25, 0.45]].forEach(([freq, dt]) => {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    env.gain.setValueAtTime(0.0001, t0 + dt);
    env.gain.exponentialRampToValueAtTime(1, t0 + dt + 0.08);
    env.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 1.4);
    osc.connect(env).connect(_alarmMaster);
    osc.start(t0 + dt);
    osc.stop(t0 + dt + 1.5);
  });
}

function alarmStartRing() {
  if (_alarmRinging) return;
  let ctx;
  try { ctx = _alarmEnsureCtx(); } catch (e) { console.error('[Alarm] Web Audio unavailable', e); return; }
  _alarmRinging = true;
  _alarmMaster = ctx.createGain();
  _alarmMaster.connect(ctx.destination);
  const peak = Math.min(1, Math.max(0.05, Number(alarmCfg.volume) || 0.3));
  const ramp = Math.max(5, Number(alarmCfg.rampSeconds) || 90);
  _alarmMaster.gain.setValueAtTime(0.02, ctx.currentTime);
  _alarmMaster.gain.linearRampToValueAtTime(peak, ctx.currentTime + ramp);
  _alarmChime();
  _alarmChimeTimer = setInterval(_alarmChime, 2400);
  const offMin = Math.max(1, Number(alarmCfg.autoOffMinutes) || 10);
  _alarmOffTimer = setTimeout(alarmStopRing, offMin * 60000);
  hideAlarmSnoozeOverlay();
  showAlarmRingOverlay();
  updateAlarmWidget();
}

function alarmStopRing() {
  if (_alarmChimeTimer) { clearInterval(_alarmChimeTimer); _alarmChimeTimer = null; }
  if (_alarmOffTimer) { clearTimeout(_alarmOffTimer); _alarmOffTimer = null; }
  if (_alarmMaster) {
    const g = _alarmMaster;
    _alarmMaster = null;
    try {
      // Quick fade instead of a hard cut, then release the node
      g.gain.cancelScheduledValues(_alarmCtx.currentTime);
      g.gain.setValueAtTime(g.gain.value, _alarmCtx.currentTime);
      g.gain.linearRampToValueAtTime(0.0001, _alarmCtx.currentTime + 0.3);
      setTimeout(() => { try { g.disconnect(); } catch (e) {} }, 400);
    } catch (e) { try { g.disconnect(); } catch (e2) {} }
  }
  _alarmRinging = false;
  hideAlarmRingOverlay();
  updateAlarmWidget();
}

// ── Alarm ring overlay (full-screen, big touch targets) ──

let _alarmRingBuilt = false;

function buildAlarmRingOverlay() {
  if (_alarmRingBuilt) return;
  _alarmRingBuilt = true;
  const ov = document.createElement('div');
  ov.className = 'alarm-ring-overlay';
  ov.id = 'alarmRingOverlay';
  ov.innerHTML = `
    <div class="alarm-ring-inner">
      <div class="alarm-ring-label">WAKE UP</div>
      <div class="alarm-ring-time" id="alarmRingTime">--:--</div>
      <div class="alarm-ring-note">Tap anywhere to stop · quiets by itself in <span id="alarmRingOff">10</span> min</div>
      <div class="alarm-ring-actions">
        <button class="alarm-snooze-btn" id="alarmSnoozeBtn">SNOOZE 5 MIN</button>
        <button class="alarm-stop-btn" id="alarmStopBtn">STOP</button>
      </div>
    </div>
  `;
  document.body.appendChild(ov);
  // Tap ANYWHERE on the wake screen to stop — only the snooze button is
  // special-cased so it can snooze instead (its click bubbles up here too).
  ov.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('#alarmSnoozeBtn')) return;
    _alarmSnoozeUntil = 0;
    alarmStopRing();
  });
  document.getElementById('alarmSnoozeBtn').addEventListener('click', () => {
    _alarmSnoozeUntil = Date.now() + 5 * 60000;
    alarmStopRing();
    showAlarmSnoozeOverlay();
  });
}

function _alarmRingClock() {
  const el = document.getElementById('alarmRingTime');
  if (!el) return;
  const n = new Date();
  el.textContent = `${n.getHours() % 12 || 12}:${String(n.getMinutes()).padStart(2, '0')}`;
}

function showAlarmRingOverlay() {
  buildAlarmRingOverlay();
  _alarmRingClock();
  const off = document.getElementById('alarmRingOff');
  if (off) off.textContent = alarmCfg.autoOffMinutes;
  // If the idle/clock screen is up (it will be, at wake time), get past it
  if (typeof hideIdleScreen === 'function') hideIdleScreen();
  document.getElementById('alarmRingOverlay').classList.add('visible');
}

function hideAlarmRingOverlay() {
  document.getElementById('alarmRingOverlay')?.classList.remove('visible');
}

// ── Snooze countdown screen ──
// Shown after tapping SNOOZE: a dim screen with a live countdown until the
// alarm rings again. Tapping anywhere just hides it (the snooze stays armed —
// a sleepy accidental tap must not kill the wake-up); STOP ALARM cancels.

let _alarmSnoozeBuilt = false;

function buildAlarmSnoozeOverlay() {
  if (_alarmSnoozeBuilt) return;
  _alarmSnoozeBuilt = true;
  const ov = document.createElement('div');
  ov.className = 'alarm-snooze-overlay';
  ov.id = 'alarmSnoozeOverlay';
  ov.innerHTML = `
    <div class="alarm-ring-inner">
      <div class="alarm-snooze-label">SNOOZING</div>
      <div class="alarm-snooze-count" id="alarmSnoozeCount">5:00</div>
      <div class="alarm-ring-note">Rings again at zero · tap anywhere to hide</div>
      <div class="alarm-ring-actions">
        <button class="alarm-stop-btn" id="alarmSnoozeCancelBtn">STOP ALARM</button>
      </div>
    </div>
  `;
  document.body.appendChild(ov);
  ov.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('#alarmSnoozeCancelBtn')) return;
    hideAlarmSnoozeOverlay();
  });
  document.getElementById('alarmSnoozeCancelBtn').addEventListener('click', () => {
    _alarmSnoozeUntil = 0;
    hideAlarmSnoozeOverlay();
    updateAlarmWidget();
  });
}

function showAlarmSnoozeOverlay() {
  buildAlarmSnoozeOverlay();
  _updateSnoozeDisplays();
  document.getElementById('alarmSnoozeOverlay').classList.add('visible');
}

function hideAlarmSnoozeOverlay() {
  document.getElementById('alarmSnoozeOverlay')?.classList.remove('visible');
}

function _snoozeRemainingText() {
  const ms = Math.max(0, _alarmSnoozeUntil - Date.now());
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

// Ticked once a second by checkAlarm() while snoozing — keeps the snooze
// screen, the alarm widget state line, and the clock annunciators counting down.
function _updateSnoozeDisplays() {
  const txt = _snoozeRemainingText();
  const count = document.getElementById('alarmSnoozeCount');
  if (count) count.textContent = txt;
  const state = document.getElementById('alarmState');
  if (state) state.textContent = `SNZ ${txt}`;
}

// Ticks every second from startUpdates(). Always on — an armed alarm must
// still ring even if the widget was later removed from the layout.
function checkAlarm() {
  if (_alarmRinging) { _alarmRingClock(); return; }
  if (_alarmSnoozeUntil) {
    if (Date.now() >= _alarmSnoozeUntil) { _alarmSnoozeUntil = 0; alarmStartRing(); }
    else _updateSnoozeDisplays();
    return;
  }
  if (!alarmCfg.enabled) return;
  const now = new Date();
  const cur = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (cur !== alarmCfg.time) return;
  const key = `${now.toDateString()} ${cur}`;
  if (_alarmFiredFor === key) return;
  _alarmFiredFor = key;
  alarmStartRing();
}

// ── Weather (real data from Flask) ──

function renderWeather(container) {
  const unit = settings.tempUnit === 'C' ? '°C' : '°F';
  const spd  = settings.tempUnit === 'C' ? 'km/h' : 'mph';
  container.innerHTML = `
    <div class="weather-main">
      <div class="weather-icon" id="weatherIcon">...</div>
      <div><div class="weather-temp" id="weatherTemp">--<sup>${unit}</sup></div></div>
    </div>
    <div class="weather-desc" id="weatherDesc">Loading weather...</div>
    <div class="weather-details">
      <div class="weather-detail">\u{1F4A7} <span id="weatherHumidity">--</span>%</div>
      <div class="weather-detail">\u{1F4A8} <span id="weatherWind">--</span> <span id="weatherSpeedUnit">${spd}</span></div>
      <div class="weather-detail">\u{1F305} <span id="weatherSunset">--</span></div>
    </div>
  `;
  fetchWeather();
}

function _weatherLooksUnhealthy(data) {
  return !data || data.temp === '--' || data.description === 'Unavailable';
}

async function fetchWeather() {
  try {
    const data = await api('weather');
    const unit = settings.tempUnit === 'C' ? '°C' : '°F';
    const spd  = settings.tempUnit === 'C' ? 'km/h' : 'mph';
    set('weatherIcon', data.icon);
    set('weatherTemp', `${data.temp}<sup>${unit}</sup>`);
    set('weatherDesc', data.description);
    set('weatherHumidity', data.humidity);
    set('weatherWind', data.wind);
    set('weatherSpeedUnit', spd);
    set('weatherSunset', data.sunset);
    if (_weatherLooksUnhealthy(data)) scheduleRetry('weather', fetchWeather, 30000);
  } catch (e) {
    console.error('[Weather]', e);
    scheduleRetry('weather', fetchWeather, 30000);
  }
}

// ── Clock + Weather (combined) ──

function renderClockWeather(container) {
  const unit = settings.tempUnit === 'C' ? '°C' : '°F';
  const spd  = settings.tempUnit === 'C' ? 'km/h' : 'mph';
  const cols = parseInt(container.closest('.widget')?.dataset.cols || '2');
  const compact = cols === 1;

  if (compact) {
    container.innerHTML = `
      <div class="cw-stack">
        <div class="cw-weather-top">
          <span class="weather-icon cw-sm-icon" id="cwIcon">...</span>
          <span class="weather-temp cw-sm-temp" id="cwTemp">--<sup>${unit}</sup></span>
          <span class="weather-desc cw-sm-desc" id="cwDesc"></span>
        </div>
        <div class="clock-time cw-sm-time" id="cwTime">--:--</div>
        <div class="clock-date cw-sm-date" id="cwDate">Loading...</div>
        <div class="clock-alarm" id="cwAlarm" style="display:none;"></div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="cw-stacked">
        <div class="cw-stacked-weather">
          <div class="cw-top">
            <div class="weather-icon" id="cwIcon">...</div>
            <div class="weather-temp" id="cwTemp">--<sup>${unit}</sup></div>
            <div class="weather-desc" id="cwDesc">Loading...</div>
          </div>
          <div class="weather-details">
            <div class="weather-detail">💧 <span id="cwHumidity">--</span>%</div>
            <div class="weather-detail">💨 <span id="cwWind">--</span> <span id="cwSpeedUnit">${spd}</span></div>
            <div class="weather-detail">🌅 <span id="cwSunset">--</span></div>
          </div>
        </div>
        <div class="cw-stacked-divider"></div>
        <div class="cw-stacked-clock">
          <div class="clock-time" id="cwTime">--:--</div>
          <div class="clock-date" id="cwDate">Loading...</div>
          <div class="clock-alarm" id="cwAlarm" style="display:none;"></div>
        </div>
      </div>
    `;
  }
  updateClockWeather();
  fetchClockWeather();
}

function updateClockWeather() {
  const now = new Date();
  const h = now.getHours();
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  const timeEl = document.getElementById('cwTime');
  const dateEl = document.getElementById('cwDate');
  if (timeEl) timeEl.innerHTML = `${h12}:${m}<span class="clock-seconds">${s}</span><span class="clock-period">${period}</span>`;
  if (dateEl) {
    dateEl.textContent = `${DAY_NAMES[now.getDay()]}, ${MONTH_NAMES[now.getMonth()]} ${now.getDate()}`;
  }
  _setAlarmIndicator('cwAlarm');
}

async function fetchClockWeather() {
  try {
    const data = await api('weather');
    const unit = settings.tempUnit === 'C' ? '°C' : '°F';
    const spd  = settings.tempUnit === 'C' ? 'km/h' : 'mph';
    set('cwIcon', data.icon);
    set('cwTemp', `${data.temp}<sup>${unit}</sup>`);
    set('cwDesc', data.description);
    set('cwHumidity', data.humidity);
    set('cwWind', data.wind);
    set('cwSpeedUnit', spd);
    set('cwSunset', data.sunset);
    if (_weatherLooksUnhealthy(data)) scheduleRetry('clockweather', fetchClockWeather, 30000);
  } catch (e) {
    console.error('[ClockWeather]', e);
    scheduleRetry('clockweather', fetchClockWeather, 30000);
  }
}

// ── Music (Navidrome via Subsonic API) ──

let musicQueue = [];
let musicIndex = 0;
let musicAudio = null;

function formatTime(seconds) {
  if (!seconds || isNaN(seconds)) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function renderMusic(container) {
  container.innerHTML = `
    <div class="music-now-playing">
      <img class="music-art" id="musicArt" src="" alt="" style="display:none;">
      <div class="music-art music-art-placeholder" id="musicArtPlaceholder">\u266A</div>
      <div class="music-info">
        <div class="music-track" id="musicTrack">Loading...</div>
        <div class="music-artist" id="musicArtist"></div>
      </div>
    </div>
    <div class="music-progress" id="musicProgressBar">
      <div class="music-progress-fill" id="musicProgress"></div>
    </div>
    <div class="music-time">
      <span id="musicCurrentTime">0:00</span>
      <span id="musicTotalTime">0:00</span>
    </div>
    <div class="music-controls">
      <button class="music-btn" id="prevBtn">\u23EE</button>
      <button class="music-btn play-btn" id="playBtn">\u25B6</button>
      <button class="music-btn" id="nextBtn">\u23ED</button>
    </div>
  `;

  document.getElementById('playBtn').addEventListener('click', musicTogglePlay);
  document.getElementById('prevBtn').addEventListener('click', musicPrev);
  document.getElementById('nextBtn').addEventListener('click', musicNext);
  document.getElementById('musicProgressBar').addEventListener('click', (e) => {
    if (!musicAudio || !isFinite(musicAudio.duration)) return;
    const rect = e.currentTarget.getBoundingClientRect();
    musicAudio.currentTime = ((e.clientX - rect.left) / rect.width) * musicAudio.duration;
  });

  fetchMusicQueue();
}

function musicTogglePlay() {
  if (!musicAudio) return;
  const playBtn = document.getElementById('playBtn');
  if (musicAudio.paused) {
    musicAudio.play();
    if (playBtn) playBtn.textContent = '\u23F8';
  } else {
    musicAudio.pause();
    if (playBtn) playBtn.textContent = '\u25B6';
  }
}

function musicNext() {
  musicIndex = (musicIndex + 1) % musicQueue.length;
  loadMusicTrack(musicIndex);
  if (musicAudio) { musicAudio.play(); document.getElementById('playBtn').textContent = '\u23F8'; }
}

function musicPrev() {
  if (musicAudio && musicAudio.currentTime > 3) { musicAudio.currentTime = 0; return; }
  musicIndex = (musicIndex - 1 + musicQueue.length) % musicQueue.length;
  loadMusicTrack(musicIndex);
  if (musicAudio) { musicAudio.play(); document.getElementById('playBtn').textContent = '\u23F8'; }
}

function setMusicArt(url) {
  const art = document.getElementById('musicArt');
  const ph  = document.getElementById('musicArtPlaceholder');
  if (!art || !ph) return;
  if (url) {
    art.src = url; art.style.display = ''; ph.style.display = 'none';
  } else {
    art.style.display = 'none'; ph.style.display = '';
  }
}

async function fetchMusicQueue() {
  try {
    const songs = await api('music/songs');
    if (songs.error || !songs.length) {
      const t = document.getElementById('musicTrack');
      if (t) t.textContent = songs.error || 'No songs found';
      return;
    }
    musicQueue = songs;
    musicIndex = 0;
    loadMusicTrack(musicIndex);
  } catch (e) {
    console.error('[Music]', e);
    const t = document.getElementById('musicTrack');
    if (t) t.textContent = 'Navidrome unavailable';
  }
}

function loadMusicTrack(idx) {
  if (!musicQueue.length) return;
  const song = musicQueue[idx];

  // Update UI
  const track  = document.getElementById('musicTrack');
  const artist = document.getElementById('musicArtist');
  const art    = document.getElementById('musicArt');
  const ph     = document.getElementById('musicArtPlaceholder');
  if (track)  track.textContent  = song.title;
  if (artist) artist.textContent = song.artist + (song.album ? ` — ${song.album}` : '');

  setMusicArt(song.coverArt ? `/api/music/cover/${song.coverArt}` : '');

  const total = document.getElementById('musicTotalTime');
  if (total) total.textContent = formatTime(song.duration);

  // Set up audio
  if (musicAudio) {
    musicAudio.pause();
    musicAudio.src = '';
  }
  musicAudio = new Audio(`/api/music/stream/${song.id}`);
  musicAudio.addEventListener('ended', musicNext);
  musicAudio.addEventListener('timeupdate', updateMusicProgress);

  const playBtn = document.getElementById('playBtn');
  if (playBtn) playBtn.textContent = '\u25B6';
  resetMusicProgress();
}


function updateMusicProgress() {
  if (!musicAudio) return;
  const pct = musicAudio.duration ? (musicAudio.currentTime / musicAudio.duration) * 100 : 0;
  const fill = document.getElementById('musicProgress');
  const timeEl = document.getElementById('musicCurrentTime');
  if (fill)   fill.style.width = pct + '%';
  if (timeEl) timeEl.textContent = formatTime(musicAudio.currentTime);
}

function resetMusicProgress() {
  const fill = document.getElementById('musicProgress');
  const timeEl = document.getElementById('musicCurrentTime');
  if (fill)   fill.style.width = '0%';
  if (timeEl) timeEl.textContent = '0:00';
}

// ── Sensors (real data from Flask) ──

function renderSensors(container) {
  const unit = settings.tempUnit === 'C' ? '°C' : '°F';
  container.innerHTML = `
    <div class="sensor-rows">
      <div class="sensor-row">
        <span class="sensor-row-label">Temperature</span>
        <span class="sensor-row-val temp-val" id="sensorTemp">--<span class="sensor-unit">${unit}</span></span>
      </div>
      <div class="sensor-row">
        <span class="sensor-row-label">Humidity</span>
        <span class="sensor-row-valgroup">
          <span class="sensor-humid-trend" id="sensorHumidTrend"></span>
          <span class="sensor-row-val humid-val" id="sensorHumid">--<span class="sensor-unit">%</span></span>
        </span>
      </div>
      <div class="sensor-row">
        <span class="sensor-row-label">Pressure</span>
        <span class="sensor-row-val pressure-val" id="sensorPressure">--<span class="sensor-unit">hPa</span></span>
      </div>
      <div class="sensor-row">
        <span class="sensor-row-label">CPU Temp</span>
        <span class="sensor-row-val air-val" id="sensorCpu">--<span class="sensor-unit">${unit}</span></span>
      </div>
    </div>
    <div class="sensor-status-line" id="sensorStatus"></div>
  `;
  fetchSensors();
}

// Dim the readouts — they're the last values before the data stopped flowing
function markSensorsOffline() {
  set('sensorStatus', '⚠ Sensor offline');
  document.getElementById('sensorStatus')?.classList.add('offline');
  document.querySelector('#widget-body-sensors .sensor-rows')?.classList.add('stale');
}

async function fetchSensors() {
  try {
    const data = await api('sensors');
    const useFahrenheit = settings.tempUnit === 'F';
    const unit = useFahrenheit ? '°F' : '°C';

    if (data.error) {
      markSensorsOffline();
      return;
    }
    document.getElementById('sensorStatus')?.classList.remove('offline');
    document.querySelector('#widget-body-sensors .sensor-rows')?.classList.remove('stale');

    const mainTemp  = useFahrenheit ? data.temperature_f : data.temperature;
    const altTemp   = useFahrenheit ? data.temperature   : data.temperature_f;
    const altUnit   = useFahrenheit ? '°C' : '°F';
    const cpuCelsius = data.cpu_temp;
    const cpuDisplay = (cpuCelsius != null && useFahrenheit)
      ? Math.round(cpuCelsius * 9/5 + 32)
      : cpuCelsius;

    set('sensorTemp', `${mainTemp ?? '--'}<span class="sensor-unit">${unit}</span>`);
    set('sensorTempAlt', altTemp != null ? `${altTemp} ${altUnit}` : '');
    set('sensorHumid', `${data.humidity ?? '--'}<span class="sensor-unit">%</span>`);
    set('sensorHumidTrend', data.humidity != null
      ? (data.humidity < 40 ? '↓ Dry' : data.humidity > 65 ? '↑ Humid' : '→ Comfortable')
      : '');
    set('sensorPressure', `${data.pressure ?? '--'}<span class="sensor-unit">hPa</span>`);
    set('sensorAltitude', data.altitude != null ? `${data.altitude}m altitude` : '');
    set('sensorCpu', `${cpuDisplay ?? '--'}<span class="sensor-unit">${unit}</span>`);

    const sht = data.sht40_ok ? '✓ SHT40' : '✗ SHT40';
    const bmp = data.bmp280_ok ? '✓ BMP280' : '✗ BMP280';
    set('sensorStatus', `${sht} · ${bmp}`);
  } catch (e) {
    console.error('[Sensors]', e);
    // Fetch itself failed — the readings on screen are stale, say so
    markSensorsOffline();
  }
}

// ── Devices (real state from Flask) ──

function hexToHsv(hex) {
  let r = parseInt(hex.slice(1,3),16)/255;
  let g = parseInt(hex.slice(3,5),16)/255;
  let b = parseInt(hex.slice(5,7),16)/255;
  const max = Math.max(r,g,b), min = Math.min(r,g,b), d = max - min;
  let h = 0, s = max === 0 ? 0 : d/max;
  if (d) {
    if (max===r) h = ((g-b)/d + (g<b?6:0))/6;
    else if (max===g) h = ((b-r)/d + 2)/6;
    else h = ((r-g)/d + 4)/6;
  }
  return { h: Math.round(h*360), s: Math.round(s*100), v: Math.round(max*100) };
}

function hsvToHex(h, s, v) {
  s /= 100; v /= 100;
  const c = v*s, x = c*(1-Math.abs((h/60)%2-1)), m = v-c;
  let r,g,b;
  if(h<60)[r,g,b]=[c,x,0]; else if(h<120)[r,g,b]=[x,c,0];
  else if(h<180)[r,g,b]=[0,c,x]; else if(h<240)[r,g,b]=[0,x,c];
  else if(h<300)[r,g,b]=[x,0,c]; else [r,g,b]=[c,0,x];
  return '#'+[r,g,b].map(n=>Math.round((n+m)*255).toString(16).padStart(2,'0')).join('');
}

function renderDevices(container) {
  container.innerHTML = '<div class="device-list" id="deviceList">Loading...</div>';
  fetchDevices(container);
}

async function fetchDevices(container) {
  try {
    const devices = await api('devices');
    const list = container.querySelector('#deviceList') || container;

    if (!devices.length) {
      list.innerHTML = '<div class="news-loading">No devices yet — add one in Settings</div>';
      return;
    }

    list.innerHTML = devices.map(d => {
      const isKasa = d.kasaIp && d.kasaIp.trim();
      const colorHex = isKasa ? hsvToHex(d.hue ?? 30, d.saturation ?? 80, d.brightness ?? 100) : '#ffffff';
      return `
        <div class="device-row${isKasa ? ' kasa' : ''}" data-device-id="${d.id}">
          <div class="device-top-row">
            <div class="device-icon ${d.on ? 'on' : 'off'}">${d.icon}</div>
            <div class="device-name">${escapeHtml(d.name)}</div>
            <div class="toggle ${d.on ? 'on' : ''}" data-device-id="${d.id}"></div>
          </div>
          ${isKasa ? `
          <div class="device-kasa-controls">
            <div class="device-brightness-row">
              <span class="device-ctrl-label">Brightness</span>
              <input type="range" min="1" max="100" value="${d.brightness ?? 100}"
                class="device-brightness" data-device-id="${d.id}">
              <span class="device-bright-val" id="brightVal${d.id}">${d.brightness ?? 100}%</span>
            </div>
            <div class="device-color-row">
              <span class="device-ctrl-label">Color</span>
              <div class="device-color-swatch" id="colorSwatch${d.id}" style="background:${colorHex};"></div>
              <input type="color" class="device-color-picker" value="${colorHex}" data-device-id="${d.id}">
            </div>
          </div>` : ''}
        </div>
      `;
    }).join('');

    // Power toggle
    list.querySelectorAll('.toggle').forEach(toggle => {
      toggle.addEventListener('click', async () => {
        const id = parseInt(toggle.dataset.deviceId);
        const isOn = !toggle.classList.contains('on');
        toggle.classList.toggle('on', isOn);
        const row = toggle.closest('.device-row');
        row.querySelector('.device-icon').className = `device-icon ${isOn ? 'on' : 'off'}`;
        await api(`devices/${id}`, { method: 'PATCH', body: JSON.stringify({ on: isOn }) });
      });
    });

    // Brightness slider
    list.querySelectorAll('.device-brightness').forEach(slider => {
      let timer;
      slider.addEventListener('input', () => {
        const id = parseInt(slider.dataset.deviceId);
        const val = parseInt(slider.value);
        const label = document.getElementById(`brightVal${id}`);
        if (label) label.textContent = val + '%';
        clearTimeout(timer);
        timer = setTimeout(() => {
          api(`devices/${id}`, { method: 'PATCH', body: JSON.stringify({ brightness: val }) });
        }, 200);
      });
    });

    // Color picker
    list.querySelectorAll('.device-color-picker').forEach(picker => {
      let timer;
      picker.addEventListener('input', () => {
        const id = parseInt(picker.dataset.deviceId);
        const swatch = document.getElementById(`colorSwatch${id}`);
        if (swatch) swatch.style.background = picker.value;
        clearTimeout(timer);
        timer = setTimeout(() => {
          const { h, s, v } = hexToHsv(picker.value);
          api(`devices/${id}`, { method: 'PATCH', body: JSON.stringify({ hue: h, saturation: s, brightness: v }) });
        }, 200);
      });
    });

  } catch (e) {
    console.error('[Devices]', e);
    const list = container.querySelector('#deviceList') || container;
    list.innerHTML = '<div class="news-loading">Devices unavailable — retrying…</div>';
    setTimeout(() => { if (container.isConnected) fetchDevices(container); }, 15000);
  }
}

// ── News (real headlines from Flask/RSS) ──

function newsTopicTag(headline) {
  const h = headline.toLowerCase();
  const tags = [
    ['AI',        /\b(ai|artificial intelligence|machine learning|llm|gpt|chatgpt|openai|gemini|claude|deepmind|neural network|diffusion model)\b/],
    ['Security',  /\b(hack|breach|vulnerab|exploit|malware|ransomware|phishing|cyber|spyware|data leak|surveillance|cve)\b/],
    ['Space',     /\b(spacex|nasa|space|rocket|satellite|mars|moon|orbit|asteroid|telescope|astronaut)\b/],
    ['Gaming',    /\b(game|gaming|playstation|xbox|nintendo|steam valve|esport)\b/],
    ['Hardware',  /\b(chip|gpu|cpu|semiconductor|intel|amd|nvidia|qualcomm|processor|hardware)\b/],
    ['EV',        /\b(electric vehicle|tesla|autonomous|self.driving|waymo|\bev\b)\b/],
    ['Crypto',    /\b(crypto|bitcoin|ethereum|blockchain|nft|web3|defi)\b/],
    ['Health',    /\b(health|medical|cancer|vaccine|drug|fda|hospital|clinical)\b/],
    ['Climate',   /\b(climate|solar energy|wind energy|carbon|emission|renewable|fossil fuel)\b/],
    ['Apple',     /\b(apple|iphone|ipad|\bmac\b|ios|macos|vision pro|airpods|siri)\b/],
    ['Google',    /\b(google|android|pixel phone|chrome|youtube|alphabet)\b/],
    ['Meta',      /\b(meta|facebook|instagram|whatsapp|threads|oculus)\b/],
    ['Microsoft', /\b(microsoft|windows|azure|copilot|bing|office 365|github)\b/],
    ['Dev',       /\b(open.?source|linux|developer|programming|python|javascript|rust lang|software engineer)\b/],
    ['Business',  /\b(startup|ipo|acquisition|merger|funding round|layoff|valuation|revenue|profit margin)\b/],
  ];
  for (const [label, re] of tags) {
    if (re.test(h)) return label;
  }
  return null;
}

function newsAge(published) {
  if (!published) return '';
  const d = new Date(published);
  if (isNaN(d)) return '';
  const mins = Math.round((Date.now() - d) / 60000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function renderNews(container) {
  container.innerHTML = '<div class="news-list"><div class="news-loading">Fetching headlines...</div></div>';
  fetchNews(container);
}

async function fetchNews(container) {
  try {
    const articles = await api('news');
    const list = container.querySelector('.news-list');
    if (!articles || articles.length === 0) {
      if (list) list.innerHTML = '<div class="news-loading">No headlines yet — retrying…</div>';
      scheduleRetry('news', () => {
        const body = document.getElementById('widget-body-news');
        if (body) fetchNews(body);
      }, 30000);
      return;
    }
    const count = settings.newsCount || 3;
    list.innerHTML = articles.slice(0, count).map(a => {
      const age = newsAge(a.published);
      const tag = newsTopicTag(a.headline);
      return `
      <div class="news-item">
        <div class="news-badge"></div>
        <div class="news-content">
          <div class="news-headline">${escapeHtml(a.headline)}</div>
          <div class="news-source">${tag ? `<span class="news-tag">${tag}</span>` : ''}${escapeHtml(a.source)}${age ? ` <span class="news-age">· ${age}</span>` : ''}</div>
        </div>
      </div>
    `;
    }).join('');
  } catch (e) {
    console.error('[News]', e);
    scheduleRetry('news', () => {
      const body = document.getElementById('widget-body-news');
      if (body) fetchNews(body);
    }, 30000);
  }
}

// ── Calendar (real current date) ──

let _calRenderedDay = null; // day-of-month last rendered, so midnight rollover triggers a re-render

function renderCalendar(container) {
  const now = new Date();
  _calRenderedDay = now.getDate();
  const dayName = now.toLocaleDateString('en-US', { weekday: 'long' });
  const monthDay = now.toLocaleDateString('en-US', { month: 'long', day: 'numeric' });

  // Show today's date and sample events (will be replaced by real calendar API)
  const events = [
    { title: 'Today is ' + dayName, time: monthDay, color: 'var(--accent)' },
  ];

  container.innerHTML = `<div class="calendar-events">${events.map(e => `
    <div class="cal-event">
      <div class="cal-dot" style="background:${e.color}"></div>
      <div class="cal-event-info">
        <div class="cal-event-title">${e.title}</div>
        <div class="cal-event-time">${e.time}</div>
      </div>
    </div>`).join('')}</div>`;
}

// ── Tasks (full CRUD via Flask API) ──

function renderTasks(container) {
  container.innerHTML = `
    <div class="task-list" id="taskList">Loading...</div>
    <div class="task-add">
      <input type="text" class="task-input" id="taskInput" placeholder="Add a task...">
      <button class="task-daily-toggle" id="taskDailyToggle" title="Make daily recurring" aria-pressed="false">🔁</button>
      <button class="task-add-btn" id="taskAddBtn">+</button>
    </div>
  `;

  document.getElementById('taskAddBtn').addEventListener('click', addTask);
  document.getElementById('taskInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') addTask();
  });
  document.getElementById('taskDailyToggle').addEventListener('click', () => {
    const btn = document.getElementById('taskDailyToggle');
    const active = btn.getAttribute('aria-pressed') === 'true';
    btn.setAttribute('aria-pressed', String(!active));
    btn.classList.toggle('active', !active);
  });

  fetchTasks();
}

async function fetchTasks() {
  try {
    const tasks = await api('tasks');
    const list = document.getElementById('taskList');
    if (!list) return;

    if (tasks.length === 0) {
      list.innerHTML = '<div style="color:var(--text-dim);font-size:13px;text-align:center;padding:12px;">No tasks yet</div>';
      return;
    }

    list.innerHTML = tasks.map(t => `
      <div class="task-item" data-task-id="${t.id}" style="border-left-color:${t.color}">
        <div class="task-check ${t.done ? 'done' : ''}" data-task-id="${t.id}">${t.done ? '\u2713' : ''}</div>
        <div class="task-text ${t.done ? 'done' : ''}">${t.from ? `<span class="task-from">${escapeHtml(t.from)}</span>` : ''}${escapeHtml(t.text)}</div>
        ${t.daily ? '<span class="task-daily-badge" title="Resets daily">🔁</span>' : ''}
        <div class="task-priority" style="background:${t.color}"></div>
        <button class="task-delete" data-task-id="${t.id}">&times;</button>
      </div>
    `).join('');

    // Toggle done — optimistic UI, no full re-render
    list.querySelectorAll('.task-check').forEach(check => {
      check.addEventListener('click', () => {
        const id = parseInt(check.dataset.taskId);
        const isDone = !check.classList.contains('done');
        check.classList.toggle('done', isDone);
        check.textContent = isDone ? '\u2713' : '';
        if (isDone) {
          check.classList.add('check-pop');
          check.addEventListener('animationend', () => check.classList.remove('check-pop'), { once: true });
        }
        const textEl = check.parentElement.querySelector('.task-text');
        if (textEl) textEl.classList.toggle('done', isDone);
        api(`tasks/${id}`, { method: 'PATCH', body: JSON.stringify({ done: isDone }) });
      });
    });

    // Delete — optimistic UI with fade
    list.querySelectorAll('.task-delete').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = parseInt(btn.dataset.taskId);
        const item = btn.closest('.task-item');
        if (item) {
          item.style.transition = 'opacity 0.18s ease, transform 0.18s ease';
          item.style.opacity = '0';
          item.style.transform = 'translateX(10px)';
          setTimeout(() => item.remove(), 210);
        }
        api(`tasks/${id}`, { method: 'DELETE' });
      });
    });
  } catch (e) {
    console.error('[Tasks]', e);
  }
}

async function addTask() {
  const input = document.getElementById('taskInput');
  const text = input.value.trim();
  if (!text) return;

  const colors = ['#f5b942', '#ff6b6b', '#74b9ff', '#55efc4', '#a29bfe', '#4ecdc4'];
  const color = colors[Math.floor(Math.random() * colors.length)];

  const toggleBtn = document.getElementById('taskDailyToggle');
  const daily = toggleBtn ? toggleBtn.getAttribute('aria-pressed') === 'true' : false;

  await api('tasks', {
    method: 'POST',
    body: JSON.stringify({ text, color, daily }),
  });

  input.value = '';
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-pressed', 'false');
    toggleBtn.classList.remove('active');
  }
  fetchTasks();
}

// ── Toasts + incoming remote to-dos ──

// Lightweight transient notification. Stacks; auto-dismisses after ~6s.
function showToast(message) {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.innerHTML = message;
  container.appendChild(toast);
  // trigger the slide/fade-in on next frame
  requestAnimationFrame(() => toast.classList.add('show'));
  setTimeout(() => {
    toast.classList.remove('show');
    toast.addEventListener('transitionend', () => toast.remove(), { once: true });
  }, 6000);
}

// Poll the task list and toast any new remote (LAN-submitted) tasks. We baseline
// on the first run so existing tasks never toast, and because _lastTaskId is
// module-level it survives layout re-renders (no re-toast) while a full page
// reload re-baselines (so old tasks never re-toast either) — no server "seen"
// state needed.
let _lastTaskId = null;
async function pollIncomingTasks() {
  try {
    const tasks = await api('tasks');
    const maxId = tasks.reduce((m, t) => Math.max(m, t.id), 0);
    if (_lastTaskId === null) { _lastTaskId = maxId; return; }
    tasks.filter(t => t.remote && t.id > _lastTaskId).forEach(t => {
      const who = t.from ? ` from ${escapeHtml(t.from)}` : '';
      showToast(`📝 New task${who}: ${escapeHtml(t.text)}`);
    });
    if (maxId > _lastTaskId) {
      _lastTaskId = maxId;
      if (hasWidget('tasks')) fetchTasks();   // refresh the widget so it appears
    }
  } catch (e) {
    // server might be restarting — try again on the next tick
  }
}

// ── Streak Counter ──

function renderStreak(container) {
  container.innerHTML = `
    <div class="streak-body">
      <div class="streak-number" id="streakCount">--</div>
      <div class="streak-label" id="streakLabel">Day Streak</div>
      <div class="streak-since" id="streakSince"></div>
      <div class="streak-actions">
        <button class="streak-edit-btn" id="streakEditBtn">Rename</button>
        <button class="streak-reset-btn" id="streakResetBtn">Reset</button>
      </div>
    </div>
  `;

  // Bind listeners once here, not on every fetch
  document.getElementById('streakEditBtn').addEventListener('click', async () => {
    const labelEl = document.getElementById('streakLabel');
    const newLabel = prompt('Rename streak:', labelEl?.textContent || 'Day Streak');
    if (newLabel && newLabel.trim()) {
      await api('streak', { method: 'PATCH', body: JSON.stringify({ label: newLabel.trim() }) });
      updateStreakUI();
    }
  });
  document.getElementById('streakResetBtn').addEventListener('click', async () => {
    const countEl = document.getElementById('streakCount');
    if (confirm(`Reset streak to 0? Current count: ${countEl?.textContent || 0}`)) {
      await api('streak/reset', { method: 'POST', body: '{}' });
      updateStreakUI();
    }
  });

  updateStreakUI();
}

async function updateStreakUI() {
  try {
    const data = await api('streak');
    const countEl = document.getElementById('streakCount');
    const labelEl = document.getElementById('streakLabel');
    const sinceEl = document.getElementById('streakSince');
    if (countEl) countEl.textContent = data.count;
    if (labelEl) labelEl.textContent = data.label || 'Day Streak';
    if (sinceEl && data.startDate) {
      const d = new Date(data.startDate + 'T00:00:00');
      sinceEl.textContent = `Since ${d.toLocaleDateString('en-US', { month:'short', day:'numeric', year:'numeric' })}`;
    }
  } catch (e) {
    console.error('[Streak]', e);
  }
}

// ── Daily Quote ──

function renderQuote(container) {
  container.innerHTML = `
    <div class="quote-body">
      <div class="quote-text" id="quoteText">Loading...</div>
      <div class="quote-author" id="quoteAuthor"></div>
      <button class="quote-refresh-btn" id="quoteRefreshBtn" title="New quote">↻</button>
    </div>
  `;
  document.getElementById('quoteRefreshBtn').addEventListener('click', async () => {
    const btn = document.getElementById('quoteRefreshBtn');
    if (btn.classList.contains('refreshing')) return; // refresh is slow — ignore double-taps
    btn.classList.add('refreshing');
    try {
      await api('quote/refresh', { method: 'POST', body: '{}' });
      await loadQuoteData();
    } finally {
      // Always stop the spinner — a failed fetch must not leave it running forever
      btn.classList.remove('refreshing');
    }
  });
  loadQuoteData();
}

async function loadQuoteData() {
  try {
    const data = await api('quote');
    const textEl   = document.getElementById('quoteText');
    const authorEl = document.getElementById('quoteAuthor');
    if (textEl) {
      textEl.classList.remove('quote-animate-in');
      void textEl.offsetWidth; // force reflow so animation re-triggers
      textEl.textContent = `"${data.content}"`;
      textEl.classList.add('quote-animate-in');
    }
    if (authorEl) authorEl.textContent = `— ${data.author}`;
    fitQuoteText();
  } catch (e) {
    console.error('[Quote]', e);
  }
}

function fitQuoteText() {
  const body   = document.querySelector('.quote-body');
  const textEl = document.getElementById('quoteText');
  if (!body || !textEl) return;
  textEl.style.fontSize = '';
  if (body.clientHeight <= 0) return; // widget not laid out yet — keep CSS size
  const max = parseFloat(getComputedStyle(textEl).fontSize);
  const MIN = 11;
  if (body.scrollHeight <= body.clientHeight) return;
  // One measured shrink instead of the old 0.5px step loop: every scrollHeight
  // read forces a synchronous reflow, so long quotes janked the kiosk through
  // dozens of layout passes and could bottom out at an unreadable 9px.
  let size = Math.max(MIN, Math.floor(max * (body.clientHeight / body.scrollHeight)));
  textEl.style.fontSize = size + 'px';
  // Wrapping changes as the font shrinks; correct with a few 1px steps at most.
  while (body.scrollHeight > body.clientHeight && size > MIN) {
    size -= 1;
    textEl.style.fontSize = size + 'px';
  }
}

// ── Free Games (Epic + Steam, one widget) ──
// One renderer drives the combined widget. /api/games merges both stores and
// tags each game with `store` so the card shows an Epic/Steam badge; a single
// "Got them" button claims everything via /api/games/claim.
const GAMES_KIND = { id: 'games', api: 'games', label: 'Epic & Steam' };

function renderGames(container) {
  container.innerHTML = '<div class="epic-list" id="gamesList"><div class="news-loading">Checking Epic & Steam...</div></div>';
  fetchFreebies(GAMES_KIND);
}

// Thin wrapper so the polling/retry call sites keep working.
function fetchGames() { return fetchFreebies(GAMES_KIND); }

async function fetchFreebies(kind) {
  const body = document.getElementById(`widget-body-${kind.id}`);
  if (!body) return;
  try {
    const games = await api(kind.api);
    const allClaimed = games.length > 0 && games.every(g => g.claimed);

    // Everything claimed + a replacement configured → hand the slot over. The
    // hourly poll keeps running; a future fetch with new unclaimed games falls
    // through to the list render below and reclaims the slot.
    if (allClaimed && maybeRenderReplacement(kind.id, body)) return;

    // Ensure our list container exists (a prior poll may have rendered a
    // replacement into the body, wiping it).
    let list = document.getElementById(`${kind.id}List`);
    if (!list) {
      body.innerHTML = `<div class="epic-list" id="${kind.id}List"></div>`;
      list = document.getElementById(`${kind.id}List`);
    }

    if (!games.length) {
      // Empty list can mean either "no freebies right now" or "network wasn't
      // ready at boot". Retry on a short cadence; the hourly refresh backs it up.
      list.innerHTML = `<div class="news-loading">Checking ${kind.label}…</div>`;
      scheduleRetry(kind.id, () => fetchFreebies(kind), 60000);
      return;
    }

    // Only ever show games the user hasn't claimed yet \u2014 once claimed, a game
    // drops out of the list. (allClaimed with a replacement configured was
    // already handled above; this covers allClaimed with no replacement.)
    const unclaimed = games.filter(g => !g.claimed);
    if (!unclaimed.length) {
      list.className = 'epic-list';
      list.innerHTML = `<div class="news-loading">All claimed \u2014 check back soon \u{1F3AE}</div>`;
      return;
    }

    // Go compact (no thumbnails, vertical-scroll rows) when the widget is a
    // single column OR there are enough games that image cards would overflow.
    const compact = body.closest('.widget')?.dataset.cols === '1' || unclaimed.length >= 3;
    list.className = 'epic-list' + (compact ? ' epic-list-compact' : '');

    list.innerHTML = unclaimed.map(g => {
      const end = g.endDate ? new Date(g.endDate) : null;
      const daysLeft = end ? Math.max(0, Math.ceil((end - Date.now()) / 86400000)) : null;
      const timeLeft = daysLeft !== null ? `${daysLeft}d left` : '';
      const orig = g.originalPrice && g.originalPrice !== '0' ? g.originalPrice : '';
      const store = g.store
        ? `<span class="epic-store-badge epic-store-${g.store.toLowerCase()}">${escapeHtml(g.store)}</span>`
        : '';
      return `
        <div class="epic-card ${compact ? 'epic-compact' : ''}">
          ${!compact && g.image ? `<img class="epic-thumb" src="${escapeHtml(g.image)}" alt="">` : ''}
          ${!compact && !g.image ? '<div class="epic-thumb epic-thumb-placeholder">\u{1F3AE}</div>' : ''}
          <div class="epic-info">
            <div class="epic-title">${escapeHtml(g.title)}</div>
            <div class="epic-meta">
              ${store}
              ${orig ? `<span class="epic-orig">${escapeHtml(orig)}</span>` : ''}
              ${timeLeft ? `<span class="epic-time">${timeLeft}</span>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');

    list.insertAdjacentHTML('beforeend', `<button class="epic-got-btn" id="${kind.id}GotBtn">\u2714 Got them</button>`);
    document.getElementById(`${kind.id}GotBtn`).addEventListener('click', async () => {
      await api(`${kind.api}/claim`, { method: 'POST' });
      fetchFreebies(kind);
    });
  } catch (e) {
    console.error(`[${kind.id}]`, e);
    if (body) body.innerHTML = `<div class="epic-list" id="${kind.id}List"><div class="news-loading">${kind.label} unavailable — retrying…</div></div>`;
    scheduleRetry(kind.id, () => fetchFreebies(kind), 60000);
  }
}

// ── Voice (Web Speech API) ──

// ── Bob — voice assistant ──
// The whole pipeline (wake word → speech-to-text → Ollama → text-to-speech)
// runs server-side in voice_assistant.py; this widget is only its status
// instrument. Tapping the ring is push-to-talk (same as saying the wake word).

const VOICE_STATES = {
  starting:  { label: 'INIT',      hint: 'Starting up…' },
  off:       { label: 'OFF',       hint: 'Enable Bob in Settings' },
  'no-mic':  { label: 'NO MIC',    hint: 'Plug in a USB microphone' },
  idle:      { label: 'STANDBY',   hint: '' },   // hint filled with wake word at render
  listening: { label: 'LISTENING', hint: 'Speak now' },
  thinking:  { label: 'WORKING',   hint: 'Thinking…' },
  speaking:  { label: 'REPLYING',  hint: '' },
  error:     { label: 'FAULT',     hint: '' },
};

let _voiceStatus = null;

function renderVoice(container) {
  container.innerHTML = `
    <div class="voice-center">
      <div class="voice-ring" id="voiceRing" data-state="starting">
        <span class="voice-name">BOB</span>
      </div>
      <div class="voice-state" id="voiceState">INIT</div>
      <div class="voice-heard" id="voiceHeard"></div>
      <div class="voice-reply" id="voiceReply"></div>
    </div>
  `;
  document.getElementById('voiceRing').addEventListener('click', () => {
    api('voice/trigger', { method: 'POST' }).catch(e => console.error('[Bob]', e));
  });
  updateVoiceWidget();
}

function updateVoiceWidget() {
  const ring = document.getElementById('voiceRing');
  if (!ring || !_voiceStatus) return;
  const st = _voiceStatus;
  const meta = VOICE_STATES[st.state] || VOICE_STATES.error;
  ring.dataset.state = st.state;
  const wake = settings.voiceWakeWord || 'bob';
  const hint = st.state === 'idle'
    ? `Say “${wake}” or tap`
    : (st.error || meta.hint);
  set('voiceState', escapeHtml(meta.label));
  set('voiceHeard', st.heard ? '“' + escapeHtml(st.heard) + '”' : escapeHtml(hint));
  set('voiceReply', escapeHtml(st.reply || ''));
}

// Bob's music tool queues commands server-side; the kiosk executes them here
// because the audio element lives in the browser. Poll runs globally (not per
// widget) so music control works even if the Bob widget isn't on the dashboard.
function runVoiceCommand(cmd) {
  if (cmd.type !== 'music') return;
  if (!document.getElementById('playBtn')) return; // music widget not on screen
  if (cmd.action === 'play') {
    if (musicAudio && musicAudio.paused) musicTogglePlay();
    else if (!musicAudio && musicQueue.length) { loadMusicTrack(musicIndex); musicAudio && musicAudio.play(); }
  } else if (cmd.action === 'pause') {
    if (musicAudio && !musicAudio.paused) musicTogglePlay();
  } else if (cmd.action === 'next' && musicQueue.length) {
    musicNext();
  } else if (cmd.action === 'previous' && musicQueue.length) {
    musicPrev();
  }
}

async function pollVoiceStatus() {
  try {
    _voiceStatus = await api('voice/status?pop=1');
  } catch (e) { return; }
  (_voiceStatus.commands || []).forEach(runVoiceCommand);
  updateVoiceWidget();
}
setInterval(pollVoiceStatus, 1500);
pollVoiceStatus();

// ═══════════════════════════════════════════
//  Update Loop
// ═══════════════════════════════════════════

function hasWidget(id) { return layout.some(item => item.id === id); }

function startUpdates() {
  updateIntervals.forEach(clearInterval);
  updateIntervals = [];

  // Clock — every second (only if widget present)
  if (hasWidget('clock')) updateIntervals.push(setInterval(updateClock, 1000));

  // Music progress — every 250ms (only if widget present and audio exists)
  if (hasWidget('music')) updateIntervals.push(setInterval(() => {
    if (musicAudio && !musicAudio.paused) updateMusicProgress();
  }, 250));

  // Sensors — every 10 seconds
  if (hasWidget('sensors')) updateIntervals.push(setInterval(fetchSensors, 10000));

  // Weather — every 10 minutes
  if (hasWidget('weather')) updateIntervals.push(setInterval(fetchWeather, 600000));

  // Clock+Weather combined
  if (hasWidget('clockweather')) {
    updateIntervals.push(setInterval(updateClockWeather, 1000));
    updateIntervals.push(setInterval(fetchClockWeather, 600000));
  }

  // News — every 15 minutes
  if (hasWidget('news')) updateIntervals.push(setInterval(() => {
    const body = document.getElementById('widget-body-news');
    if (body) fetchNews(body);
  }, 900000));

  // Free games (Epic + Steam) — every hour (freebies rotate weekly, hourly is plenty)
  if (hasWidget('games')) updateIntervals.push(setInterval(fetchGames, 3600000));

  // Calendar — check once a minute, re-render only when the date rolls over at midnight
  if (hasWidget('calendar')) updateIntervals.push(setInterval(() => {
    const body = document.getElementById('widget-body-calendar');
    if (body && new Date().getDate() !== _calRenderedDay) renderCalendar(body);
  }, 60000));

  // Incoming remote to-dos (from the /add LAN page) — surface new ones as toasts.
  // Always on (not gated by a widget) so it works on any layout.
  pollIncomingTasks();
  updateIntervals.push(setInterval(pollIncomingTasks, 15000));

  // Alarm — every second, always on (an armed alarm rings on any layout)
  if (!_alarmCfgLoaded) fetchAlarmCfg();
  updateIntervals.push(setInterval(checkAlarm, 1000));

  // Uptime — every 10 seconds
  updateIntervals.push(setInterval(() => {
    const mins = Math.floor((Date.now() - startTime) / 60000);
    const display = mins < 60 ? `${mins}m` : `${Math.floor(mins/60)}h ${mins%60}m`;
    const el = document.getElementById('uptimeDisplay');
    if (el) el.textContent = `Uptime: ${display}`;
  }, 10000));

  // Greeting — refresh once a minute so it rolls from morning → afternoon → evening
  updateIntervals.push(setInterval(setGreeting, 60000));

  // Auto light/dark — re-check every minute so it flips at the 6 AM / 8 PM boundaries
  updateIntervals.push(setInterval(applyAutoTheme, 60000));
}

// ═══════════════════════════════════════════
//  Greeting
// ═══════════════════════════════════════════

function setGreeting() {
  const h = new Date().getHours();
  let g = 'Good evening';
  if (h < 5 || h >= 22) g = 'Good night';
  else if (h < 12) g = 'Good morning';
  else if (h < 17) g = 'Good afternoon';
  const el = document.getElementById('greeting');
  if (!el || el.textContent === g) return;
  el.textContent = g;
  el.classList.remove('greeting-fade');
  void el.offsetWidth;
  el.classList.add('greeting-fade');
}

// ═══════════════════════════════════════════
//  Edit Mode
// ═══════════════════════════════════════════

function toggleEditMode() {
  editMode = !editMode;
  const grid = document.getElementById('widgetGrid');
  const editBtn = document.getElementById('editBtn');
  const addBtn = document.getElementById('addWidgetBtn');

  grid.classList.toggle('edit-mode', editMode);
  editBtn.classList.toggle('edit-active', editMode);
  addBtn.style.display = editMode ? 'flex' : 'none';

  grid.querySelectorAll('.widget').forEach(w => {
    w.draggable = editMode;
  });
}

// ═══════════════════════════════════════════
//  Drag & Drop (mouse)
// ═══════════════════════════════════════════

function handleDragStart(e) {
  if (!editMode) return;
  dragSource = this;
  this.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', this.dataset.widgetId);
}

function handleDragEnd() {
  this.classList.remove('dragging');
  document.querySelectorAll('.widget').forEach(w => w.classList.remove('drag-over'));
  dragSource = null;
}

function handleDragOver(e) {
  if (!editMode) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
}

function handleDragEnter(e) {
  if (!editMode || this === dragSource) return;
  e.preventDefault();
  this.classList.add('drag-over');
}

function handleDragLeave() { this.classList.remove('drag-over'); }

function handleDrop(e) {
  if (!editMode || this === dragSource) return;
  e.preventDefault();
  this.classList.remove('drag-over');

  const fromId = dragSource.dataset.widgetId;
  const toId = this.dataset.widgetId;
  const fromIdx = layout.findIndex(l => l.id === fromId);
  const toIdx = layout.findIndex(l => l.id === toId);
  if (fromIdx !== -1 && toIdx !== -1) {
    [layout[fromIdx], layout[toIdx]] = [layout[toIdx], layout[fromIdx]];
  }
  saveLayout();
  renderDashboard();
}

// ═══════════════════════════════════════════
//  Touch Drag Support
// ═══════════════════════════════════════════

let touchDragEl = null;
let touchClone = null;
let touchStartX, touchStartY;
let touchMoved = false;

function handleTouchStart(e) {
  if (!editMode) return;
  const touch = e.touches[0];
  touchStartX = touch.clientX;
  touchStartY = touch.clientY;
  touchDragEl = this;
  touchMoved = false;
}

function handleTouchMove(e) {
  if (!editMode || !touchDragEl) return;
  const touch = e.touches[0];
  const dx = Math.abs(touch.clientX - touchStartX);
  const dy = Math.abs(touch.clientY - touchStartY);

  if (dx > 10 || dy > 10) {
    touchMoved = true;
    e.preventDefault();

    if (!touchClone) {
      touchClone = touchDragEl.cloneNode(true);
      touchClone.style.position = 'fixed';
      touchClone.style.zIndex = '1000';
      touchClone.style.width = touchDragEl.offsetWidth + 'px';
      touchClone.style.opacity = '0.85';
      touchClone.style.pointerEvents = 'none';
      touchClone.style.transition = 'none';
      touchClone.style.animation = 'none';
      document.body.appendChild(touchClone);
      touchDragEl.classList.add('dragging');
    }

    touchClone.style.left = (touch.clientX - touchDragEl.offsetWidth / 2) + 'px';
    touchClone.style.top = (touch.clientY - touchDragEl.offsetHeight / 2) + 'px';

    touchClone.style.display = 'none';
    const target = document.elementFromPoint(touch.clientX, touch.clientY);
    touchClone.style.display = '';

    document.querySelectorAll('.widget').forEach(w => w.classList.remove('drag-over'));
    const targetWidget = target?.closest?.('.widget');
    if (targetWidget && targetWidget !== touchDragEl) {
      targetWidget.classList.add('drag-over');
    }
  }
}

function handleTouchEnd(e) {
  if (!editMode || !touchDragEl) return;

  if (touchMoved && touchClone) {
    const touch = e.changedTouches[0];
    touchClone.style.display = 'none';
    const target = document.elementFromPoint(touch.clientX, touch.clientY);
    touchClone.style.display = '';

    const targetWidget = target?.closest?.('.widget');
    if (targetWidget && targetWidget !== touchDragEl) {
      const fromId = touchDragEl.dataset.widgetId;
      const toId = targetWidget.dataset.widgetId;
      const fromIdx = layout.findIndex(l => l.id === fromId);
      const toIdx = layout.findIndex(l => l.id === toId);
      if (fromIdx !== -1 && toIdx !== -1) {
        [layout[fromIdx], layout[toIdx]] = [layout[toIdx], layout[fromIdx]];
      }
      saveLayout();
      renderDashboard();
    }

    document.body.removeChild(touchClone);
  }

  touchDragEl?.classList.remove('dragging');
  document.querySelectorAll('.widget').forEach(w => w.classList.remove('drag-over'));
  touchDragEl = null;
  touchClone = null;
  touchMoved = false;
}

// ═══════════════════════════════════════════
//  Add / Remove Widgets
// ═══════════════════════════════════════════

async function removeWidget(widgetId) {
  layout = layout.filter(item => item.id !== widgetId);
  await saveLayout();
  renderDashboard();
}

function showAddPanel() {
  const grid = document.getElementById('addWidgetGrid');
  grid.innerHTML = '';

  Object.entries(WIDGET_REGISTRY).forEach(([id, reg]) => {
    const alreadyAdded = layout.some(item => item.id === id);
    const option = document.createElement('div');
    option.className = `add-widget-option ${alreadyAdded ? 'already-added' : ''}`;
    option.innerHTML = `
      <div class="add-widget-option-icon">${reg.icon}</div>
      <div class="add-widget-option-name">${reg.name}</div>
      <div class="add-widget-option-desc">${alreadyAdded ? 'Already on dashboard' : reg.desc}</div>
    `;
    if (!alreadyAdded) {
      option.addEventListener('click', async () => {
        const d = sizeToColsRows(reg.size || 'normal');
        layout.push({ id, cols: d.cols, rows: d.rows });
        await saveLayout();
        renderDashboard();
        document.getElementById('addPanelOverlay').classList.remove('visible');
      });
    }
    grid.appendChild(option);
  });

  document.getElementById('addPanelOverlay').classList.add('visible');
}

// ═══════════════════════════════════════════
//  Utility
// ═══════════════════════════════════════════

const _escapeMap = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' };
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, c => _escapeMap[c]);
}

// ═══════════════════════════════════════════
//  Fullscreen
// ═══════════════════════════════════════════

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen().catch(() => {});
  }
  updateFullscreenBtn();
}

function updateFullscreenBtn() {
  const btn = document.getElementById('fullscreenBtn');
  if (!btn) return;
  // Use a small delay so fullscreenElement has updated
  setTimeout(() => {
    btn.innerHTML = document.fullscreenElement ? '&#x2716;' : '&#x26F6;';
    btn.title = document.fullscreenElement ? 'Exit fullscreen' : 'Toggle fullscreen';
  }, 100);
}

// ═══════════════════════════════════════════
//  Theme (light / dark)
// ═══════════════════════════════════════════

// Theme cycle: dark → light → night → dark
const THEME_CYCLE = ['dark', 'light', 'night'];
const THEME_ICONS = { dark: '&#9788;', light: '&#9789;', night: '&#9733;' };
const THEME_LABELS = { dark: 'Switch to light mode', light: 'Switch to night mode', night: 'Switch to dark mode' };

function _storage(method, key, value) {
  try { return method === 'get' ? localStorage.getItem(key) : localStorage.setItem(key, value); }
  catch { return null; }
}

// ── Automatic light/dark by time of day ──
// Light theme during the day, Dark at night. Time-driven (not localStorage),
// which suits the kiosk where localStorage is disabled. Tapping the theme button
// overrides only until the next scheduled switch.
const AUTO_LIGHT_HOUR = 6;    // 6 AM → light
const AUTO_DARK_HOUR = 20;    // 8 PM → dark
let _manualOverridePeriod = null;  // the auto period during which the user forced a manual choice

function autoThemeFor(date = new Date()) {
  const h = date.getHours();
  return (h >= AUTO_LIGHT_HOUR && h < AUTO_DARK_HOUR) ? 'light' : 'dark';
}

function setTheme(name) {
  document.documentElement.setAttribute('data-theme', name);
  _storage('set', 'nestpi-theme', name);   // no-op on the kiosk; helps in a browser
  updateThemeBtn();
}

// Apply the time-appropriate theme unless the user manually overrode it during
// the current period. Crossing into a new period clears the override.
function applyAutoTheme() {
  const auto = autoThemeFor();
  if (_manualOverridePeriod === auto) return;       // respect this-period manual choice
  _manualOverridePeriod = null;                     // new period / no override → resume auto
  if (document.documentElement.getAttribute('data-theme') !== auto) setTheme(auto);
}

function initTheme() {
  // Testing hook: ?theme=dark|light|night pins the theme for this page load.
  // The kiosk always loads plain "/", so this never affects normal operation.
  const forced = new URLSearchParams(location.search).get('theme');
  if (forced && THEME_CYCLE.includes(forced)) {
    _manualOverridePeriod = autoThemeFor();
    setTheme(forced);
    return;
  }
  applyAutoTheme();
  updateThemeBtn();
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const idx = THEME_CYCLE.indexOf(current);
  const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
  _manualOverridePeriod = autoThemeFor();   // remember we overrode during this period
  setTheme(next);
}

function updateThemeBtn() {
  const btn = document.getElementById('themeBtn');
  if (!btn) return;
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  btn.innerHTML = THEME_ICONS[current] || '&#9788;';
  btn.title = THEME_LABELS[current] || 'Toggle theme';
}

// ═══════════════════════════════════════════
//  Event Listeners
// ═══════════════════════════════════════════

document.getElementById('editBtn').addEventListener('click', toggleEditMode);
document.getElementById('addWidgetBtn').addEventListener('click', showAddPanel);
document.getElementById('fullscreenBtn').addEventListener('click', toggleFullscreen);
document.getElementById('themeBtn').addEventListener('click', toggleTheme);
document.getElementById('exitBtn').addEventListener('click', () => {
  if (!confirm('Exit NestPi?')) return;
  if (window.pywebview?.api?.close) {
    window.pywebview.api.close();
  } else {
    fetch('/api/exit', { method: 'POST' });
  }
});
document.getElementById('settingsBtn').addEventListener('click', () => {
  renderSettingsPanel();
  document.getElementById('settingsOverlay').classList.add('visible');
});
document.getElementById('settingsClose').addEventListener('click', () => {
  document.getElementById('settingsOverlay').classList.remove('visible');
});
document.getElementById('settingsOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.classList.remove('visible');
});
document.addEventListener('fullscreenchange', updateFullscreenBtn);
document.getElementById('addPanelClose').addEventListener('click', () => {
  document.getElementById('addPanelOverlay').classList.remove('visible');
});
document.getElementById('addPanelOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.classList.remove('visible');
});
document.getElementById('feedbackBtn').addEventListener('click', () => {
  renderFeedbackPanel();
  document.getElementById('feedbackOverlay').classList.add('visible');
});
document.getElementById('feedbackClose').addEventListener('click', () => {
  document.getElementById('feedbackOverlay').classList.remove('visible');
});
document.getElementById('feedbackOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.classList.remove('visible');
});

// ═══════════════════════════════════════════
//  Idle Screen — dim to a minimal clock after inactivity
// ═══════════════════════════════════════════

const IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
let _idleTimer = null;
let _idleTicker = null;

function _updateIdleClock() {
  const screen = document.getElementById('idleScreen');
  if (!screen || !screen.classList.contains('visible')) return;

  const now = new Date();
  const theme = document.documentElement.getAttribute('data-theme') || 'dark';
  const timeEl = document.getElementById('idleTime');
  const dateEl = document.getElementById('idleDate');

  // Per-theme time format: night uses 24h (distinct feel), others 12h.
  let timeStr;
  if (theme === 'night') {
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    timeStr = `${hh}:${mm}`;
  } else {
    const h12 = (now.getHours() % 12) || 12;
    const mm = String(now.getMinutes()).padStart(2, '0');
    const period = now.getHours() >= 12 ? 'PM' : 'AM';
    timeStr = (theme === 'light') ? `${h12}:${mm} ${period}` : `${h12}:${mm}`;
  }
  if (timeEl) timeEl.textContent = timeStr;

  if (dateEl) {
    dateEl.textContent = `${DAY_NAMES[now.getDay()]} · ${MONTH_NAMES[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`;
  }
}

function showIdleScreen() {
  const screen = document.getElementById('idleScreen');
  if (!screen) return;
  _updateIdleClock();
  screen.classList.add('visible');
  if (!_idleTicker) _idleTicker = setInterval(_updateIdleClock, 1000);
}

function hideIdleScreen() {
  const screen = document.getElementById('idleScreen');
  if (!screen) return;
  screen.classList.remove('visible');
  if (_idleTicker) { clearInterval(_idleTicker); _idleTicker = null; }
}

function resetIdleTimer() {
  const screen = document.getElementById('idleScreen');
  if (screen && screen.classList.contains('visible')) hideIdleScreen();
  clearTimeout(_idleTimer);
  _idleTimer = setTimeout(showIdleScreen, IDLE_TIMEOUT_MS);
}

['mousemove','mousedown','keydown','touchstart','wheel'].forEach(evt => {
  document.addEventListener(evt, resetIdleTimer, { passive: true });
});
resetIdleTimer();

// ═══════════════════════════════════════════
//  Live Reload (auto-refresh on code changes)
// ═══════════════════════════════════════════

let currentVersion = null;

async function checkForUpdates() {
  try {
    const data = await api('version');
    if (currentVersion === null) {
      currentVersion = data.version;
    } else if (data.version !== currentVersion) {
      console.log('[NestPi] Code changed, reloading...');
      location.reload();
    }
  } catch {
    // Server might be restarting, wait for it
  }
}

// Poll every 10 seconds
setInterval(checkForUpdates, 10000);

// ═══════════════════════════════════════════
//  Morning Update (daily popup from the 6 AM routine)
// ═══════════════════════════════════════════

let _morningBuilt = false;

function buildMorningModal() {
  if (_morningBuilt) return;
  _morningBuilt = true;
  const overlay = document.createElement('div');
  overlay.className = 'morning-overlay';
  overlay.id = 'morningOverlay';
  overlay.innerHTML =
    '<div class="morning-card">' +
      '<div class="morning-glow"></div>' +
      '<div class="morning-header">' +
        '<div class="morning-icon">☀</div>' +
        '<div>' +
          '<div class="morning-title">Morning Update</div>' +
          '<div class="morning-date" id="morningDate"></div>' +
        '</div>' +
      '</div>' +
      '<div class="morning-section">' +
        '<div class="morning-label">What I changed</div>' +
        '<div class="morning-summary" id="morningSummary"></div>' +
      '</div>' +
      '<div class="morning-section" id="morningQuestionBlock">' +
        '<div class="morning-label">A question for you</div>' +
        '<div class="morning-question" id="morningQuestion"></div>' +
        '<div class="morning-answers" id="morningAnswers"></div>' +
      '</div>' +
      '<button class="morning-close" id="morningCloseBtn">Got it</button>' +
    '</div>';
  document.body.appendChild(overlay);
  const close = () => {
    if (overlay._morningId) _morningSetSeen(overlay._morningId);
    overlay.classList.remove('visible');
  };
  document.getElementById('morningCloseBtn').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

// Render the answer buttons for the morning question. The morning routine may
// supply its own `choices` array in morning_update.json; otherwise we default to
// Yes / No. The chosen answer is POSTed so the next morning's run knows what you
// want (see scripts/morning_update.sh), then the popup dismisses itself.
function renderMorningAnswers(data) {
  const box = document.getElementById('morningAnswers');
  if (!box) return;
  const choices = Array.isArray(data.choices) && data.choices.length
    ? data.choices.map(String)
    : ['Yes', 'No'];
  box.innerHTML = choices.map((c, i) =>
    `<button class="morning-answer-btn" data-i="${i}">${escapeHtml(c)}</button>`
  ).join('');

  box.querySelectorAll('.morning-answer-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const answer = choices[Number(btn.dataset.i)];
      box.querySelectorAll('.morning-answer-btn').forEach(b => { b.disabled = true; });
      btn.classList.add('chosen');
      try {
        await api('morning/answer', {
          method: 'POST',
          body: JSON.stringify({ id: data.id, question: data.question, answer }),
        });
        box.insertAdjacentHTML('beforeend', '<div class="morning-answer-thanks">✔ Thanks — noted for tomorrow.</div>');
      } catch (e) {
        console.error('[morning answer]', e);
        box.insertAdjacentHTML('beforeend', '<div class="morning-answer-thanks err">Could not save your answer.</div>');
        box.querySelectorAll('.morning-answer-btn').forEach(b => { b.disabled = false; });
        return;
      }
      _morningSetSeen(String(data.id));
      setTimeout(() => document.getElementById('morningOverlay')?.classList.remove('visible'), 1400);
    });
  });
}

// "Seen" tracking. The kiosk's WebKit may have localStorage disabled, so use the
// app's safe _storage() wrapper AND an in-memory fallback so a dismissed popup
// doesn't reappear on the next 5-minute poll within a session.
let _morningSeenMem = null;
function _morningGetSeen() { return _morningSeenMem || _storage('get', 'nestpi-morning-seen'); }
function _morningSetSeen(id) {
  _morningSeenMem = id;
  _storage('set', 'nestpi-morning-seen', id);
  // Persist on the server too — localStorage is disabled in the kiosk, so this is
  // what stops the same note re-popping (and re-asking) after every Pi restart.
  api('morning/seen', { method: 'POST', body: JSON.stringify({ id }) })
    .catch(e => console.warn('[NestPi] could not persist morning-seen:', e));
}

async function checkMorningUpdate() {
  try {
    const resp = await fetch('/static/morning_update.json?t=' + Date.now());
    if (!resp.ok) return;
    const data = await resp.json();
    if (!data || !data.id) return;
    if (_morningGetSeen() === String(data.id)) return;
    buildMorningModal();
    const overlay = document.getElementById('morningOverlay');
    if (!overlay) { console.warn('[NestPi] morning modal failed to build'); return; }
    overlay._morningId = String(data.id);
    const dateEl = document.getElementById('morningDate');
    const sumEl = document.getElementById('morningSummary');
    const qEl = document.getElementById('morningQuestion');
    const qBlock = document.getElementById('morningQuestionBlock');
    if (dateEl) dateEl.textContent = data.date || '';
    if (sumEl) sumEl.textContent = data.summary || 'No changes were made.';
    if (qEl) qEl.textContent = data.question || '';
    if (qBlock) qBlock.style.display = data.question ? '' : 'none';
    if (data.question) renderMorningAnswers(data);
    // If the idle/clock screen is up (e.g. at 6 AM after a night idle), dismiss
    // it so the popup is front-and-center instead of hidden behind the clock.
    if (typeof hideIdleScreen === 'function') hideIdleScreen();
    overlay.classList.add('visible');
    console.log('[NestPi] showing morning update', data.id);
  } catch (e) {
    console.warn('[NestPi] checkMorningUpdate failed:', e);
  }
}

// Seed the "seen" id from the server first (survives restarts — localStorage is
// dead in the kiosk), THEN check once on load and every minute. morning_update.json
// isn't part of the version hash, so this poll is how a fresh note reaches the screen.
async function _morningInit() {
  try {
    const r = await fetch('/api/morning/seen?t=' + Date.now());
    if (r.ok) { const d = await r.json(); if (d && d.id) _morningSeenMem = String(d.id); }
  } catch (e) { /* offline / first run — fall back to in-memory gate */ }
  checkMorningUpdate();
  setInterval(checkMorningUpdate, 60000);
}
_morningInit();

// ═══════════════════════════════════════════
//  Initialize
// ═══════════════════════════════════════════

// Synchronous init — uses server-embedded data, no fetch needed
try {
  initTheme();
  setGreeting();

  // Load settings from embedded data
  if (window.__NESTPI_INIT__ && window.__NESTPI_INIT__.settings) {
    settings = window.__NESTPI_INIT__.settings;
    applySettings(settings);
  }

  // Load layout from embedded data
  if (window.__NESTPI_INIT__ && window.__NESTPI_INIT__.layout) {
    var raw = window.__NESTPI_INIT__.layout;
    layout = normalizeLayout(Array.isArray(raw) && raw.length ? raw : Object.keys(WIDGET_REGISTRY));
  } else {
    layout = normalizeLayout(Object.keys(WIDGET_REGISTRY));
  }

  renderDashboard();
} catch (e) {
  // Show error visually on screen
  var d = document.getElementById('_dbg');
  if (!d) { d = document.createElement('div'); d.id = '_dbg';
    d.style.cssText = 'position:fixed;bottom:0;left:0;right:0;background:red;color:white;padding:12px;font:14px monospace;z-index:99999;';
    document.body.appendChild(d); }
  d.textContent = 'INIT ERROR: ' + e.message;
}
