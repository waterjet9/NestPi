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
  voice:    { name: 'Voice',    icon: '\u{1F3A4}', desc: 'Voice assistant',        size: 'normal' },
  streak:   { name: 'Streak',   icon: '\u{1F525}', desc: 'Daily counter',           size: 'normal' },
  epic:     { name: 'Epic Free', icon: '\u{1F3AE}', desc: 'Free games this week',  size: 'wide'   },
  quote:    { name: 'Quote',     icon: '\u{1F4AC}', desc: 'Daily inspiration',      size: 'wide'   },
};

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

async function api(path, options = {}) {
  const resp = await fetch('/api/' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => resp.statusText);
    throw new Error(`API ${path} → HTTP ${resp.status}: ${text}`);
  }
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

function normalizeLayout(raw) {
  return raw.map(item => {
    if (typeof item === 'string') {
      const reg = WIDGET_REGISTRY[item];
      const d = sizeToColsRows(reg?.size || 'normal');
      return { id: item, cols: d.cols, rows: d.rows };
    }
    return { id: item.id, cols: item.cols || 1, rows: item.rows || 1 };
  }).filter(item => WIDGET_REGISTRY[item.id]);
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

    <!-- Integrations -->
    <div class="settings-section">
      <div class="settings-section-title">Integrations</div>

      <div class="settings-row">
        <div>
          <div class="settings-label">Navidrome URL</div>
          <div class="settings-desc">e.g. http://192.168.1.50:4533</div>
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

      <div class="settings-row">
        <div>
          <div class="settings-label">Ollama URL</div>
          <div class="settings-desc">Local AI assistant</div>
        </div>
        <input type="text" class="settings-input settings-control" id="settingsOllama"
          placeholder="http://localhost:11434" value="${settings.ollamaUrl || ''}">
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
          <input class="settings-input settings-device-kasaip" value="${escapeHtml(d.kasaIp||'')}" data-id="${d.id}" placeholder="Kasa IP  e.g. 192.168.1.x  (TP-Link Kasa)">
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
      weatherLat: 0.0, weatherLon: 0.0, newsCount: 3,
      navidromeUrl: '', navidromeUser: '', navidromePass: '',
      ollamaUrl: 'http://localhost:11434',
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
      <span class="widget-title">${reg.name}</span>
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
          layout[idx] = { id: widgetId, cols: sz.cols, rows: sz.rows };
          saveLayout();
          renderDashboard();
        }
      });
      sizeBar.appendChild(btn);
    });
    el.appendChild(sizeBar);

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

  // Render each widget's content
  renderAllWidgets();
  startUpdates();
  setupAutoresize();
}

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
const AUTORESIZE_MAX = 2.0;

let _resizeObserver = null;
let _resizeRafId = 0;
const _pendingScales = new Map(); // element → scale string

function _flushResizeScales() {
  _resizeRafId = 0;
  _pendingScales.forEach((scale, el) => {
    if (el.dataset.widgetScale !== scale) {
      el.dataset.widgetScale = scale;
      el.style.setProperty('--widget-scale', scale);
    }
  });
  _pendingScales.clear();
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

function renderAllWidgets() {
  layout.forEach(item => {
    const id = item.id;
    const body = document.getElementById(`widget-body-${id}`);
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
      case 'epic':     renderEpic(body); break;
      case 'quote':    renderQuote(body); break;
    }
  });
}

// ── Clock ──

