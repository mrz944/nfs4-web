// Lobby + packet relay for online play. No dependencies.
//
// A room is a virtual LAN. Each member gets a 6-byte node address (the IPX
// node number the game sees). Browsers then try to connect to each other
// directly over WebRTC (signalling goes through here); packets between peers
// that can't connect directly are relayed by this server.
//
// Transports:
//   WebSocket  GET /net            browsers
//   raw TCP    (optional port)     native test builds: frames = u32 len | u8 kind | body
// Messages (kind 0 = JSON text, kind 1 = binary packet):
//   -> {t:'list'}                         <- {t:'rooms', rooms:[...]} now and on every change (room browser)
//   -> {t:'create', room:{name, password, max, listed}, name, build}
//   -> {t:'hello', room, name, password, mustExist, build}
//                                         <- {t:'welcome', id, room, info, peers:[{id,name,state}], token} | {t:'error', code, error}
//      build: the page's game build; a room only takes members of the build it was made with
//      (different builds desync in a race). Names: see cleanName().
//   -> {t:'attach', token}                (a second socket, from the page's network worker: from
//                                         then on this member's binary packets use that socket)
//   -> {t:'resume', token}                <- {t:'welcome', resumed: true, ...} | {t:'error', code: 'resume'}
//      (a new socket after the old one dropped: a member keeps its place in the room for
//      LIMIT.graceMs, and the others are not told it was gone; the token is replaced)
//   -> {t:'leave'}
//   <- {t:'join', id, name} / {t:'leave', id}
//   -> {t:'state', state}                 <- {t:'state', id, state}       ('lobby' | 'game')
//   -> {t:'signal', to, data}             <- {t:'signal', from, data}      (WebRTC)
//   -> {t:'ping', ts, rtt}                <- {t:'pong', ts}                (rtt = the client's last round trip to us)
//   -> {t:'info', data}                   <- {t:'info', from, data}        (to the room: ping tables)
//   -> binary [dst node 6][payload]       <- binary [src node 6][payload]  (dst ff.. = everyone)
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as createTcpServer } from 'node:net';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const rooms = new Map();         // code -> Room
const watchers = new Set();      // clients looking at the room browser
const MAX_ROOM = 8;              // NFS4 races take up to 8 players
const BCAST = 'ffffffffffff';
const CODE_ABC = 'abcdefghjkmnpqrstuvwxyz23456789';

