// Pulsar tunnel client — WebRTC-based raw TCP transport.
// Port of the official client logic (github.com/abndnce/pulsar, client in 0k/abndnce b0k).
// Protocol: WebRTC Direct. Browser creates an offer, remote description is hand-crafted
// with fixed ICE credentials and the fixed server certificate fingerprint. Every TCP
// connection is a DataChannel labeled "socket/<hostname>:<port>"; a "keepalive" channel
// is opened at init. The server is the DTLS active party (a=setup:active).
//
// This file has no dependencies beyond the browser's WebRTC API.

const PULSAR_PORT = 4393; // "There were 4393 known pulsars when Pulsar was made"
const ICE_UFRAG = 'pulsar';
const ICE_PWD = 'pulsarpulsarpulsarpuls';
const FINGERPRINT = 'F1:85:10:8F:36:FF:58:D8:D0:4B:52:D7:ED:DC:5C:28:AE:7D:DB:54:0E:2A:DD:C7:C3:94:EA:A1:27:D0:4E:78';
export const DEFAULT_SERVER = '216.250.119.217'; // official public Pulsar server

const CONNECT_TIMEOUT = 30000;
const CHANNEL_OPEN_TIMEOUT = 10000;

// --- promise helpers (ported from the official client) ------------------------

function waitConnected(pc, timeout = CONNECT_TIMEOUT) {
  if (pc.connectionState === 'connected') return Promise.resolve();
  if (['failed', 'closed'].includes(pc.connectionState)) return Promise.reject(new Error('WebRTC connection failed: ' + pc.connectionState));
  return new Promise((resolve, reject) => {
    let disconnectTimer = 0;
    const done = () => {
      clearTimeout(timer);
      clearTimeout(disconnectTimer);
      pc.removeEventListener('connectionstatechange', onChange);
    };
    const timer = setTimeout(() => { done(); reject(new Error(`WebRTC connection timed out after ${timeout}ms (${pc.connectionState})`)); }, timeout);
    const onChange = () => {
      if (pc.connectionState === 'connected') { done(); resolve(); }
      else if (['failed', 'closed'].includes(pc.connectionState)) { done(); reject(new Error('WebRTC connection failed: ' + pc.connectionState)); }
      else if (pc.connectionState === 'disconnected' && !disconnectTimer) {
        // ICE can report a short-lived disconnected state during candidate checks.
        disconnectTimer = setTimeout(() => {
          if (pc.connectionState !== 'connected') { done(); reject(new Error('WebRTC peer stayed disconnected during ICE checks')); }
        }, 5000);
      } else if (pc.connectionState === 'connecting' && disconnectTimer) {
        clearTimeout(disconnectTimer); disconnectTimer = 0;
      }
    };
    pc.addEventListener('connectionstatechange', onChange);
    onChange();
  });
}

function waitChannelOpen(channel, pc, timeout = CHANNEL_OPEN_TIMEOUT) {
  if (channel.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('close', onClose);
      channel.removeEventListener('error', onError);
      pc.removeEventListener('connectionstatechange', onState);
    };
    const timer = setTimeout(() => { done(); reject(new Error('DataChannel open timed out after ' + timeout + 'ms')); }, timeout);
    const onOpen = () => { done(); resolve(); };
    const onClose = () => { done(); reject(new Error('DataChannel closed before opening')); };
    const onError = () => { done(); reject(new Error('DataChannel error before opening')); };
    const onState = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        done(); reject(new Error('Peer connection ' + pc.connectionState));
      }
    };
    channel.addEventListener('open', onOpen, { once: true });
    channel.addEventListener('close', onClose, { once: true });
    channel.addEventListener('error', onError, { once: true });
    pc.addEventListener('connectionstatechange', onState);
  });
}

// --- WebSocket-shaped adapter over one DataChannel ----------------------------
// libcurl.js accepts any "roughly WebSocket conformant" class as its transport.
// Each instance owns one DataChannel ("socket/host:port") on the shared
// RTCPeerConnection, i.e. one raw TCP connection through the tunnel.