function renderClock(container) {
  container.innerHTML = `
    <div class="clock-time" id="clockTime">--:--</div>
    <div class="clock-date" id="clockDate">Loading...</div>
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
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    dateEl.textContent = `${days[now.getDay()]}, ${months[now.getMonth()]} ${now.getDate()}`;
  }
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
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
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
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    dateEl.textContent = `${days[now.getDay()]}, ${months[now.getMonth()]} ${now.getDate()}`;
  }
}

async function fetchClockWeather() {
  try {
    const data = await api('weather');
    const unit = settings.tempUnit === 'C' ? '°C' : '°F';
    const spd  = settings.tempUnit === 'C' ? 'km/h' : 'mph';
    const set = (id, html) => { const el = document.getElementById(id); if (el) el.innerHTML = html; };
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
    if (!musicAudio) return;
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
        <span class="sensor-row-val humid-val" id="sensorHumid">--<span class="sensor-unit">%</span></span>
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

async function fetchSensors() {
  try {
    const data = await api('sensors');
    const useFahrenheit = settings.tempUnit === 'F';
    const unit = useFahrenheit ? '°F' : '°C';

    const set = (id, html) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html;
    };

    if (data.error) {
      set('sensorStatus', '⚠ Sensor offline');
      return;
    }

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
  }
}

// ── News (real headlines from Flask/RSS) ──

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
    list.innerHTML = articles.slice(0, count).map(a => `
      <div class="news-item">
        <div class="news-badge"></div>
        <div class="news-content">
          <div class="news-headline">${escapeHtml(a.headline)}</div>
          <div class="news-source">${escapeHtml(a.source)}</div>
        </div>
      </div>
    `).join('');
  } catch (e) {
    console.error('[News]', e);
    scheduleRetry('news', () => {
      const body = document.getElementById('widget-body-news');
      if (body) fetchNews(body);
    }, 30000);
  }
}

// ── Calendar (real current date) ──

function renderCalendar(container) {
  const now = new Date();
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
      <div class="task-item" data-task-id="${t.id}">
        <div class="task-check ${t.done ? 'done' : ''}" data-task-id="${t.id}">${t.done ? '\u2713' : ''}</div>
        <div class="task-text ${t.done ? 'done' : ''}">${escapeHtml(t.text)}</div>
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
          item.style.opacity = '0';
          item.style.transition = 'opacity 0.2s';
          setTimeout(() => item.remove(), 200);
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
    btn.style.opacity = '0.4';
    await api('quote/refresh', { method: 'POST', body: '{}' });
    await loadQuoteData();
    btn.style.opacity = '';
  });
  loadQuoteData();
}

async function loadQuoteData() {
  try {
    const data = await api('quote');
    const textEl   = document.getElementById('quoteText');
    const authorEl = document.getElementById('quoteAuthor');
    if (textEl)   textEl.textContent   = `"${data.content}"`;
    if (authorEl) authorEl.textContent = `— ${data.author}`;
  } catch (e) {
    console.error('[Quote]', e);
  }
}

// ── Epic Games Free Games ──

function renderEpic(container) {
  container.innerHTML = '<div class="epic-list" id="epicList"><div class="news-loading">Checking Epic Store...</div></div>';
  fetchEpicGames();
}

function isEpicCompact() {
  const widget = document.getElementById('epicList')?.closest('.widget');
  return widget && widget.dataset.cols === '1';
}

async function fetchEpicGames() {
  try {
    const games = await api('epic');
    const list = document.getElementById('epicList');
    if (!list) return;

    if (!games.length) {
      // Empty list can mean either "Epic genuinely has no freebies right now"
      // or "network wasn't ready at boot". Retry on a short cadence for a few
      // minutes — if it's still empty after that, the hourly refresh takes over.
      list.innerHTML = '<div class="news-loading">Checking Epic Store…</div>';
      scheduleRetry('epic', fetchEpicGames, 60000);
      return;
    }

    const compact = isEpicCompact();
    const allClaimed = games.every(g => g.claimed);

    list.innerHTML = games.map(g => {
      const end = g.endDate ? new Date(g.endDate) : null;
      const daysLeft = end ? Math.max(0, Math.ceil((end - Date.now()) / 86400000)) : null;
      const timeLeft = daysLeft !== null ? `${daysLeft}d left` : '';
      const orig = g.originalPrice && g.originalPrice !== '0' ? g.originalPrice : '';
      return `
        <div class="epic-card ${compact ? 'epic-compact' : ''}">
          ${!compact && g.image ? `<img class="epic-thumb" src="${escapeHtml(g.image)}" alt="">` : ''}
          ${!compact && !g.image ? '<div class="epic-thumb epic-thumb-placeholder">\u{1F3AE}</div>' : ''}
          <div class="epic-info">
            <div class="epic-title">${escapeHtml(g.title)}</div>
            <div class="epic-meta">
              ${g.claimed ? '<span class="epic-claimed-badge">CLAIMED</span>' : '<span class="epic-free-badge">FREE</span>'}
              ${orig ? `<span class="epic-orig">${escapeHtml(orig)}</span>` : ''}
              ${timeLeft ? `<span class="epic-time">${timeLeft}</span>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');

    if (!allClaimed) {
      list.insertAdjacentHTML('beforeend', '<button class="epic-got-btn" id="epicGotBtn">\u2714 Got them</button>');
      document.getElementById('epicGotBtn').addEventListener('click', async () => {
        await api('epic/claim', { method: 'POST' });
        fetchEpicGames();
      });
    }
  } catch (e) {
    console.error('[Epic]', e);
    const list = document.getElementById('epicList');
    if (list) list.innerHTML = '<div class="news-loading">Epic Store unavailable — retrying…</div>';
    scheduleRetry('epic', fetchEpicGames, 60000);
  }
}

// ── Voice (Web Speech API) ──

function renderVoice(container) {
  const hasSpeech = 'webkitSpeechRecognition' in window || 'SpeechRecognition' in window;

  container.innerHTML = `
    <div class="voice-center">
      <div class="voice-circle" id="voiceBtn">\u{1F3A4}</div>
      <div class="voice-hint" id="voiceHint">${hasSpeech ? 'Tap to speak' : 'Speech not supported'}</div>
      <div class="voice-transcript" id="voiceTranscript"></div>
    </div>
  `;

  if (!hasSpeech) return;

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const recognition = new SpeechRecognition();
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.lang = 'en-US';

  const btn = document.getElementById('voiceBtn');
  const hint = document.getElementById('voiceHint');
  const transcript = document.getElementById('voiceTranscript');
  let listening = false;

  btn.addEventListener('click', () => {
    if (listening) {
      recognition.stop();
      return;
    }
    listening = true;
    btn.classList.add('listening');
    hint.textContent = 'Listening...';
    transcript.textContent = '';
    recognition.start();
  });

  recognition.onresult = (event) => {
    let text = '';
    for (let i = event.resultIndex; i < event.results.length; i++) {
      text += event.results[i][0].transcript;
    }
    transcript.textContent = text;
  };

  recognition.onend = () => {
    listening = false;
    btn.classList.remove('listening');
    hint.textContent = 'Tap to speak';
  };

  recognition.onerror = (event) => {
    listening = false;
    btn.classList.remove('listening');
    hint.textContent = 'Tap to speak';
    if (event.error !== 'no-speech') {
      transcript.textContent = `Error: ${event.error}`;
    }
  };
}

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

  // Epic free games — every hour (freebies rotate weekly, hourly is plenty)
  if (hasWidget('epic')) updateIntervals.push(setInterval(fetchEpicGames, 3600000));

  // Uptime — every 10 seconds
  updateIntervals.push(setInterval(() => {
    const mins = Math.floor((Date.now() - startTime) / 60000);
    const display = mins < 60 ? `${mins}m` : `${Math.floor(mins/60)}h ${mins%60}m`;
    const el = document.getElementById('uptimeDisplay');
    if (el) el.textContent = `Uptime: ${display}`;
  }, 10000));

  // Greeting — refresh once a minute so it rolls from morning → afternoon → evening
  updateIntervals.push(setInterval(setGreeting, 60000));
}

// ═══════════════════════════════════════════
//  Greeting
// ═══════════════════════════════════════════

function setGreeting() {
  const h = new Date().getHours();
  let g = 'Good evening';
  if (h < 12) g = 'Good morning';
  else if (h < 17) g = 'Good afternoon';
  document.getElementById('greeting').textContent = g;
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

function loadTheme() {
  const saved = _storage('get', 'nestpi-theme');
  if (saved && THEME_CYCLE.includes(saved)) {
    document.documentElement.setAttribute('data-theme', saved);
  }
  updateThemeBtn();
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') || 'dark';
  const idx = THEME_CYCLE.indexOf(current);
  const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
  document.documentElement.setAttribute('data-theme', next);
  _storage('set', 'nestpi-theme', next);
  updateThemeBtn();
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
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    dateEl.textContent = `${days[now.getDay()]} · ${months[now.getMonth()]} ${now.getDate()}, ${now.getFullYear()}`;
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
//  Initialize
// ═══════════════════════════════════════════

// Synchronous init — uses server-embedded data, no fetch needed
try {
  loadTheme();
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
