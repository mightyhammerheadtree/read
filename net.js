// Network layer: routes requests through browser fetch, then optional browser
// tunnels. Direct browser fetch remains CORS-limited; tunnel transports use
// libcurl.js for TLS/HTTP and retry on access-denied / relay-level errors.
//
//   direct  – browser fetch (only works for CORS-enabled origins)
//   pulsar  – WebRTC DataChannel TCP tunnel
//   wisp    – Wisp WebSocket relay
//
// libcurl.js (vendor/, LGPL-3.0) provides the TLS/HTTP stack for the two
// tunnel backends; its transport is either the built-in wisp client or our
// Pulsar DataChannel adapter.

import { PulsarTunnel, DEFAULT_SERVER } from './pulsar.js';

export const Net = {
  backend: 'auto',            // 'auto' | 'direct' | 'pulsar' | 'wisp'
  pulsarHost: DEFAULT_SERVER,
  pulsarPort: 4393,
  wispUrl: 'wss://truffled.lol/wisp/',

  _libcurl: null,             // loaded module
  _libcurlPromise: null,      // deduplicates concurrent WASM initialization
  _session: null,             // libcurl HTTPSession for the active tunnel
  _sessionBackend: null,      // which backend the session is bound to
  _tunnelQueue: Promise.resolve(),
  _tunnel: null,              // PulsarTunnel
  _sticky: new Map(),         // host -> backend that worked recently
  _imgCache: new Map(),       // url -> blobUrl (bounded)
  _imgInflight: new Map(),    // url -> shared image request
  _testErrors: {},
  onStatus: null,             // callback(status snapshot) for the UI
};

const HONEST_UA_HOSTS = ['mangadex.org', 'mangadex.network']; // MangaDex challenges fake browser UAs
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APP_UA = 'b-manga/1.0 (static manga reader)';

function defaultUA(url) {
  try {
    const h = new URL(url).hostname;
    if (HONEST_UA_HOSTS.some(d => h === d || h.endsWith('.' + d))) return APP_UA;
  } catch (_) {}
  return BROWSER_UA;
}

function normalizeHeaders(headers, url) {
  const h = Object.assign({}, headers || {});
  if (!h['User-Agent'] && !h['user-agent']) h['User-Agent'] = defaultUA(url);
  return h;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return url; }
}

// These source/image hosts either reject browser origins or omit CORS headers.
// Avoid the doomed native fetch (and its noisy console CORS error) and start on
// the proxy transports directly.
const TUNNEL_ONLY_HOSTS = [
  // Page HTML and image CDNs known to reject cross-origin browser reads.
  // Metadata/search APIs are intentionally omitted: try them directly first.
  'uploads.mangadex.org', 'mangadex.network',
  'weebcentral.com', 'fanfox.net', 'mangafox.me',
];
function isTunnelOnly(url) {
  const host = hostOf(url);
  return TUNNEL_ONLY_HOSTS.some(domain => host === domain || host.endsWith('.' + domain));
}

// -- backend ordering & sticky success ----------------------------------------

function backendChain(url, explicit) {
  if (explicit && explicit !== 'auto') return [explicit];
  const base = ['direct', 'pulsar', 'wisp'];
  const chain = [];
  const s = Net._sticky.get(hostOf(url));
  if (s && base.includes(s)) chain.push(s);
  for (const b of base) if (!chain.includes(b)) chain.push(b);
  return chain;
}

function markSuccess(backend, url) {
  if (backend === 'auto' || !backend) return;
  const prev = Net._sticky.get(hostOf(url));
  if (prev !== backend) {
    Net._sticky.set(hostOf(url), backend);
    emit();
  }
}

function emit() { if (Net.onStatus) try { Net.onStatus(status()); } catch (_) {} }

export function status() {
  return {
    backend: Net.backend,
    active: Object.fromEntries(Net._sticky),
    tunnel: Net._tunnel && Net._tunnel.alive ? 'up' : (Net._tunnel ? 'down' : 'idle'),
    wisp: Net._sessionBackend === 'wisp' ? 'bound' : 'unknown',
  };
}

// -- direct backend ------------------------------------------------------------

async function directFetch(url, opts) {
  // Browsers on HTTPS block HTTP subresource fetches before CORS fallback can run.
  // Skip native fetch so HTTP-only cover/image hosts go straight to a tunnel.
  if (location.protocol === 'https:' && /^http:\/\//i.test(url)) throw new Error('insecure URL requires tunnel transport');
  const headers = normalizeHeaders(opts.headers, url);
  const res = await fetch(url, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
    signal: opts.timeout ? AbortSignal.timeout(opts.timeout) : undefined,
    redirect: 'follow',
  });
  return res;
}

// Non-retryable upstream response. Retryable source blocks are explicitly
// marked non-final by the response validators below.
class FinalError extends Error {
  constructor(msg) { super(msg); this.final = true; }
}

