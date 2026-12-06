/* EMA Radar: 100 EMA touch alerts for Binance spot. No server, no dependencies. */
(function () {
'use strict';

/* ------------------------------------------------------------------ */
/* Engine (pure, no DOM)                                               */
/* ------------------------------------------------------------------ */

const EMA_LEN = 100;
const K = 2 / (EMA_LEN + 1);
const KLINE_LIMIT = 400;
const DAY = 86400e3;
const TFS = [
  ['1m', 60e3], ['3m', 180e3], ['5m', 300e3], ['15m', 900e3], ['30m', 1800e3],
  ['1h', 3600e3], ['2h', 7200e3], ['4h', 14400e3], ['6h', 21600e3], ['8h', 28800e3],
  ['12h', 43200e3], ['1d', DAY], ['3d', 3 * DAY], ['1w', 7 * DAY], ['1M', 31 * DAY],
].map(([id, ms]) => ({ id, ms }));
const TF_MS = Object.fromEntries(TFS.map((t) => [t.id, t.ms]));
const QUOTES = ['USDT', 'USDC', 'FDUSD', 'BTC', 'ETH', 'BNB'];
const STABLE_BASES = new Set([
  'USDC', 'FDUSD', 'TUSD', 'USDP', 'BUSD', 'DAI', 'AEUR', 'EUR', 'GBP', 'TRY', 'BRL', 'ARS',
  'UAH', 'PLN', 'RON', 'CZK', 'MXN', 'JPY', 'AUD', 'NGN', 'ZAR', 'COP', 'IDR', 'USD1', 'XUSD',
  'USDE', 'RLUSD', 'USDS', 'UST', 'USTC',
]);

function emaFromCloses(closes, len = EMA_LEN) {
  if (closes.length < len) return null;
  const k = 2 / (len + 1);
  let ema = 0;
  for (let i = 0; i < len; i++) ema += closes[i];
  ema /= len;
  for (let i = len; i < closes.length; i++) ema = closes[i] * k + ema * (1 - k);
  return ema;
}

function liveEma(emaClosed, close) {
  return close * K + emaClosed * (1 - K);
}

function isTouch(low, high, ema) {
  return low <= ema && ema <= high;
}

function splitSymbol(sym, quotes) {
  const order = quotes.slice().sort((a, b) => b.length - a.length);
  for (const q of order) {
    if (sym.length > q.length && sym.endsWith(q)) return { base: sym.slice(0, -q.length), quote: q };
  }
  return null;
}

function fmtPrice(p) {
  if (!isFinite(p)) return '-';
  const a = Math.abs(p);
  const d = a >= 1000 ? 2 : a >= 1 ? 4 : a >= 0.01 ? 5 : 8;
  return p.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}

function fmtVol(v) {
  if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(0) + 'K';
  return v.toFixed(0);
}

function newState(sym, tf) {
  return {
    key: sym + '|' + tf, sym, tf, ms: TF_MS[tf],
    status: 'loading', ready: false, subscribed: false, queued: false, tries: 0,
    emaClosed: 0, cur: null, alertedT: null,
    ema: 0, price: 0, dist: 0, touching: false,
  };
}

/* Evaluates the forming candle. Returns true only for the first touch of a candle. */
function evaluate(st) {
  const cur = st.cur;
  const ema = liveEma(st.emaClosed, cur.c);
  st.ema = ema;
  st.price = cur.c;
  st.dist = ((cur.c - ema) / ema) * 100;
  st.touching = isTouch(cur.l, cur.h, ema);
  if (st.touching && st.alertedT !== cur.t) {
    st.alertedT = cur.t;
    return true;
  }
  return false;
}

/* data = Binance klines array. The last row is the forming candle. */
function buildState(st, data) {
  const closes = [];
  for (let i = 0; i < data.length - 1; i++) closes.push(+data[i][4]);
  const ema = emaFromCloses(closes);
  const last = data[data.length - 1];
  if (ema === null || !last) {
    st.status = 'na';
    st.ready = false;
    return false;
  }
  st.emaClosed = ema;
  st.cur = { t: last[0], o: +last[1], h: +last[2], l: +last[3], c: +last[4] };
  st.status = 'ready';
  st.ready = true;
  evaluate(st); // marks an already touching candle as seen, so start-up stays quiet
  return true;
}

/* c = {t,o,h,l,c} from the kline stream. Returns 'touch' | 'ok' | 'gap' | 'stale'. */
function applyCandle(st, c) {
  const cur = st.cur;
  if (c.t < cur.t) return 'stale';
  if (c.t > cur.t) {
    if (c.t - cur.t > st.ms * 1.5) return 'gap';
    st.emaClosed = st.emaClosed * (1 - K) + cur.c * K;
    st.cur = { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c };
  } else {
    cur.h = c.h;
    cur.l = c.l;
    cur.c = c.c;
  }
  return evaluate(st) ? 'touch' : 'ok';
}

const engine = {
  EMA_LEN, K, TFS, TF_MS, QUOTES, emaFromCloses, liveEma, isTouch, splitSymbol,
  fmtPrice, fmtVol, newState, buildState, evaluate, applyCandle,
};
if (typeof module !== 'undefined' && module.exports) module.exports = engine;
if (typeof document === 'undefined') return;

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

function lsGet(k, d) {
  try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (_) { return d; }
}
function lsSet(k, v) {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* storage may be blocked */ }
}

const settings = Object.assign(
  { tfs: ['15m'], quotes: ['USDT'], deselected: [], sound: true, vibrate: true, wake: true, running: false },
  lsGet('emaradar.settings', {})
);
settings.tfs = TFS.map((t) => t.id).filter((id) => settings.tfs.includes(id));
if (!settings.tfs.length) settings.tfs = ['15m'];
settings.quotes = QUOTES.filter((q) => settings.quotes.includes(q));
if (!settings.quotes.length) settings.quotes = ['USDT'];
const deselected = new Set(settings.deselected);
let alerts = lsGet('emaradar.alerts', []);
let unread = 0;
let currentTab = 'coins';

function saveSettings() { settings.deselected = Array.from(deselected); lsSet('emaradar.settings', settings); }
function saveAlerts() { lsSet('emaradar.alerts', alerts); }

let running = false;
let statusMsg = '';
let allTickers = [];
let tickersAt = 0;
let coins = [];
let coinBySym = new Map();
let coinsStatus = 'idle';
let onlySelected = false;
const states = new Map();
const dirty = new Set();
const rowEls = new Map();
const MAX_ROWS = 600;

/* ---------- Binance REST ---------- */

const REST_BASES = [
  'https://api.binance.com', 'https://api1.binance.com', 'https://api2.binance.com',
  'https://data-api.binance.vision',
];
let restIdx = 0;

async function apiGet(path) {
  let lastErr = new Error('network');
  for (let n = 0; n < REST_BASES.length; n++) {
    const i = (restIdx + n) % REST_BASES.length;
    try {
      const r = await fetch(REST_BASES[i] + path);
      if (r.status === 429 || r.status === 418) {
        const e = new Error('rate limited');
        e.rate = Number(r.headers.get('retry-after')) || 10;
        throw e;
      }
      if (!r.ok) { lastErr = new Error('HTTP ' + r.status); continue; }
      restIdx = i;
      return await r.json();
    } catch (e) {
      if (e.rate) throw e;
      lastErr = e;
    }
  }
  throw lastErr;
}

/* ---------- Coin list ---------- */

let coinsPromise = null;
function loadCoins() {
  if (coinsPromise) return coinsPromise;
  coinsStatus = 'loading';
  renderCoinsMeta();
  coinsPromise = (async () => {
    try {
      const t = await apiGet('/api/v3/ticker/24hr?type=MINI');
      allTickers = t.map((x) => ({ sym: x.symbol, vol: +x.quoteVolume, price: +x.lastPrice, cnt: +x.count }));
      tickersAt = Date.now();
      coinsStatus = 'ok';
    } catch (e) {
      coinsStatus = 'error';
    }
    coinsPromise = null;
    rebuildUniverse();
  })();
  return coinsPromise;
}

function rebuildUniverse() {
  const px = {};
  for (const t of allTickers) {
    if (t.sym === 'BTCUSDT') px.BTC = t.price;
    else if (t.sym === 'ETHUSDT') px.ETH = t.price;
    else if (t.sym === 'BNBUSDT') px.BNB = t.price;
  }
  const out = [];
  for (const t of allTickers) {
    if (!(t.vol > 0) || !(t.cnt > 0)) continue;
    const p = splitSymbol(t.sym, settings.quotes);
    if (!p || STABLE_BASES.has(p.base)) continue;
    out.push({ sym: t.sym, base: p.base, quote: p.quote, price: t.price, usd: t.vol * (px[p.quote] || 1) });
  }
  out.sort((a, b) => b.usd - a.usd);
  coins = out;
  coinBySym = new Map(out.map((c) => [c.sym, c]));
  renderCoinList();
  renderCoinsMeta();
  renderEstimate();
  if (running) scheduleReconcile();
}

function selectedCount() {
  let n = 0;
  for (const c of coins) if (!deselected.has(c.sym)) n++;
  return n;
}

/* ---------- Kline loading ---------- */

const loadQueue = [];
let activeLoads = 0;
let pausedUntil = 0;
const CONCURRENCY = 6;

function queueLoad(key) {
  const st = states.get(key);
  if (!st || st.queued) return;
  st.queued = true;
  loadQueue.push(key);
  pump();
}

function pump() {
  if (!running) return;
  const wait = pausedUntil - Date.now();
  if (wait > 0) { setTimeout(pump, wait + 50); return; }
  while (activeLoads < CONCURRENCY && loadQueue.length) {
    const key = loadQueue.shift();
    const st = states.get(key);
    if (!st) continue;
    st.queued = false;
    activeLoads++;
    loadKey(key).finally(() => { activeLoads--; pump(); });
  }
}

async function loadKey(key) {
  const st = states.get(key);
  if (!st) return;
  try {
    const data = await apiGet(`/api/v3/klines?symbol=${st.sym}&interval=${st.tf}&limit=${KLINE_LIMIT}`);
    if (!running || states.get(key) !== st) return;
    st.tries = 0;
    if (buildState(st, data) && !st.subscribed) {
      st.subscribed = true;
      addStream(streamName(st));
    }
  } catch (e) {
    if (!running || states.get(key) !== st) return;
    if (e.rate) {
      pausedUntil = Date.now() + e.rate * 1000;
      st.queued = true;
      loadQueue.unshift(key);
    } else if (++st.tries < 3) {
      setTimeout(() => { if (running && states.get(key) === st) queueLoad(key); }, 1500 * st.tries);
    } else {
      st.status = 'error';
    }
  }
  dirty.add(st.sym);
}

/* ---------- Binance WebSocket (sharded) ---------- */

const WS_HOSTS = [
  'wss://stream.binance.com:9443/ws', 'wss://stream.binance.com:443/ws',
  'wss://data-stream.binance.vision/ws',
];
const SHARD_MAX = 250;
const shards = [];
let wsId = 1;

function streamName(st) { return st.sym.toLowerCase() + '@kline_' + st.tf; }

function newShard() {
  const s = {
    ws: null, names: new Set(), open: false, hostIdx: 0, retries: 0, timer: null, flushTimer: null,
    pendingSub: [], pendingUnsub: [], closing: false,
  };
  shards.push(s);
  connectShard(s);
  return s;
}

function connectShard(s) {
  if (!running || s.closing) return;
  clearTimeout(s.timer);
  let ws;
  try { ws = new WebSocket(WS_HOSTS[s.hostIdx % WS_HOSTS.length]); } catch (_) { scheduleReconnect(s); return; }
  s.ws = ws;
  ws.onopen = () => {
    s.open = true;
    s.retries = 0;
    s.pendingSub = Array.from(s.names);
    s.pendingUnsub = [];
    scheduleFlush(s);
    updateStatus();
  };
  ws.onmessage = (ev) => onSocketMessage(ev.data);
  ws.onclose = () => {
    if (s.ws !== ws) return;
    s.open = false;
    updateStatus();
    scheduleReconnect(s);
  };
  ws.onerror = () => { try { ws.close(); } catch (_) { /* already closed */ } };
}

function scheduleReconnect(s) {
  if (!running || s.closing) return;
  clearTimeout(s.timer);
  s.retries++;
  if (s.retries > 2) s.hostIdx++;
  s.timer = setTimeout(() => connectShard(s), Math.min(30000, 1000 * 2 ** Math.min(s.retries, 5)));
}

/* Binance allows 5 incoming messages per second, so subscriptions go out in batches. */
function scheduleFlush(s) {
  if (s.flushTimer) return;
  s.flushTimer = setTimeout(() => { s.flushTimer = null; flushShard(s); }, 500);
}

function flushShard(s) {
  if (!s.open || !s.ws || s.ws.readyState !== 1) return;
  if (s.pendingUnsub.length) wsSend(s, 'UNSUBSCRIBE', s.pendingUnsub.splice(0, 100));
  if (s.pendingSub.length) wsSend(s, 'SUBSCRIBE', s.pendingSub.splice(0, 100));
  if (s.pendingSub.length || s.pendingUnsub.length) scheduleFlush(s);
}

function wsSend(s, method, params) {
  try { s.ws.send(JSON.stringify({ method, params, id: wsId++ })); } catch (_) { /* socket closing */ }
}

function addStream(name) {
  const s = shards.find((x) => x.names.size < SHARD_MAX) || newShard();
  s.names.add(name);
  if (s.open) { s.pendingSub.push(name); scheduleFlush(s); }
}

function removeStream(name) {
  for (const s of shards) {
    if (!s.names.delete(name)) continue;
    if (s.open) { s.pendingUnsub.push(name); scheduleFlush(s); }
    return;
  }
}

function onSocketMessage(data) {
  let m;
  try { m = JSON.parse(data); } catch (_) { return; }
  if (m.e !== 'kline' || !m.k) return;
  const st = states.get(m.s + '|' + m.k.i);
  if (!st || !st.ready) return;
  const k = m.k;
  const res = applyCandle(st, { t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c });
  if (res === 'touch') fireAlert(st);
  else if (res === 'gap') { st.ready = false; st.status = 'loading'; st.tries = 0; queueLoad(st.key); }
  dirty.add(st.sym);
}

/* ---------- Monitoring ---------- */

let reconcileTimer = null;
function scheduleReconcile() {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(reconcile, 300);
}

function reconcile() {
  if (!running) return;
  const want = new Set();
  for (const c of coins) {
    if (deselected.has(c.sym)) continue;
    for (const tf of settings.tfs) want.add(c.sym + '|' + tf);
  }
  for (const key of Array.from(states.keys())) {
    if (want.has(key)) continue;
    const st = states.get(key);
    states.delete(key);
    if (st.subscribed) removeStream(streamName(st));
    dirty.add(st.sym);
  }
  for (const key of want) {
    if (states.has(key)) continue;
    const i = key.lastIndexOf('|');
    states.set(key, newState(key.slice(0, i), key.slice(i + 1)));
    queueLoad(key);
  }
  repaintAllRows();
  updateStatus();
}

async function start(fromTap) {
  if (running) return;
  running = true;
  statusMsg = '';
  settings.running = true;
  saveSettings();
  unlockAudio();
  if (fromTap && 'Notification' in window && Notification.permission === 'default') {
    try { Promise.resolve(Notification.requestPermission()).then(updateNotifUI); } catch (_) { /* old browsers */ }
  }
  if (settings.wake) setWake(true);
  renderRunBtn();
  updateStatus();
  if (coinsStatus !== 'ok' || Date.now() - tickersAt > 10 * 60 * 1000) await loadCoins();
  if (!running) return;
  if (!coins.length) {
    stop();
    statusMsg = 'Could not load coins from Binance. Check your connection (some regions block Binance) and try again.';
    updateStatus();
    return;
  }
  reconcile();
}

function stop() {
  running = false;
  settings.running = false;
  saveSettings();
  clearTimeout(reconcileTimer);
  for (const s of shards) {
    s.closing = true;
    clearTimeout(s.timer);
    clearTimeout(s.flushTimer);
    try { if (s.ws) s.ws.close(); } catch (_) { /* already closed */ }
  }
  shards.length = 0;
  loadQueue.length = 0;
  states.clear();
  setWake(false);
  renderRunBtn();
  repaintAllRows();
  updateStatus();
}

/* ---------- Alerts ---------- */

let lastBeep = 0;
let audioCtx = null;

function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (_) { /* audio unavailable */ }
}

