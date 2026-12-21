// Network layer: race isolated Pulsar and WISP tunnel transports in auto mode;
// selected relay modes fall back to the other relay. libcurl.js provides TLS/HTTP.
//
//   auto    – race Pulsar and WISP; use the first validated response
//   pulsar  – try Pulsar, then WISP
//   wisp    – try WISP, then Pulsar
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

  _libcurl: null,             // most recently loaded tunnel module
  _libcurlPromise: null,
  _libcurlByBackend: new Map(),
  _libcurlPromises: new Map(),
  _sessions: new Map(),
  _tunnelQueues: new Map(),
  _session: null,             // most recently used HTTPSession
  _sessionBackend: null,
  _tunnel: null,              // PulsarTunnel
  _sticky: new Map(),         // host -> backend that worked recently
  _imgCache: new Map(),       // url -> blobUrl (bounded)
  _imgInflight: new Map(),    // url -> shared image request
  _testErrors: {},
  onStatus: null,             // callback(status snapshot) for the UI
};

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function defaultUA() { return BROWSER_UA; }

function normalizeHeaders(headers, url) {
  const h = Object.assign({}, headers || {});
  if (!h['User-Agent'] && !h['user-agent']) h['User-Agent'] = defaultUA(url);
  return h;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch (_) { return url; }
}

// -- backend ordering & sticky success ----------------------------------------

function backendChain(_url, explicit) {
  const selected = explicit || Net.backend;
  if (selected === 'pulsar') return ['pulsar', 'wisp'];
  if (selected === 'wisp') return ['wisp', 'pulsar'];
  return ['pulsar', 'wisp'];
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

// Non-retryable upstream response. Retryable source blocks are explicitly
// marked non-final by the response validators below.
class FinalError extends Error {
  constructor(msg) { super(msg); this.final = true; }
}

// -- tunnel backends (libcurl.js) ----------------------------------------------

async function loadLibcurl(backend) {
  if (Net._libcurlByBackend.has(backend)) return Net._libcurlByBackend.get(backend);
  if (Net._libcurlPromises.has(backend)) return Net._libcurlPromises.get(backend);
  const promise = (async () => {
    // Each relay gets an isolated module/WASM instance so their transports can
    // issue requests concurrently without mutating one shared libcurl transport.
    const mod = await import(`./vendor/libcurl.mjs?backend=${backend}`);
    const lib = mod.libcurl || mod.default;
    await lib.load_wasm(new URL('./vendor/libcurl.wasm', import.meta.url).href);
    Net._libcurlByBackend.set(backend, lib);
    Net._libcurl = lib;
    return lib;
  })();
  Net._libcurlPromises.set(backend, promise);
  try { return await promise; }
  catch (error) { Net._libcurlPromises.delete(backend); throw error; }
}

async function tunnelFetchUnlocked(url, opts) {
  const backend = opts._backend; // 'pulsar' | 'wisp'
  const lib = await loadLibcurl(backend);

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
    if (!Net._sessions.has(backend)) {
      // libcurl.js constructs custom transports with `new`. Its socket factory
      // is an arrow function, so wrap it in a constructible function that
      // explicitly returns the WebSocket-shaped DataChannel adapter.
      const makeSocket = Net._tunnel.makeLibcurlTransport();
      lib.transport = function (url) { return makeSocket(url); };
      lib.set_websocket('wss://pulsar-tunnel.local/');
      Net._session = new lib.HTTPSession();
      Net._sessions.set(backend, Net._session);
      Net._sessionBackend = backend;
    }
  } else { // wisp
    if (!Net._sessions.has(backend)) {
      lib.transport = 'wisp';
      lib.set_websocket(Net.wispUrl);
      Net._session = new lib.HTTPSession();
      Net._sessions.set(backend, Net._session);
      Net._sessionBackend = backend;
    }
  }

  const session = Net._sessions.get(backend);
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

// Keep each backend serialized internally, while allowing Pulsar and WISP to
// run concurrently against their isolated libcurl module instances.
async function tunnelFetch(url, opts) {
  const backend = opts._backend;
  const previous = Net._tunnelQueues.get(backend) || Promise.resolve();
  let release;
  const queued = new Promise(resolve => { release = resolve; });
  Net._tunnelQueues.set(backend, queued);
  await previous;
  try { return await tunnelFetchUnlocked(url, opts); }
  finally { release(); }
}

// -- public request API ---------------------------------------------------------
// tryChain walks the backend chain; handle(res, backend) validates the response
// and throws to trigger failover to the next backend (e.g. a bot-challenge
// HTML page masquerading as a 200).

async function fetchVia(backend, url, opts) {
  return tunnelFetch(url, Object.assign({ _backend: backend }, opts));
}

async function tryChain(url, opts, handle) {
  const selected = opts.backend || Net.backend;
  const chain = backendChain(url, selected);
  const attempt = async backend => {
    const res = await fetchVia(backend, url, opts);
    const out = await handle(res, backend);
    markSuccess(backend, url);
    return out;
  };
  if (selected === 'auto') {
    // Promise.any returns the first backend that produces a validated response;
    // the other attempt remains isolated and cannot change the winner's data.
    return Promise.any(chain.map(attempt));
  }
  let lastErr = null;
  for (const backend of chain) {
    try { return await attempt(backend); }
    catch (error) {
      lastErr = error;
      if (error?.final) throw error;
      if (Net._sticky.get(hostOf(url)) === backend) Net._sticky.delete(hostOf(url));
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
    Net.backend = ['server', 'direct'].includes(cfg.backend) ? 'auto' : cfg.backend;
    Net._sticky.clear();
  }
  if (cfg.pulsarHost) Net.pulsarHost = cfg.pulsarHost;
  if (cfg.pulsarPort) Net.pulsarPort = cfg.pulsarPort;
  if (cfg.wispUrl) Net.wispUrl = cfg.wispUrl;
  if (cfg.resetTunnel) {
    if (Net._tunnel) { Net._tunnel.close(); Net._tunnel = null; }
    Net._session = null;
    Net._sessions.clear();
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