// -- tunnel backends (libcurl.js) ----------------------------------------------

async function loadLibcurl() {
  if (Net._libcurl) return Net._libcurl;
  if (Net._libcurlPromise) return Net._libcurlPromise;
  Net._libcurlPromise = (async () => {
    const mod = await import('./vendor/libcurl.mjs');
    const lib = mod.libcurl || mod.default;
    // Several MangaDex requests can reach tunnel fallback at once. Initializing
    // the same WASM instance concurrently causes Emscripten assertion aborts.
    await lib.load_wasm(new URL('./vendor/libcurl.wasm', import.meta.url).href);
    Net._libcurl = lib;
    return lib;
  })();
  try { return await Net._libcurlPromise; }
  catch (error) { Net._libcurlPromise = null; throw error; }
}

async function tunnelFetchUnlocked(url, opts) {
  const lib = await loadLibcurl();
  const backend = opts._backend; // 'pulsar' | 'wisp'

  if (backend === 'pulsar') {
    // WebRTC can take ~30s to fail; don't retry the tunnel again for a while.
    if (Net._tunnelFailedAt && Date.now() - Net._tunnelFailedAt < 60000) {
      throw new Error('pulsar tunnel unavailable (cooling down)');
    }
    if (!Net._tunnel) Net._tunnel = new PulsarTunnel(Net.pulsarHost, Net.pulsarPort);
    const wasAlive = Net._tunnel.alive;
    try {
      await Net._tunnel.ensure();
      if (!wasAlive) emit();
    } catch (e) {
      Net._tunnelFailedAt = Date.now();
      emit();
      throw e;
    }
    if (Net._sessionBackend !== 'pulsar') {
      // libcurl.js constructs custom transports with `new`. Its socket factory
      // is an arrow function, so wrap it in a constructible function that
      // explicitly returns the WebSocket-shaped DataChannel adapter.
      const makeSocket = Net._tunnel.makeLibcurlTransport();
      lib.transport = function (url) { return makeSocket(url); };
      lib.set_websocket('wss://pulsar-tunnel.local/');
      Net._session = new lib.HTTPSession();
      Net._sessionBackend = 'pulsar';
    }
  } else { // wisp
    if (Net._sessionBackend !== 'wisp') {
      if (Net._tunnel) { Net._tunnel.close(); Net._tunnel = null; }
      lib.transport = 'wisp';
      lib.set_websocket(Net.wispUrl);
      Net._session = new lib.HTTPSession();
      Net._sessionBackend = 'wisp';
    }
  }

  const session = Net._session;
  const headers = normalizeHeaders(opts.headers, url);
  if (opts.referer) headers['Referer'] = opts.referer;
  const res = await session.fetch(url, {
    method: opts.method || 'GET',
    headers,
    body: opts.body,
    redirect: 'follow',
    signal: opts.timeout ? AbortSignal.timeout(opts.timeout) : undefined,
  });
  return res;
}

// libcurl uses a shared session/transport internally. Serialize tunnel requests
// so simultaneous MangaDex metadata calls cannot race transport/session state.
async function tunnelFetch(url, opts) {
  const previous = Net._tunnelQueue;
  let release;
  Net._tunnelQueue = new Promise(resolve => { release = resolve; });
  await previous;
  try { return await tunnelFetchUnlocked(url, opts); }
  finally { release(); }
}

// -- public request API ---------------------------------------------------------
// tryChain walks the backend chain; handle(res, backend) validates the response
// and throws to trigger failover to the next backend (e.g. a bot-challenge
// HTML page masquerading as a 200).

async function fetchVia(b, url, opts) {
  if (b === 'direct') return directFetch(url, opts);
  return tunnelFetch(url, Object.assign({ _backend: b }, opts));
}

async function tryChain(url, opts, handle) {
  const chain = backendChain(url, opts.backend || Net.backend);
  let lastErr = null;
  for (const b of chain) {
    if (b === 'direct' && (opts.noDirect || isTunnelOnly(url))) continue;
    try {
      const res = await fetchVia(b, url, opts);
      const out = await handle(res, b);
      markSuccess(b, url);
      return out;
    } catch (e) {
      lastErr = e;
      // the origin server itself rejected the request — do not try other backends
      if (e && e.final) throw e;
      // demote a sticky backend that stops delivering valid responses
      if (Net._sticky.get(hostOf(url)) === b) Net._sticky.delete(hostOf(url));
    }
  }
  throw lastErr || new Error('all network backends failed for ' + url);
}

const CHALLENGE_RE = /bot challenge|just a moment|cf-chl|cloudflare|attention required|pardon our interruption|checking your browser/i;
const isChallenge = (text) => CHALLENGE_RE.test((text || '').slice(0, 500));