export class DataChannelSocket extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  CONNECTING = 0; OPEN = 1; CLOSING = 2; CLOSED = 3;
  url = '';
  protocol = '';
  extensions = '';
  binaryType = 'arraybuffer';
  onopen = null; onclose = null; onerror = null; onmessage = null;
  _channel = null;
  _closed = false;
  _closeDispatched = false;
  _readyState = DataChannelSocket.CONNECTING;

  constructor(pc, dest) {
    super();
    this.url = 'wss://pulsar-tunnel.local/' + dest;
    const channel = pc.createDataChannel('socket/' + dest, { ordered: true });
    channel.binaryType = 'arraybuffer';
    this._channel = channel;
    this._open(channel, pc);
  }

  async _open(channel, pc) {
    try {
      await waitChannelOpen(channel, pc);
    } catch (e) {
      if (!this._closed) console.error('[pulsar] failed to open channel: ' + (e && e.message || e));
      this._dispatchError();
      this._dispatchClose();
      return;
    }
    if (this._closed) { channel.close(); this._dispatchClose(); return; }
    this._readyState = DataChannelSocket.OPEN;
    channel.onmessage = (ev) => this._dispatch(new MessageEvent('message', { data: ev.data }));
    channel.onclose = () => { this._readyState = DataChannelSocket.CLOSED; this._dispatchClose(); };
    channel.onerror = () => this._dispatchError();
    this._dispatch(new Event('open'));
  }

  get readyState() { return this._readyState; }
  get bufferedAmount() { return this._channel ? this._channel.bufferedAmount : 0; }

  send(data) {
    if (this._readyState !== DataChannelSocket.OPEN || !this._channel) {
      throw new Error('DataChannelSocket is not open');
    }
    this._channel.send(data);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    if (this._channel && this._channel.readyState !== 'closed') this._channel.close();
    else this._dispatchClose();
  }

  _dispatch(ev) {
    const handler = this['on' + ev.type];
    if (handler) handler(ev);
    this.dispatchEvent(ev);
  }
  _dispatchError() { this._dispatch(new Event('error')); }
  _dispatchClose() {
    if (this._closeDispatched) return;
    this._closeDispatched = true;
    this._readyState = DataChannelSocket.CLOSED;
    this._dispatch(new CloseEvent('close'));
  }
}

// --- tunnel: one RTCPeerConnection multiplexing all sockets -------------------

export class PulsarTunnel {
  constructor(ip, port = PULSAR_PORT) {
    this.ip = ip || DEFAULT_SERVER;
    this.port = port || PULSAR_PORT;
    this.pc = null;
    this.keepalive = null;
    this._connecting = null;
    this._dead = false;
    this.onDown = null; // callback when the tunnel drops
  }

  get alive() {
    return !!this.pc &&
      this.pc.connectionState === 'connected' &&
      this.keepalive && this.keepalive.readyState === 'open';
  }

  // Establish (or reuse) the WebRTC connection to the Pulsar server.
  async ensure() {
    if (this.alive) return this;
    if (this._connecting) return this._connecting;
    this._connecting = this._connect().then(() => this).finally(() => { this._connecting = null; });
    return this._connecting;
  }

  async _connect() {
    if (typeof RTCPeerConnection === 'undefined') throw new Error('WebRTC is unavailable in this browser context');
    this._teardown();
    this._dead = false;
    const pc = new RTCPeerConnection();
    const keepalive = pc.createDataChannel('keepalive', { ordered: true });
    keepalive.binaryType = 'arraybuffer';

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    // Hand-crafted remote description describing the Pulsar server.
    // The trailing empty line is required by Chrome's SDP parser.
    const sdp = [
      'v=0',
      'o=- 111 222 IN IP4 0.0.0.0',
      's=-',
      't=0 0',
      `m=application ${this.port} UDP/DTLS/SCTP webrtc-datachannel`,
      `c=IN IP4 ${this.ip}`,
      `a=ice-ufrag:${ICE_UFRAG}`,
      `a=ice-pwd:${ICE_PWD}`,
      `a=fingerprint:sha-256 ${FINGERPRINT}`,
      'a=setup:active',
      'a=mid:0',
      'a=sctp-port:5000',
      ''
    ].join('\r\n');

    await pc.setRemoteDescription({ type: 'answer', sdp });
    await pc.addIceCandidate({
      candidate: `candidate:1 1 UDP 2130706431 ${this.ip} ${this.port} typ host`,
      sdpMid: '0',
      sdpMLineIndex: 0
    });
    await waitConnected(pc);
    await waitChannelOpen(keepalive, pc);

    pc.addEventListener('connectionstatechange', () => {
      if (['failed', 'disconnected', 'closed'].includes(pc.connectionState) && !this._dead) {
        this._dead = true;
        if (this.onDown) this.onDown();
      }
    });

    this.pc = pc;
    this.keepalive = keepalive;
  }

  _teardown() {
    if (this.pc) { try { this.pc.close(); } catch (_) {} }
    this.pc = null;
    this.keepalive = null;
  }

  // Open one raw TCP connection (one DataChannel labeled socket/host:port).
  openSocket(dest) { // dest: "hostname:port"
    if (!this.pc) throw new Error('pulsar tunnel is not connected');
    return new DataChannelSocket(this.pc, dest);
  }

  // libcurl.js transport: receives the synthetic URL built by libcurl
  // (wss://<relay>/<hostname>:<port>) and returns a WebSocket-shaped socket.
  makeLibcurlTransport() {
    return (url) => {
      let dest;
      try {
        dest = new URL(url).pathname.replace(/^\//, '').replace(/\/$/, '');
      } catch (_) {
        const idx = url.indexOf('/', url.indexOf('//') + 2);
        dest = idx === -1 ? url : url.slice(idx + 1);
      }
      if (!dest) throw new Error('libcurl transport: no destination in URL "' + url + '"');
      if (dest.lastIndexOf(':') === -1) throw new Error('libcurl transport: invalid destination "' + dest + '"');
      return this.openSocket(dest);
    };
  }

  close() {
    this._dead = true;
    this._teardown();
  }
}