function beep() {
  if (!settings.sound || !audioCtx || Date.now() - lastBeep < 1500) return;
  lastBeep = Date.now();
  try {
    const t = audioCtx.currentTime;
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine';
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    o.connect(g);
    g.connect(audioCtx.destination);
    o.start(t);
    o.stop(t + 0.4);
  } catch (_) { /* ignore */ }
}

let notifyQueue = [];
let notifyTimer = null;

function fireAlert(st) {
  const c = coinBySym.get(st.sym);
  const a = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    t: Date.now(), sym: st.sym, tf: st.tf,
    base: c ? c.base : st.sym, quote: c ? c.quote : '',
    price: st.cur.c, ema: st.ema, side: st.cur.o > st.ema ? 'from above' : 'from below',
  };
  alerts.unshift(a);
  if (alerts.length > 300) alerts.length = 300;
  saveAlerts();
  if (currentTab !== 'alerts' || document.visibilityState !== 'visible') { unread++; updateBadge(); }
  renderAlertsSoon();
  beep();
  if (settings.vibrate && navigator.vibrate) navigator.vibrate([120, 60, 120]);
  notifyQueue.push(a);
  if (!notifyTimer) notifyTimer = setTimeout(flushNotify, 1500);
}

/* Many coins can touch at the same moment, so large bursts become one notification. */
function flushNotify() {
  notifyTimer = null;
  const q = notifyQueue;
  notifyQueue = [];
  if (!q.length) return;
  if (q.length <= 3) {
    for (const a of q) {
      showNotification(`${a.sym} touched EMA100 (${a.tf})`,
        `Price ${fmtPrice(a.price)} · EMA ${fmtPrice(a.ema)} · ${a.side}`, `${a.sym}-${a.tf}-${a.t}`);
    }
  } else {
    const names = q.slice(0, 5).map((a) => `${a.base} ${a.tf}`).join(', ');
    showNotification(`${q.length} coins touched EMA100`, names + (q.length > 5 ? ` +${q.length - 5} more` : ''),
      'batch-' + Date.now());
  }
}