export async function getJSON(url, opts = {}) {
  return tryChain(url, Object.assign({ timeout: 25000 }, opts), async (res, b) => {
    const text = await res.text();
    if (res.status >= 400) {
      const err = new FinalError('HTTP ' + res.status + ' via ' + b + ': ' + text.slice(0, 120));
      // These responses commonly indicate a source blocking the current route.
      // Try another transport before surfacing them to the reader.
      if (res.status === 403 || res.status === 407 || res.status === 408 || res.status === 429 || res.status >= 500 || isChallenge(text)) err.final = false;
      throw err;
    }
    try { return JSON.parse(text); }
    catch (_) {
      const err = new FinalError('bad JSON via ' + b + ' (' + res.status + '): ' + text.slice(0, 80));
      // a bot-challenge response is a transport-level problem — try the next
      // backend; a real 4xx/5xx from the API itself is final
      if (res.status < 400 || isChallenge(text)) err.final = false;
      throw err;
    }
  });
}

export async function getText(url, opts = {}) {
  return tryChain(url, Object.assign({ timeout: 25000 }, opts), async (res, b) => {
    const text = await res.text();
    if (res.status >= 400) {
      const err = new FinalError('HTTP ' + res.status + ' via ' + b);
      if (res.status === 403 || res.status === 407 || res.status === 408 || res.status === 429 || res.status >= 500 || isChallenge(text)) err.final = false;
      throw err;
    }
    return text;
  });
}

export async function getDOM(url, opts = {}) {
  const text = await getText(url, opts);
  return new DOMParser().parseFromString(text, 'text/html');
}

// Fetch an image through the active backend and return a blob: URL.
export async function loadImage(url, referer) {
  if (Net._imgCache.has(url)) {
    const cached = Net._imgCache.get(url);
    Net._imgCache.delete(url);
    Net._imgCache.set(url, cached);
    return cached;
  }
  if (Net._imgInflight.has(url)) return Net._imgInflight.get(url);
  const request = tryChain(url, { referer, timeout: 60000 }, async (res, b) => {
    if (res.status >= 400) {
      const err = new FinalError('HTTP ' + res.status + ' loading image via ' + b);
      if (res.status === 403 || res.status === 407 || res.status === 408 || res.status === 429 || res.status >= 500) err.final = false;
      throw err;
    }
    const ct = res.headers && res.headers.get ? (res.headers.get('content-type') || '') : '';
    if (ct && !ct.startsWith('image') && !ct.startsWith('application/octet-stream')) throw new Error('not an image via ' + b + ' (' + ct + ')');
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 100) throw new Error('suspiciously small image via ' + b);
    return URL.createObjectURL(new Blob([buf], { type: ct.startsWith('image') ? ct : 'image/jpeg' }));
  });
  Net._imgInflight.set(url, request);
  try {
    const blobUrl = await request;
    Net._imgCache.set(url, blobUrl);
    while (Net._imgCache.size > 120) {
      const first = Net._imgCache.keys().next().value;
      URL.revokeObjectURL(Net._imgCache.get(first));
      Net._imgCache.delete(first);
    }
    return blobUrl;
  } finally {
    Net._imgInflight.delete(url);
  }
}

// Reconfigure at runtime (Settings view).
export function configure(cfg = {}) {
  if (cfg.backend && Net.backend !== cfg.backend) {
    Net.backend = cfg.backend === 'server' ? 'auto' : cfg.backend;
    Net._sticky.clear();
  }
  if (cfg.pulsarHost) Net.pulsarHost = cfg.pulsarHost;
  if (cfg.pulsarPort) Net.pulsarPort = cfg.pulsarPort;
  if (cfg.wispUrl) Net.wispUrl = cfg.wispUrl;
  if (cfg.resetTunnel) {
    if (Net._tunnel) { Net._tunnel.close(); Net._tunnel = null; }
    Net._session = null;
    Net._sessionBackend = null;
    // Keep the initialized WASM module alive; re-loading Emscripten WASM can
    // assert. A new HTTPSession is sufficient after transport reconfiguration.
    Net._tunnelFailedAt = 0;
  }
  emit();
}

// Preload the tunnel (called when the user picks pulsar/wisp explicitly).
export async function warmup(backend) {
  if (backend === 'pulsar' || backend === 'wisp') {
    try {
      const res = await tunnelFetch('https://example.com/', { _backend: backend, method: 'GET', timeout: 20000 });
      if (res.status >= 500) throw new Error('relay test returned HTTP ' + res.status);
      delete Net._testErrors[backend];
      emit();
      return true;
    } catch (e) {
      Net._testErrors[backend] = e && e.message ? e.message : String(e);
      emit();
      return false;
    }
  }
  return true;
}

export default { getJSON, getText, getDOM, loadImage, configure, warmup, status };
