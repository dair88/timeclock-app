// Backyard Structures Time Clock — offline-first PWA
// Punches queue in localStorage and sync to the Apps Script API when online.
// A punch's identity is its tap-time timestamp (ms) + type; the server dedupes on that.

const LS = {
  settings: 'bys-tc-settings',   // {apiUrl, token}
  pending: 'bys-tc-pending',     // [{ms, type}]
  server: 'bys-tc-server'        // {clockedIn, last, recent:[{ms,type}]} last known from API
};

const $ = id => document.getElementById(id);
const load = (k, fb) => { try { return JSON.parse(localStorage.getItem(k)) ?? fb; } catch { return fb; } };
const save = (k, v) => localStorage.setItem(k, JSON.stringify(v));

let settings = load(LS.settings, { apiUrl: '', token: '' });
let pending = load(LS.pending, []);
let server = load(LS.server, { clockedIn: false, last: null, recent: [] });
let syncing = false;

// ---- state ----
// All known punches = server recent + pending queue, deduped, sorted.
function allPunches() {
  const seen = new Set();
  const out = [];
  [...(server.recent || []), ...pending].forEach(p => {
    const key = p.ms + '|' + p.type;
    if (!seen.has(key)) { seen.add(key); out.push(p); }
  });
  // server.last may predate the recent window (e.g. clocked in days ago)
  if (server.last && !seen.has(server.last.ms + '|' + server.last.type)) out.unshift(server.last);
  return out.sort((a, b) => a.ms - b.ms);
}

function lastPunch() {
  const all = allPunches();
  return all.length ? all[all.length - 1] : null;
}

function isClockedIn() {
  const last = lastPunch();
  return !!(last && last.type === 'IN');
}

// ---- UI ----
function fmtTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function fmtDur(ms) {
  const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return h + 'h ' + String(m).padStart(2, '0') + 'm';
}

function render() {
  const btn = $('punchBtn');
  const configured = settings.apiUrl && settings.token;
  const clockedIn = isClockedIn();
  const last = lastPunch();

  btn.disabled = !configured;
  btn.textContent = configured ? (clockedIn ? 'CLOCK OUT' : 'CLOCK IN') : 'SET UP';
  btn.classList.toggle('out', clockedIn);

  $('stateLabel').textContent = !configured ? 'Open settings to connect'
    : clockedIn ? 'You are clocked IN' : 'You are clocked OUT';

  if (clockedIn && last) {
    const d = new Date(last.ms);
    const sameDay = d.toDateString() === new Date().toDateString();
    $('sinceLabel').textContent = 'since ' + (sameDay ? '' : d.toLocaleDateString() + ' ') + fmtTime(last.ms) +
      ' (' + fmtDur(Date.now() - last.ms) + ')';
  } else {
    $('sinceLabel').textContent = '';
  }

  // network / queue pill
  const pill = $('netStatus');
  pill.classList.remove('offline', 'pending');
  if (!navigator.onLine) {
    pill.classList.add('offline');
    pill.textContent = 'Offline — ' + pending.length + ' punch' + (pending.length === 1 ? '' : 'es') + ' queued';
  } else if (pending.length) {
    pill.classList.add('pending');
    pill.textContent = pending.length + ' punch' + (pending.length === 1 ? '' : 'es') + ' waiting to sync';
  } else {
    pill.textContent = 'Synced';
  }

  // today card
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const today = allPunches().filter(p => p.ms >= start.getTime());
  const list = $('todayList');
  list.innerHTML = '';
  const pendingKeys = new Set(pending.map(p => p.ms + '|' + p.type));
  today.forEach(p => {
    const li = document.createElement('li');
    const cls = p.type === 'IN' ? 'in' : 'out';
    const queued = pendingKeys.has(p.ms + '|' + p.type) ? ' <span class="queued">queued</span>' : '';
    li.innerHTML = '<span class="' + cls + '">' + p.type + '</span><span>' + fmtTime(p.ms) + queued + '</span>';
    list.appendChild(li);
  });

  // today's hours: sum IN→OUT pairs; open IN counts to now
  let msWorked = 0, openIn = null;
  today.forEach(p => {
    if (p.type === 'IN') openIn = p.ms;
    else if (p.type === 'OUT' && openIn != null) { msWorked += p.ms - openIn; openIn = null; }
  });
  // clocked in from before midnight
  if (openIn == null && clockedIn && last && last.ms < start.getTime()) openIn = start.getTime();
  if (openIn != null) msWorked += Date.now() - openIn;
  $('todayHours').textContent = (msWorked / 3600000).toFixed(1) + ' hrs';
}

// ---- punching ----
$('punchBtn').addEventListener('click', () => {
  if (!settings.apiUrl || !settings.token) { openSettings(); return; }
  const type = isClockedIn() ? 'OUT' : 'IN';
  pending.push({ ms: Date.now(), type });
  save(LS.pending, pending);
  render();
  sync();
});

// ---- sync ----
async function api(params, postBody) {
  const url = settings.apiUrl + (postBody ? '' : ('?' + new URLSearchParams({ ...params, token: settings.token })));
  const res = postBody
    ? await fetch(settings.apiUrl, { method: 'POST', body: JSON.stringify({ ...postBody, token: settings.token }) })
    : await fetch(url);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'API error');
  return data;
}

async function sync() {
  if (syncing || !navigator.onLine || !settings.apiUrl || !settings.token) return;
  syncing = true;
  try {
    if (pending.length) {
      const batch = pending.slice();
      await api(null, { action: 'punch', punches: batch });
      // remove exactly what we sent (a tap during the request stays queued)
      const sent = new Set(batch.map(p => p.ms + '|' + p.type));
      pending = pending.filter(p => !sent.has(p.ms + '|' + p.type));
      save(LS.pending, pending);
    }
    const status = await api({ action: 'status' });
    server = { clockedIn: status.clockedIn, last: status.last, recent: status.recent || [] };
    save(LS.server, server);
  } catch (e) {
    console.warn('sync failed:', e.message);
  } finally {
    syncing = false;
    render();
  }
}

// ---- settings ----
function openSettings() {
  $('apiUrl').value = settings.apiUrl;
  $('apiToken').value = settings.token;
  $('testResult').textContent = '';
  $('settings').classList.add('open');
}
$('settingsBtn').addEventListener('click', openSettings);
$('settings').addEventListener('click', e => { if (e.target === $('settings')) $('settings').classList.remove('open'); });

$('saveBtn').addEventListener('click', () => {
  settings = { apiUrl: $('apiUrl').value.trim(), token: $('apiToken').value.trim() };
  save(LS.settings, settings);
  $('settings').classList.remove('open');
  render();
  sync();
});

$('testBtn').addEventListener('click', async () => {
  const tmp = { apiUrl: $('apiUrl').value.trim(), token: $('apiToken').value.trim() };
  $('testResult').textContent = 'Testing…';
  try {
    const res = await fetch(tmp.apiUrl + '?' + new URLSearchParams({ action: 'ping', token: tmp.token }));
    const data = await res.json();
    $('testResult').textContent = data.ok ? '✓ Connected' : '✗ ' + (data.error || 'failed');
  } catch (e) {
    $('testResult').textContent = '✗ ' + e.message;
  }
});

// ---- lifecycle ----
window.addEventListener('online', () => { render(); sync(); });
window.addEventListener('offline', render);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { render(); sync(); } });
setInterval(render, 30000); // keep the "since" timer fresh

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');

render();
sync();