async function showNotification(title, body, tag) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const opts = { body, tag, icon: 'icon-192.png', badge: 'icon-192.png', data: { open: 'alerts' } };
  if (settings.vibrate) opts.vibrate = [120, 60, 120];
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration() : null;
    if (reg) { await reg.showNotification(title, opts); return; }
  } catch (_) { /* fall through */ }
  try { new Notification(title, opts); } catch (_) { /* Android Chrome needs the service worker */ }
}

/* ---------- Wake lock ---------- */

let wakeLock = null;
async function setWake(on) {
  try {
    if (on && 'wakeLock' in navigator) {
      if (wakeLock) return;
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (_) { wakeLock = null; }
}

function reviveConnections() {
  if (!running) return;
  for (const s of shards) if (!s.open && (!s.ws || s.ws.readyState > 1)) connectShard(s);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (running && settings.wake) setWake(true);
  reviveConnections();
  if (currentTab === 'alerts') { unread = 0; updateBadge(); }
});
window.addEventListener('online', reviveConnections);

/* ---------- Rendering: header and status ---------- */

function renderRunBtn() {
  const b = $('#runBtn');
  b.textContent = running ? 'Stop' : 'Start';
  b.dataset.on = running ? 'true' : 'false';
}

function updateStatus() {
  const dot = $('#dot');
  let kind = 'idle';
  let text = 'Stopped. Tap Start to begin.';
  let pct = 0;
  if (!running && statusMsg) {
    kind = 'error';
    text = statusMsg;
  } else if (running) {
    let ready = 0, na = 0, err = 0, total = 0;
    for (const st of states.values()) {
      total++;
      if (st.status === 'ready') ready++;
      else if (st.status === 'na') na++;
      else if (st.status === 'error') err++;
    }
    const loading = total - ready - na - err;
    const open = shards.filter((s) => s.open).length;
    if (!total) {
      kind = coinsStatus === 'loading' ? 'busy' : 'idle';
      text = coinsStatus === 'loading' ? 'Loading coin list…' : 'No coins selected.';
    } else if (loading > 0) {
      kind = 'busy';
      text = `Loading history ${ready + na + err} of ${total}…`;
      pct = ((ready + na + err) / total) * 100;
    } else if (shards.length && open < shards.length) {
      kind = 'busy';
      text = 'Reconnecting to Binance…';
      pct = 100;
    } else {
      kind = 'live';
      text = `Live · ${ready} pairs watched`;
      if (na) text += ` · ${na} need more history`;
      if (err) text += ` · ${err} failed`;
      pct = 100;
    }
  }
  dot.dataset.kind = kind;
  $('#statusText').textContent = text;
  $('#barFill').style.width = pct + '%';
}

function updateBadge() {
  const b = $('#badge');
  b.hidden = unread <= 0;
  b.textContent = unread > 99 ? '99+' : String(unread);
}

/* ---------- Rendering: coins ---------- */

function renderCoinsMeta() {
  const meta = $('#coinsMeta');
  const err = $('#coinsError');
  err.hidden = !(coinsStatus === 'error' && !coins.length);
  if (coinsStatus === 'loading' && !coins.length) meta.textContent = 'Loading coin list from Binance…';
  else if (!coins.length) meta.textContent = coinsStatus === 'idle' ? 'Loading…' : '';
  else meta.textContent = `${selectedCount()} of ${coins.length} selected`;
}

function renderEstimate() {
  const streams = selectedCount() * settings.tfs.length;
  let text = `${selectedCount()} coins × ${settings.tfs.length} timeframe${settings.tfs.length > 1 ? 's' : ''} = ${streams} live streams.`;
  if (streams > 1500) text += ' That is a lot for a phone. Use fewer coins or timeframes if it feels slow.';
  $('#estimate').textContent = text;
}

function pillHtml(tf, text, cls) {
  return `<span class="pill ${cls}">${tf} ${text}</span>`;
}

function paintRow(sym) {
  const li = rowEls.get(sym);
  const c = coinBySym.get(sym);
  if (!li || !c) return;
  const on = !deselected.has(sym);
  li.setAttribute('aria-checked', on ? 'true' : 'false');
  let price = c.price;
  let html = '';
  if (on) {
    for (const tf of settings.tfs) {
      const st = states.get(sym + '|' + tf);
      if (!st) continue;
      if (st.status === 'ready') {
        price = st.price;
        const sign = st.dist >= 0 ? '+' : '';
        const cls = st.touching ? 'touch' : st.dist >= 0 ? 'up' : 'down';
        html += pillHtml(tf, st.touching ? 'TOUCH' : `${sign}${st.dist.toFixed(2)}%`, cls);
      } else if (st.status === 'na') html += pillHtml(tf, 'n/a', '');
      else if (st.status === 'error') html += pillHtml(tf, 'error', 'down');
      else html += pillHtml(tf, '…', '');
    }
  }
  $('.pills', li).innerHTML = html;
  $('small', li).textContent = `${fmtPrice(price)} · Vol ${fmtVol(c.usd)}`;
}

function makeRow(c) {
  const li = document.createElement('li');
  li.className = 'row';
  li.dataset.sym = c.sym;
  li.tabIndex = 0;
  li.setAttribute('role', 'checkbox');
  li.innerHTML = '<span class="chk" aria-hidden="true"></span><span class="name"><b></b><i></i><small></small></span><span class="pills"></span>';
  $('b', li).textContent = c.base;
  $('i', li).textContent = '/' + c.quote;
  rowEls.set(c.sym, li);
  paintRow(c.sym);
  return li;
}

function visibleCoins() {
  const q = $('#search').value.trim().toUpperCase();
  return coins.filter((c) => (!q || c.sym.includes(q)) && (!onlySelected || !deselected.has(c.sym)));
}

function renderCoinList() {
  const list = visibleCoins();
  rowEls.clear();
  const frag = document.createDocumentFragment();
  for (const c of list.slice(0, MAX_ROWS)) frag.appendChild(makeRow(c));
  $('#coinList').replaceChildren(frag);
  const more = $('#coinsMore');
  more.hidden = list.length <= MAX_ROWS;
  more.textContent = `Showing the first ${MAX_ROWS} of ${list.length}. Use search to find others.`;
  $('#coinsEmpty').hidden = list.length > 0 || coinsStatus === 'loading' || (coinsStatus === 'error' && !coins.length);
}

function repaintAllRows() {
  for (const sym of rowEls.keys()) paintRow(sym);
}

function toggleCoin(sym) {
  if (deselected.has(sym)) deselected.delete(sym);
  else deselected.add(sym);
  saveSettings();
  if (onlySelected && deselected.has(sym)) {
    const li = rowEls.get(sym);
    if (li) { li.remove(); rowEls.delete(sym); }
  } else paintRow(sym);
  renderCoinsMeta();
  renderEstimate();
  scheduleReconcile();
}

function bulkSelect(mode) {
  if (mode === 'top') {
    const keep = new Set(coins.slice(0, 50).map((c) => c.sym));
    deselected.clear();
    for (const c of coins) if (!keep.has(c.sym)) deselected.add(c.sym);
  } else {
    const shown = visibleCoins();
    for (const c of shown) {
      if (mode === 'all') deselected.delete(c.sym);
      else deselected.add(c.sym);
    }
  }
  saveSettings();
  renderCoinList();
  renderCoinsMeta();
  renderEstimate();
  scheduleReconcile();
}

/* ---------- Rendering: alerts ---------- */

let alertsTimer = null;
function renderAlertsSoon() {
  if (alertsTimer) return;
  alertsTimer = setTimeout(() => { alertsTimer = null; renderAlerts(); }, 400);
}

function renderAlerts() {
  const ul = $('#alertList');
  $('#alertsEmpty').hidden = alerts.length > 0;
  $('#clearAlerts').hidden = alerts.length === 0;
  ul.hidden = alerts.length === 0;
  const today = new Date().toDateString();
  const frag = document.createDocumentFragment();
  for (const a of alerts.slice(0, 100)) {
    const d = new Date(a.t);
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const when = d.toDateString() === today ? time : d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + time;
    const li = document.createElement('li');
    li.className = 'alert';
    li.innerHTML = '<div class="a-top"><b></b><span class="tf"></span><time></time></div><div class="a-mid"></div><a target="_blank" rel="noopener">Open on Binance</a>';
    $('b', li).textContent = a.base + (a.quote ? '/' + a.quote : '');
    $('.tf', li).textContent = a.tf;
    $('time', li).textContent = when;
    $('.a-mid', li).textContent = `Price ${fmtPrice(a.price)} · EMA ${fmtPrice(a.ema)} · ${a.side}`;
    const link = $('a', li);
    link.href = a.quote ? `https://www.binance.com/en/trade/${a.base}_${a.quote}?type=spot` : 'https://www.binance.com/';
    frag.appendChild(li);
  }
  ul.replaceChildren(frag);
}

/* ---------- Rendering: setup ---------- */

function renderChips() {
  for (const b of $$('#tfChips .chip')) b.setAttribute('aria-pressed', settings.tfs.includes(b.dataset.v) ? 'true' : 'false');
  for (const b of $$('#quoteChips .chip')) b.setAttribute('aria-pressed', settings.quotes.includes(b.dataset.v) ? 'true' : 'false');
}

function buildChips() {
  const tfWrap = $('#tfChips');
  for (const t of TFS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.dataset.v = t.id;
    b.textContent = t.id;
    tfWrap.appendChild(b);
  }
  const qWrap = $('#quoteChips');
  for (const q of QUOTES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.dataset.v = q;
    b.textContent = q;
    qWrap.appendChild(b);
  }
  tfWrap.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    const set = new Set(settings.tfs);
    if (set.has(b.dataset.v)) { if (set.size === 1) return; set.delete(b.dataset.v); } else set.add(b.dataset.v);
    settings.tfs = TFS.map((t) => t.id).filter((id) => set.has(id));
    saveSettings();
    renderChips();
    renderEstimate();
    repaintAllRows();
    scheduleReconcile();
  });
  qWrap.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    const set = new Set(settings.quotes);
    if (set.has(b.dataset.v)) { if (set.size === 1) return; set.delete(b.dataset.v); } else set.add(b.dataset.v);
    settings.quotes = QUOTES.filter((q) => set.has(q));
    saveSettings();
    renderChips();
    rebuildUniverse();
  });
  renderChips();
}