// Player names: what the game can show (it stores 10 characters), no look-alike tricks,
// and nothing from a short list of slurs. Empty or rejected -> the page picks Player1234.
export const NAME_MAX = 10;
const BANNED = ['nigg', 'fagg', 'hitler', 'nazi', 'kike', 'retard', 'rape', 'pedo', 'cunt', 'whore', 'chink', 'spic'];
const leet = (s) => s.toLowerCase().replace(/[0@]/g, 'o').replace(/[1!|]/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/[5$]/g, 's').replace(/7/g, 't').replace(/[^a-z]/g, '');
export const cleanName = (v) => String(v ?? '').replace(/[^A-Za-z0-9 ._!-]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
export const badName = (n) => { const l = leet(n); return BANNED.some((b) => l.includes(b)); };
const build = (v) => String(v ?? '').replace(/[^\w.:-]/g, '').slice(0, 80);
// The game build this server serves (serve.mjs: web/dist/build-info.json, as the page makes its
// build tag): rooms are only for it, so other programs can't use the lobby and relay. A page
// loaded before a rebuild keeps its build for LIMIT.oldBuildMs after it was replaced (and until a
// restart); with no build known (build-info.json missing or unreadable) nobody gets a room.
let current = '';
const replaced = new Map();                        // build -> when it was replaced
export function servedBuild(b) {
  b = build(b);
  if (!b || b === current) return;
  if (current) replaced.set(current, Date.now());
  replaced.delete(b); current = b;
  console.log(`[relay] serving build ${b}`);
}
function buildServed(b) {
  if (b === current) return true;
  const t = replaced.get(b);
  return t !== undefined && Date.now() - t < LIMIT.oldBuildMs;
}

// Players (players.mjs, set by serve.mjs): a member who sends the page's player key (k) plays
// as that player: its name, and its id (p) in the logs. A name another player owns is refused,
// with or without a key. Without players (tests) everyone is just a name, as before.
let players = null;
export function setPlayers(x) { players = x; }

// racing time per player (for the start page's board): one line per finished game session
let playLog = null;
export function setPlayLog(dir) { mkdirSync(dir, { recursive: true }); playLog = dir; }
function logPlay(name, secs, p) {
  if (!playLog || secs < 20) return;
  try { appendFileSync(join(playLog, `play-${new Date().toISOString().slice(0, 7)}.jsonl`), JSON.stringify({ t: Date.now(), n: name, ...(p ? { p } : {}), s: Math.round(secs) }) + '\n'); } catch {}
}
// room members' connections: why each one closed, resumes, places given up (net-*.jsonl next
// to the play log), to tell a player's network from this server when someone was cut off
function logNet(o) {
  if (!playLog) return;
  try { appendFileSync(join(playLog, `net-${new Date().toISOString().slice(0, 7)}.jsonl`), JSON.stringify({ t: Date.now(), ...o }) + '\n'); } catch {}
}
const onRoom = new Set();          // listeners for new listed rooms (push notifications)
export const onRoomCreated = (f) => onRoom.add(f);
const tokens = new Map();          // token -> Client, for the network worker's socket

// Limits: one misbehaving or hostile client must not take the server (or this computer) down.
export const LIMIT = {               // (exported for tests)
  oldBuildMs: 6 * 3600e3,         // a page from before a rebuild keeps its room access this long
  clients: 1000,          // open sockets in all
  perIp: 24,              // open sockets from one address (a player uses 2: page + network worker)
  rooms: 300,
  message: 1 << 20,       // bytes in one message, all its fragments together
  fragments: 64,
  outBuffer: 8 << 20,     // bytes queued to a slow reader before we drop it
  textBurst: 200, textPerSec: 50,   // JSON messages (pings are 0.5/s; WebRTC signalling comes in bursts)
  badPasswords: 10,       // wrong room passwords before the socket is closed
  idleMs: 90e3,           // no data at all (our pings are answered with pongs) -> closed
  graceMs: 20e3,          // a member whose socket dropped keeps its place this long (net.js resumes)
};
let clientCount = 0;
const perIp = new Map();
// The client's address: behind the tunnel every connection comes from loopback, and only then
// is the proxy's header trusted.
export function clientIp(req) {
  const a = req.socket.remoteAddress || '';
  const loop = a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
  const fwd = loop && (req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim());
  return String(fwd || a).slice(0, 64);
}
// The client's country (two letters, for the flag in rooms): Cloudflare's CF-IPCountry header,
// trusted only behind the tunnel like the address. '' when unknown (XX), over Tor (T1) or local.
let ccSeen = false;
export function clientCountry(req) {
  const a = req.socket.remoteAddress || '';
  if (!(a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1')) return '';
  const h = req.headers['cf-ipcountry'];
  if (!ccSeen && req.headers['cf-connecting-ip']) { ccSeen = true; console.log(`[relay] visitor countries from Cloudflare: ${h ? 'yes' : 'no (turn on IP Geolocation in the Cloudflare dashboard)'}`); }
  const c = String(h || '').toUpperCase();
  return /^[A-Z]{2}$/.test(c) && c !== 'XX' && c !== 'T1' ? c : '';
}
// The servers are for this site's own page only: a browser on this site. Other sites' pages and
// other programs (another port of the game, a script) are refused. A browser sends Origin with
// every WebSocket and POST, and Sec-Fetch-Site: same-origin with the page's own GETs (browsers
// from before fetch metadata, like Safari before 16.4, send neither on a GET: let through).
// Headers can be copied, so this keeps out programs that don't pretend to be the page; the relay's
// build check (servedBuild) also keeps out games that aren't the one this site serves.
export function notOurPage(req, { ws = false } = {}) {
  if (!/^Mozilla\/\d/.test(req.headers['user-agent'] || '')) return true;
  const o = req.headers.origin;
  if (o) { try { return new URL(o).host !== req.headers.host; } catch { return true; } }
  if (ws) return true;
  const site = req.headers['sec-fetch-site'];
  if (site) return site !== 'same-origin';
  return req.method !== 'GET' && req.method !== 'HEAD';
}

const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n);
const hashPw = (salt, pw) => createHash('sha256').update(salt + '\0' + pw).digest();
function newCode() {
  for (;;) {
    const c = Array.from(randomBytes(6), (b) => CODE_ABC[b % CODE_ABC.length]).join('');
    if (!rooms.has(c)) return c;
  }
}
function newRoom(code, { name, password, max, listed } = {}, owner = '', b = '') {
  const pw = clean(password, 64), salt = randomBytes(8).toString('hex');
  const room = {
    code, name: clean(name, 32) || code, owner, listed: listed !== false, created: Date.now(),
    max: Math.min(MAX_ROOM, Math.max(2, Number(max) || MAX_ROOM)),
    salt, pass: pw ? hashPw(salt, pw) : null, members: new Map(), build: b,
  };
  rooms.set(code, room);
  return room;
}
function newId(room) {
  for (;;) {
    const id = '02' + '00' + randomBytes(4).toString('hex');   // locally administered, never broadcast
    if (!room.members.has(id)) return id;
  }
}
const roomInfo = (r) => ({
  code: r.code, name: r.name, host: r.owner, locked: !!r.pass, max: r.max, created: r.created,
  racing: [...r.members.values()].some((c) => c.state === 'game'),
  players: [...r.members.values()].map((c) => ({ name: c.name, rtt: c.rtt, state: c.state, ...(c.p ? { p: c.p } : {}), ...(c.cc ? { cc: c.cc } : {}) })),
});

// room browser updates: soon after any change, and every few seconds for the pings
let listTimer = null;
function roomsChanged() { if (!listTimer) listTimer = setTimeout(pushRooms, 300); }
function pushRooms() {
  listTimer = null;
  if (!watchers.size) return;
  const msg = JSON.stringify({ t: 'rooms', rooms: [...rooms.values()].filter((r) => r.listed).map(roomInfo) });
  for (const c of watchers) c.sendText(msg);
}
setInterval(pushRooms, 4000).unref();

class Client {
  constructor(sendText, sendBin, close, label) {
    this.sendText = sendText; this.sendBin = sendBin; this.close = close; this.label = label;
    this.id = null; this.room = null; this.name = ''; this.rtt = null; this.state = 'lobby'; this.p = null; this.cc = '';
    this.token = null; this.gameSince = 0; this.bin = null; this.binFor = null; this.binClient = null;
    this.awayTimer = null; this.opened = Date.now();
    this.bucket = LIMIT.textBurst; this.bucketT = Date.now(); this.badPw = 0;
    this.native = false;                         // a native test build on the raw TCP listener (no build check)
  }
  // false when the client sends JSON faster than LIMIT allows (far over: the socket is closed)
  allow() {
    const now = Date.now();
    this.bucket = Math.min(LIMIT.textBurst, this.bucket + (now - this.bucketT) / 1000 * LIMIT.textPerSec); this.bucketT = now;
    if (--this.bucket >= 0) return true;
    if (this.bucket < -LIMIT.textBurst) this.close('sent too many messages');
    return false;
  }
  send(b) { (this.bin || this.sendBin)(b); }
  json(o) { this.sendText(JSON.stringify(o)); }
  fail(code, error) { this.json({ t: 'error', code, error }); }
  // the player behind a create/hello: false (and the error sent) when its name is another player's
  who(m) {
    this.p = null; this.playerName = '';
    if (!players) return true;
    const name = cleanName(m.name);
    if (typeof m.k === 'string' && m.k) {
      const r = players.use(m.k, name, this.label);
      if (r.error === 'taken') { this.fail('name', `${name} is another player's name. Pick another under Your name.`); return false; }
      if (r.error === 'bad') { this.fail('name', 'Please pick another name.'); return false; }
      if (r.pl && !r.error) { this.p = r.pl.p; this.playerName = r.pl.n; players.session(r.pl, m.s); }
      return true;
    }
    if (players.nameState(name).state === 'taken') { this.fail('name', `${name} is another player's name. Reload the page, or pick another name.`); return false; }
    return true;
  }
  enter(room, name) {
    this.room = room; this.name = this.playerName || cleanName(name) || 'Player'; this.id = newId(room); this.state = 'lobby';
    this.token = randomBytes(12).toString('hex'); tokens.set(this.token, this);
    const peers = [...room.members.values()].map((c) => ({ id: c.id, name: c.name, state: c.state, cc: c.cc }));
    room.members.set(this.id, this);
    if (!room.owner) room.owner = this.name;
    this.json({ t: 'welcome', id: this.id, room: room.code, info: roomInfo(room), peers, token: this.token, cc: this.cc });
    for (const c of room.members.values()) if (c !== this) c.json({ t: 'join', id: this.id, name: this.name, cc: this.cc });
    console.log(`[relay] ${this.label} joined ${room.code} "${room.name}" as ${this.id} (${this.name}), ${room.members.size}/${room.max}`);
    roomsChanged();
  }
  onText(s) {
    if (!this.allow()) return;
    let m; try { m = JSON.parse(s); } catch { return; }
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.t !== 'string') return;
    if (this.binFor && m.t !== 'ping') return;                   // a network worker's socket only carries packets
    if (m.t === 'list') {
      watchers.add(this);
      this.json({ t: 'rooms', rooms: [...rooms.values()].filter((r) => r.listed).map(roomInfo) });
    } else if ((m.t === 'create' || m.t === 'hello') && !this.id && !this.native && !current) {
      this.fail('busy', 'The server can\'t check the game version right now. Try again in a few minutes.');
    } else if ((m.t === 'create' || m.t === 'hello') && !this.id && !this.native && !buildServed(build(m.build))) {
      this.fail('version', 'This page runs another version of the game. Reload the page to update.');
    } else if ((m.t === 'create' || m.t === 'hello') && !this.id && badName(cleanName(m.name))) {
      this.fail('name', 'Please pick another name.');
    } else if ((m.t === 'create' || m.t === 'hello') && !this.id && !this.who(m)) {
      // refused: who() said why
    } else if (m.t === 'create' && !this.id) {
      if (rooms.size >= LIMIT.rooms) return this.fail('busy', 'The server is full right now. Try again in a few minutes.');
      const room = newRoom(newCode(), m.room || {}, cleanName(m.name) || 'Player', build(m.build));
      this.enter(room, m.name);
      if (room.listed) for (const f of onRoom) try { f(roomInfo(room)); } catch {}
    } else if (m.t === 'hello' && !this.id) {
      const code = String(m.room || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
      if (!code) return this.fail('noroom', 'No room given.');
      let room = rooms.get(code);
      if (!room) {
        if (m.mustExist) return this.fail('gone', 'This room no longer exists.');
        if (rooms.size >= LIMIT.rooms) return this.fail('busy', 'The server is full right now. Try again in a few minutes.');
        room = newRoom(code, { name: code, listed: false }, '', build(m.build));     // native test builds: RT_ROOM=name
      }
      if (room.build && build(m.build) && room.build !== build(m.build))
        return this.fail('version', 'This room runs another version of the game. Reload the page to update, or ask the room to reload.');
      if (room.members.size >= room.max) return this.fail('full', 'This room is full.');
      if (room.pass) {
        const given = hashPw(room.salt, clean(m.password, 64));
        if (!timingSafeEqual(given, room.pass)) {
          if (m.password && ++this.badPw >= LIMIT.badPasswords) { this.fail('password', 'Too many wrong passwords.'); this.close('wrong passwords'); return; }
          return this.fail('password', m.password ? 'Wrong password.' : 'This room needs a password.');
        }
      }
      this.enter(room, m.name);
    } else if (m.t === 'leave') {
      this.gone();
    } else if (m.t === 'attach' && !this.id) {
      // tokens belong to room members (page sockets), so a worker socket can't be attached to
      // another worker socket or to itself
      const owner = tokens.get(String(m.token || ''));
      if (owner && owner !== this && !owner.binFor) { owner.bin = this.sendBin; owner.binClient = this; this.binFor = owner; watchers.delete(this); this.json({ t: 'attached' }); }
      else this.fail('token', 'Unknown token.');
    } else if (m.t === 'resume' && !this.id) {
      const old = tokens.get(String(m.token || ''));
      if (old && old !== this && old.room && !old.binFor) this.adopt(old);
      else this.fail('resume', 'Your place in the room is gone.');
    } else if (m.t === 'state' && this.id) {
      const was = this.state;
      this.state = m.state === 'game' ? 'game' : 'lobby';
      if (this.state === 'game' && was !== 'game') this.gameSince = Date.now();
      if (this.state !== 'game' && was === 'game') { logPlay(this.name, (Date.now() - this.gameSince) / 1000, this.p); this.gameSince = 0; }
      for (const c of this.room.members.values()) if (c !== this) c.json({ t: 'state', id: this.id, state: this.state });
      roomsChanged();
    } else if (m.t === 'signal' && this.id) {
      const s = JSON.stringify({ t: 'signal', from: this.id, data: m.data });
      if (s.length < 16384) this.room.members.get(String(m.to))?.sendText(s);
    } else if (m.t === 'info' && this.id) {
      const s = JSON.stringify({ t: 'info', from: this.id, data: m.data });
      if (s.length < 2048) for (const c of this.room.members.values()) if (c !== this) c.sendText(s);
    } else if (m.t === 'ping') {
      if (Number.isFinite(m.rtt)) this.rtt = Math.round(m.rtt);
      this.json({ t: 'pong', ts: m.ts });
    }
  }
  onBin(buf) {
    const from = this.binFor || this;                         // the network worker's socket speaks for its page
    if (!from.id || buf.length < 7) return;
    const dst = buf.subarray(0, 6).toString('hex');
    const out = Buffer.allocUnsafe(buf.length);
    Buffer.from(from.id, 'hex').copy(out, 0); buf.copy(out, 6, 6);
    if (dst === BCAST) { for (const c of from.room.members.values()) if (c !== from) c.send(out); }
    else from.room.members.get(dst)?.send(out);
  }
  // a new socket takes over a member whose old one dropped (or is about to): same id, name and
  // place; the network worker's socket, if any, now speaks for this one
  adopt(old) {
    clearTimeout(old.awayTimer); old.awayTimer = null;
    tokens.delete(old.token);
    for (const k of ['id', 'room', 'name', 'p', 'rtt', 'state', 'gameSince', 'bin', 'binClient']) this[k] = old[k];
    this.cc ||= old.cc;
    if (this.binClient) this.binClient.binFor = this;
    this.token = randomBytes(12).toString('hex'); tokens.set(this.token, this);
    this.room.members.set(this.id, this);
    const away = old.awaySince ? Date.now() - old.awaySince : 0;
    Object.assign(old, { id: null, room: null, token: null, bin: null, binClient: null });
    old.close('replaced by a resumed connection');                 // if it was still open
    const peers = [...this.room.members.values()].filter((c) => c !== this).map((c) => ({ id: c.id, name: c.name, state: c.state, cc: c.cc }));
    this.json({ t: 'welcome', resumed: true, id: this.id, room: this.room.code, info: roomInfo(this.room), peers, token: this.token, cc: this.cc });
    console.log(`[relay] ${this.label} resumed ${this.id} (${this.name}) in ${this.room.code} after ${away} ms`);
    logNet({ ev: 'resume', id: this.id, n: this.name, ...(this.p ? { p: this.p } : {}), room: this.room.code, away, state: this.state });
  }
  // the socket dropped without a goodbye: keep the place for a while, for a resume
  away() {
    this.awaySince = Date.now();
    this.awayTimer = setTimeout(() => {
      if (!this.id) return;
      logNet({ ev: 'gone', id: this.id, n: this.name, ...(this.p ? { p: this.p } : {}), room: this.room.code, state: this.state });
      this.gone();
    }, LIMIT.graceMs);
    this.awayTimer.unref?.();
  }
  gone() {
    if (!this.id) return;
    clearTimeout(this.awayTimer); this.awayTimer = null;
    if (this.state === 'game' && this.gameSince) logPlay(this.name, (Date.now() - this.gameSince) / 1000, this.p);
    tokens.delete(this.token); this.token = null; this.bin = null;
    const room = this.room;
    room.members.delete(this.id);
    for (const c of room.members.values()) c.json({ t: 'leave', id: this.id });
    if (room.owner === this.name) room.owner = room.members.values().next().value?.name || '';
    if (!room.members.size) rooms.delete(room.code);
    console.log(`[relay] ${this.id} (${this.name}) left ${room.code}`);
    this.id = null; this.room = null;
    roomsChanged();
  }
  closed(why) {
    watchers.delete(this);
    if (this.binFor) {                                          // back to the page's socket
      if (this.binFor.bin === this.sendBin) this.binFor.bin = null;
      if (this.binFor.binClient === this) this.binFor.binClient = null;
      this.binFor = null;
    }
    if (!this.id) return;
    const secs = Math.round((Date.now() - this.opened) / 1000);
    console.log(`[relay] ${this.id} (${this.name}) connection closed: ${why} after ${secs} s`);
    logNet({ ev: 'close', id: this.id, n: this.name, ...(this.p ? { p: this.p } : {}), room: this.room.code, why, secs, state: this.state });
    // the browser closing it on purpose (the tab closed or reloaded) is a goodbye; anything else
    // may be the network, so the place is kept for a resume
    if (why.startsWith('closed by the browser')) this.gone(); else this.away();
  }
}

// ---------------------------------------------------------------- WebSocket
export function handleUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
  const ip = clientIp(req);
  if (notOurPage(req, { ws: true }) || clientCount >= LIMIT.clients || (perIp.get(ip) || 0) >= LIMIT.perIp) {
    socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return;
  }
  clientCount++; perIp.set(ip, (perIp.get(ip) || 0) + 1);
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
               `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  const frame = (op, data) => {
    const n = data.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 255])
      : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); return h; })();
    if (socket.destroyed) return;
    if (socket.writableLength > LIMIT.outBuffer) { kill('not reading (send queue full)'); return; }   // not reading: drop it
    socket.write(Buffer.concat([head, data]));
  };
  let why = '';                                    // why the socket closed (relay log)
  const kill = (w) => { why ||= w; socket.destroy(); };
  const client = new Client((s) => frame(1, Buffer.from(s)), (b) => frame(2, b), (w) => kill(w || 'closed by the server'), ip);
  client.cc = clientCountry(req);
  let acc = Buffer.alloc(0), frag = [], fragOp = 0, fragLen = 0, lastData = Date.now();
  const keepAlive = setInterval(() => {
    if (Date.now() - lastData > LIMIT.idleMs) kill(`nothing heard for ${LIMIT.idleMs / 1000} s`); else frame(9, Buffer.alloc(0));
  }, Math.min(30e3, LIMIT.idleMs / 3));
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true; clearInterval(keepAlive);
    clientCount--; const n = (perIp.get(ip) || 1) - 1; if (n > 0) perIp.set(ip, n); else perIp.delete(ip);
    try { client.closed(why || 'connection lost'); } catch (e) { console.log('[relay] close failed:', e.message); }
  };
  socket.on('data', (d) => {
    lastData = Date.now();
    acc = Buffer.concat([acc, d]);
    for (;;) {
      if (acc.length < 2) return;
      const fin = acc[0] & 0x80, op = acc[0] & 15, masked = acc[1] & 0x80;
      let len = acc[1] & 127, off = 2;
      if (len === 126) { if (acc.length < 4) return; len = acc.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (acc.length < 10) return; len = Number(acc.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) { kill('message too big'); return; }
      const need = off + (masked ? 4 : 0) + len;
      if (acc.length < need) return;
      let payload = acc.subarray(off + (masked ? 4 : 0), need);
      if (masked) { const m = acc.subarray(off, off + 4); payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3]; }
      acc = acc.subarray(need);
      if (op === 8) {                                   // a close frame: the code says why (1001: page closed)
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 0;
        why ||= `closed by the browser${code ? ` (${code})` : ''}`;
        socket.end(); return;
      }
      if (op === 9) { frame(10, payload); continue; }
      if (op === 10) continue;
      if (op) fragOp = op;
      frag.push(payload); fragLen += payload.length;
      if (fragLen > LIMIT.message || frag.length > LIMIT.fragments) { kill('message too big'); return; }
      if (!fin) continue;
      const msg = Buffer.concat(frag); const kind = fragOp; frag = []; fragLen = 0;
      // a message that breaks the handler costs that client its socket, not the server
      try { if (kind === 1) client.onText(msg.toString()); else client.onBin(msg); }
      catch (e) { console.log(`[relay] ${ip}: message failed (${e.message}), closing`); kill('message failed'); return; }
    }
  });
  socket.on('end', () => { why ||= 'hung up without a close frame'; socket.destroy(); });   // upgraded sockets are half-open
  socket.on('close', end);
  socket.on('error', (e) => { why ||= `network error ${e.code || e.message}`; end(); });
}

// --------------------------------------------------- raw TCP (native builds)
export function listenRaw(port, host = '127.0.0.1') {
  // port may be a number (TCP on host) or a filesystem path (Unix socket)
  const isPath = typeof port === 'string' && port.includes('/');
  if (isPath) rmSync(port, { force: true });
  createTcpServer((sock) => {
    sock.setNoDelay(true);
    const send = (kind, body) => { const h = Buffer.alloc(5); h.writeUInt32LE(body.length + 1, 0); h[4] = kind; if (!sock.destroyed) sock.write(Buffer.concat([h, body])); };
    const client = new Client((s) => send(0, Buffer.from(s)), (b) => send(1, b), () => sock.destroy(), 'native:' + (sock.remotePort || 'unix'));
    client.native = true;
    let acc = Buffer.alloc(0);
    sock.on('data', (d) => {
      acc = Buffer.concat([acc, d]);
      while (acc.length >= 4) {
        const n = acc.readUInt32LE(0);
        if (n < 1 || n > 1 << 20) { sock.destroy(); return; }
        if (acc.length < 4 + n) break;
        const kind = acc[4], body = acc.subarray(5, 4 + n); acc = acc.subarray(4 + n);
        try { if (kind === 0) client.onText(body.toString()); else client.onBin(Buffer.from(body)); }
        catch (e) { console.log('[relay] native message failed:', e.message); sock.destroy(); return; }
      }
    });
    let done = false;
    sock.on('close', () => { if (!done) { done = true; client.closed('connection lost'); } });
    sock.on('error', (e) => { if (!done) { done = true; client.closed(`network error ${e.code || e.message}`); } });
  }).listen(...(isPath ? [port] : [port, host]), () => console.log(`[relay] native clients: ${isPath ? 'unix:' + port : `tcp://${host}:${port}`}`));
}

export function roomStats() {
  return [...rooms.values()].map(roomInfo);
}

// for the start page (/__live): who is around right now. Names only from listed rooms;
// players in unlisted rooms are counted but not named.
export function liveSummary() {
  let racing = 0, lobby = 0;
  const names = [];
  for (const r of rooms.values()) for (const c of r.members.values()) {
    if (c.state === 'game') racing++; else lobby++;
    if (r.listed) names.push({ n: c.name, racing: c.state === 'game' });
  }
  return { racing, lobby, rooms: [...rooms.values()].filter((r) => r.listed).length, names: names.slice(0, 40) };
}