function updateNotifUI() {
  const el = $('#notifState');
  const enable = $('#enableNotif');
  const test = $('#testNotif');
  let text;
  let perm = 'unsupported';
  if ('Notification' in window) perm = Notification.permission;
  if (perm === 'unsupported') text = 'This browser has no notification support. Alerts will show in the app with sound and vibration.';
  else if (perm === 'granted') text = 'Notifications are on.';
  else if (perm === 'denied') text = 'Notifications are blocked. Allow them in the browser\'s site settings, then reopen the app.';
  else text = 'Notifications are off. Turn them on to get a phone alert for every touch.';
  if (location.protocol === 'file:' || (window.isSecureContext === false)) {
    text += ' Open the app from its https address, because notifications do not work from a local file.';
  }
  el.textContent = text;
  enable.hidden = perm !== 'default';
  test.hidden = perm !== 'granted';
}

function bindSwitch(id, key) {
  const el = $(id);
  el.checked = !!settings[key];
  el.addEventListener('change', () => {
    settings[key] = el.checked;
    saveSettings();
    if (key === 'wake' && running) setWake(el.checked);
  });
}

/* ---------- Tabs ---------- */

function showTab(name) {
  currentTab = name;
  for (const t of ['coins', 'alerts', 'setup']) $('#view-' + t).hidden = t !== name;
  for (const b of $$('.tabs button')) b.setAttribute('aria-current', b.dataset.tab === name ? 'page' : 'false');
  if (name === 'alerts') { unread = 0; updateBadge(); renderAlerts(); }
  try { history.replaceState(null, '', '#' + name); } catch (_) { /* ignore */ }
  window.scrollTo(0, 0);
}

/* ---------- Boot ---------- */

function init() {
  buildChips();
  bindSwitch('#optSound', 'sound');
  bindSwitch('#optVibrate', 'vibrate');
  bindSwitch('#optWake', 'wake');
  updateNotifUI();
  renderRunBtn();
  renderAlerts();
  renderEstimate();
  updateStatus();

  $('#runBtn').addEventListener('click', () => (running ? stop() : start(true)));
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  const list = $('#coinList');
  list.addEventListener('click', (e) => {
    const li = e.target.closest('.row');
    if (li) toggleCoin(li.dataset.sym);
  });
  list.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    const li = e.target.closest('.row');
    if (li) { e.preventDefault(); toggleCoin(li.dataset.sym); }
  });
  let searchTimer = null;
  $('#search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(renderCoinList, 150);
  });
  $('#selAll').addEventListener('click', () => bulkSelect('all'));
  $('#selNone').addEventListener('click', () => bulkSelect('none'));
  $('#selTop').addEventListener('click', () => bulkSelect('top'));
  for (const b of $$('#showSeg button')) {
    b.addEventListener('click', () => {
      onlySelected = b.dataset.v === 'selected';
      for (const x of $$('#showSeg button')) x.setAttribute('aria-pressed', x === b ? 'true' : 'false');
      renderCoinList();
    });
  }
  $('#retryCoins').addEventListener('click', () => { coinsStatus = 'idle'; loadCoins(); });
  $('#clearAlerts').addEventListener('click', () => { alerts = []; saveAlerts(); renderAlerts(); });

  $('#enableNotif').addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch (_) { /* ignore */ }
    updateNotifUI();
  });
  $('#testNotif').addEventListener('click', () => {
    unlockAudio();
    beep();
    if (settings.vibrate && navigator.vibrate) navigator.vibrate([120, 60, 120]);
    showNotification('BTCUSDT touched EMA100 (15m)', 'This is a test alert. Everything is working.', 'test-' + Date.now());
  });

  let deferredInstall = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    $('#installCard').hidden = false;
  });
  $('#installBtn').addEventListener('click', async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    try { await deferredInstall.userChoice; } catch (_) { /* ignore */ }
    deferredInstall = null;
    $('#installCard').hidden = true;
  });
  window.addEventListener('appinstalled', () => { $('#installCard').hidden = true; });

  document.addEventListener('pointerdown', unlockAudio, { once: true });

  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'open-alerts') showTab('alerts');
    });
  }

  setInterval(() => {
    if (dirty.size) {
      for (const sym of dirty) paintRow(sym);
      dirty.clear();
    }
    if (running) updateStatus();
  }, 500);

  const h = location.hash.replace('#', '');
  showTab(h === 'alerts' || h === 'setup' ? h : 'coins');
  loadCoins().then(() => { if (settings.running) start(false); });
}

init();
})();
