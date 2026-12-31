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
//   -> {t:'quick', name, build, mods, race}   (Quick Race: the fullest listed room that is waiting
//                                         and open to us, else a new one with that race; answered
//                                         like hello)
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
// The room as the race's lobby (race settings, cars, Ready, chat, countdown, host): lobby.mjs.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer as createTcpServer } from 'node:net';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { addChat, autoWord, changeMe, changeRace, chatLine, gameState, go, hold, lobbyInit, lobbyState, memberBack, memberLeft, memberView, modsOk, ownerHere, raceChanged, raceResults, recount, roomRace, say, sendPhase, stopTimers } from './lobby.mjs';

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
// a build tag as the page makes it: its time, ':', the first 8 hex digits of the game's hash.
// Anything else (a manifest missing a field gave ':') is never served.
const BUILD_TAG = /^[\w.:-]+:[0-9a-f]{8}$/;
export function servedBuild(b) {
  b = build(b);
  if (!BUILD_TAG.test(b)) { if (b) console.log(`[relay] not a build tag, ignored: ${b}`); return; }
  if (b === current) return;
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
// what the server turned away: WebSockets the relay refused (by reason) and addresses that weren't
// there (serve.mjs). Counted, and written every 10 minutes as one line to http-*.jsonl next to the
// play log, so the tunnel's 503s and 404s can be explained (summed up in /__stats).
export const refusals = new Map(), misses = new Map();
export function countTurnedAway(m, key) {
  if (!m.has(key) && m.size >= 300) key = '(others)';
  m.set(key, (m.get(key) || 0) + 1);
}
export function flushTurnedAway() {
  if (!playLog || (!refusals.size && !misses.size)) return;
  const obj = (m) => Object.fromEntries([...m].sort((a, b) => b[1] - a[1]));
  try { appendFileSync(join(playLog, `http-${new Date().toISOString().slice(0, 7)}.jsonl`), JSON.stringify({ t: Date.now(), refused: obj(refusals), missing: obj(misses) }) + '\n'); } catch {}
  refusals.clear(); misses.clear();
}
setInterval(flushTurnedAway, 600e3).unref();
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
  lobbyInit(room);
  rooms.set(code, room);
  return room;
}
function newId(room) {
  for (;;) {
    const id = '02' + '00' + randomBytes(4).toString('hex');   // locally administered, never broadcast
    if (!room.members.has(id)) return id;
  }
}
// racing: the room's own race is on, or two or more are in the game from its own menus (they may race
// each other there). alone: one player drives alone until somebody comes, so the room is open to join
const inGame = (r) => [...r.members.values()].filter((c) => c.state === 'game').length;
const isRacing = (r) => r.phase === 'launch' || r.phase === 'racing' || inGame(r) > 1;
const roomInfo = (r) => ({
  code: r.code, name: r.name, host: r.owner, locked: !!r.pass, max: r.max, created: r.created,
  racing: isRacing(r), alone: !isRacing(r) && inGame(r) === 1,
  players: [...r.members.values()].map((c) => ({ name: c.name, rtt: c.rtt, state: c.state, ready: !!c.ready, ...(c.p ? { p: c.p } : {}), ...(c.cc ? { cc: c.cc } : {}) })),
  race: roomRace(r),
});

// the rooms anyone can see (discord.mjs)
export const listedRooms = () => [...rooms.values()].filter((r) => r.listed).map(roomInfo);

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
  // mods: the Mods setting the page came in with (also on this socket after another room)
  enter(room, name, mods) {
    this.room = room; this.name = this.playerName || cleanName(name) || 'Player'; this.id = newId(room); this.state = 'lobby';
    this.ready = false; this.auto = 0;        // a new room (also on this socket after another one): Ready again there
    this.mods = mods === true;
    this.token = randomBytes(12).toString('hex'); tokens.set(this.token, this);
    const peers = [...room.members.values()].map((c) => ({ id: c.id, name: c.name, state: c.state, cc: c.cc }));
    room.members.set(this.id, this);
    if (!room.ownerId) { room.ownerId = this.id; room.owner = this.name; }
    this.json({ t: 'welcome', id: this.id, room: room.code, info: roomInfo(room), peers, token: this.token, cc: this.cc, lobby: lobbyState(room) });
    for (const c of room.members.values()) if (c !== this) c.json({ t: 'join', id: this.id, name: this.name, cc: this.cc, me: memberView(this) });
    say(room, `${this.name} joined.`);
    memberBack(room, this);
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
      this.json({ t: 'rooms', rooms: [...rooms.values()].filter((r) => r.listed).map(roomInfo), cc: this.cc });   // cc: the visitor's own flag
    } else if ((m.t === 'create' || m.t === 'hello' || m.t === 'quick') && !this.id && !this.native && !current) {
      this.fail('busy', 'The server can\'t check the game version right now. Try again in a few minutes.');
    } else if ((m.t === 'create' || m.t === 'hello' || m.t === 'quick') && !this.id && !this.native && !buildServed(build(m.build))) {
      this.fail('version', 'This page runs another version of the game. Reload the page to update.');
    } else if ((m.t === 'create' || m.t === 'hello' || m.t === 'quick') && !this.id && badName(cleanName(m.name))) {
      this.fail('name', 'Please pick another name.');
    } else if ((m.t === 'create' || m.t === 'hello' || m.t === 'quick') && !this.id && !this.who(m)) {
      // refused: who() said why
    } else if (m.t === 'create' && !this.id) {
      if (rooms.size >= LIMIT.rooms) return this.fail('busy', 'The server is full right now. Try again in a few minutes.');
      const room = newRoom(newCode(), m.room || {}, cleanName(m.name) || 'Player', build(m.build));
      if (typeof m.mods === 'boolean') room.mods = m.mods;
      this.enter(room, m.name, m.mods);
      if (room.listed) for (const f of onRoom) try { f(roomInfo(room)); } catch {}
    } else if (m.t === 'quick' && !this.id) {
      // open to us: listed, no password, same game build, room left, not racing, our Mods setting,
      // and not one we were removed from. One whose player drives alone comes after the others: their
      // game tells them we are here (room.js drawCome), but they may drive on
      const b = build(m.build), mods = !!m.mods, now = Date.now();
      const open = (r) => r.listed && !r.pass && (!r.build || !b || r.build === b) && r.members.size < r.max
        && !isRacing(r) && !(r.kicked.get(this.p || this.label) > now)
        && (r.mods != null ? r.mods === mods : [...r.members.values()].every((c) => c.mods == null || !!c.mods === mods));
      const room = [...rooms.values()].filter(open).sort((x, y) => inGame(x) - inGame(y) || y.members.size - x.members.size || x.created - y.created)[0];
      if (room) { this.enter(room, m.name, mods); return; }
      if (rooms.size >= LIMIT.rooms) return this.fail('busy', 'The server is full right now. Try again in a few minutes.');
      const name = cleanName(m.name) || 'Player';
      const fresh = newRoom(newCode(), { name: `${name}'s race`, listed: true, max: MAX_ROOM }, name, b);
      changeRace(fresh.race, m.race); fresh.mods = mods;
      this.enter(fresh, m.name, mods);
      for (const f of onRoom) try { f(roomInfo(fresh)); } catch {}
    } else if (m.t === 'hello' && !this.id) {
      const code = String(m.room || '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
      if (!code) return this.fail('noroom', 'No room given.');
      let room = rooms.get(code);
      if (!room) {
        if (m.mustExist) return this.fail('gone', 'This room no longer exists.');
        if (rooms.size >= LIMIT.rooms) return this.fail('busy', 'The server is full right now. Try again in a few minutes.');
        room = newRoom(code, { name: code, listed: false }, '', build(m.build));     // native test builds: RT_ROOM=name
        if (typeof m.mods === 'boolean') room.mods = m.mods;
      }
      if (room.build && build(m.build) && room.build !== build(m.build))
        return this.fail('version', 'This room runs another version of the game. Reload the page to update, or ask the room to reload.');
      if ((room.kicked.get(this.p || this.label) || 0) > Date.now()) return this.fail('kicked', 'You were removed from this room. Try again in a few minutes.');
      if (room.members.size >= room.max) return this.fail('full', 'This room is full.');
      if (room.pass) {
        const given = hashPw(room.salt, clean(m.password, 64));
        if (!timingSafeEqual(given, room.pass)) {
          if (m.password && ++this.badPw >= LIMIT.badPasswords) { this.fail('password', 'Too many wrong passwords.'); this.close('wrong passwords'); return; }
          return this.fail('password', m.password ? 'Wrong password.' : 'This room needs a password.');
        }
      }
      this.enter(room, m.name, m.mods);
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
      if (this.state !== was) gameState(this.room);
      roomsChanged();
    } else if (m.t === 'signal' && this.id) {
      const s = JSON.stringify({ t: 'signal', from: this.id, data: m.data });
      if (s.length < 16384) this.room.members.get(String(m.to))?.sendText(s);
    } else if (m.t === 'info' && this.id) {
      const s = JSON.stringify({ t: 'info', from: this.id, data: m.data });
      if (s.length < 2048) {
        for (const c of this.room.members.values()) if (c !== this) c.sendText(s);
        const d = m.data || {}, num = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' ? o : {}).filter(([, v]) => Number.isFinite(v)).slice(0, 8));
        this.info = { rtt: num(d.rtt), fps: Number.isFinite(d.fps) ? d.fps : undefined,
          links: Object.fromEntries(Object.entries(d.links && typeof d.links === 'object' ? d.links : {}).filter(([, v]) => ['direct', 'turn', 'relay'].includes(v)).slice(0, 8)) };
      }
    } else if (m.t === 'race' && this.id) {
      const room = this.room;
      if (room.ownerId !== this.id || room.phase === 'launch' || room.phase === 'racing') return;
      const changed = changeRace(room.race, m.race);
      if (!changed.length) return;
      for (const c of room.members.values()) c.json({ t: 'race', race: room.race });
      raceChanged(room, this.name, changed); ownerHere(room, this);
      roomsChanged();
    } else if (m.t === 'me' && this.id) {
      const was = !!this.ready, out = changeMe(this, m);
      if (!Object.keys(out).length) return;
      if (this.ready && !modsOk(this.room, this)) {              // Ready (or still) with the other Mods setting
        this.ready = false;
        this.json({ t: 'chat', line: { sys: true, ts: Date.now(), text: `This room races with Mods ${this.room.mods ? 'on' : 'off'}: turn them ${this.room.mods ? 'on' : 'off'} in Options to race here.` } });
      }
      for (const c of this.room.members.values()) c.json({ t: 'me', id: this.id, ...memberView(this) });
      if (!!this.ready !== was) { say(this.room, `${this.name} is ${this.ready ? 'ready' : 'not ready'}.`); recount(this.room, this.ready); roomsChanged(); }
      else if ('car' in out || 'trans' in out || 'color' in out) ownerHere(this.room, this);
      if ('mods' in out && this.room.phase === 'launch') gameState(this.room);   // a player in the launch with the other Mods now: it's off
    } else if (m.t === 'name' && this.id) {
      // a new name while in the room: a player with a key gets the name its key has now (set over
      // /__name), anyone else the one sent, if it's allowed and not another player's
      let n;
      if (players && this.p) n = players.nameOf(this.p);
      else {
        n = cleanName(m.name);
        if (!n || badName(n) || (players && players.nameState(n).state === 'taken')) return;
      }
      if (!n || n === this.name) return;
      const old = this.name;
      this.name = n; if (this.p) this.playerName = n;
      if (this.room.ownerId === this.id) this.room.owner = n;
      for (const c of this.room.members.values()) c.json({ t: 'name', id: this.id, name: n });
      say(this.room, `${old} is now ${n}.`);
      roomsChanged();
    } else if (m.t === 'auto' && this.id) {
      // only from a player in the launch going on, about that launch (a late word from one the
      // room called off would count for the next)
      const st = Number(m.state), l = this.room.launch;
      if (!l || m.launch !== l.id || !l.seats.includes(this.id)) return;
      if (!Number.isInteger(st) || st < 0 || st > 9 || st === this.auto) return;
      this.auto = st;
      for (const c of this.room.members.values()) if (c !== this) c.json({ t: 'auto', id: this.id, state: st });
      autoWord(this.room, this, st);
    } else if (m.t === 'results' && this.id) {
      raceResults(this.room, this, m);
    } else if (m.t === 'chat' && this.id) {
      const line = chatLine(this, m.text);
      if (line) { addChat(this.room, line); ownerHere(this.room, this); }
    } else if ((m.t === 'go' || m.t === 'hold') && this.id && this.room.ownerId === this.id) {
      (m.t === 'go' ? go : hold)(this.room, this.name);
    } else if (m.t === 'pin' && this.id && this.room.ownerId === this.id) {
      const id = m.id == null ? null : String(m.id);
      if (id !== null && !this.room.members.has(id)) return;
      this.room.pin = id;
      say(this.room, id ? `${this.room.members.get(id).name} will host.` : 'The site picks the host again.');
      sendPhase(this.room);
    } else if (m.t === 'kick' && this.id && this.room.ownerId === this.id) {
      const c = this.room.members.get(String(m.id));
      if (!c || c === this) return;
      this.room.kicked.set(c.p || c.label, Date.now() + 10 * 60e3);
      if (this.room.kicked.size > 200) this.room.kicked.clear();
      c.json({ t: 'kicked' });
      say(this.room, `${this.name} removed ${c.name} from the room.`);
      c.gone(true);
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
    for (const k of ['id', 'room', 'name', 'p', 'rtt', 'state', 'gameSince', 'bin', 'binClient', 'car', 'trans', 'color', 'ready', 'dl', 'mods', 'auto', 'info', 'chatLast', 'chatText', 'chatTimes']) this[k] = old[k];
    this.cc ||= old.cc;
    if (this.binClient) this.binClient.binFor = this;
    this.token = randomBytes(12).toString('hex'); tokens.set(this.token, this);
    this.room.members.set(this.id, this);
    const away = old.awaySince ? Date.now() - old.awaySince : 0;
    Object.assign(old, { id: null, room: null, token: null, bin: null, binClient: null });
    old.close('replaced by a resumed connection');                 // if it was still open
    const peers = [...this.room.members.values()].filter((c) => c !== this).map((c) => ({ id: c.id, name: c.name, state: c.state, cc: c.cc }));
    this.json({ t: 'welcome', resumed: true, id: this.id, room: this.room.code, info: roomInfo(this.room), peers, token: this.token, cc: this.cc, lobby: lobbyState(this.room) });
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
  gone(kicked = false) {
    if (!this.id) return;
    clearTimeout(this.awayTimer); this.awayTimer = null;
    if (this.state === 'game' && this.gameSince) logPlay(this.name, (Date.now() - this.gameSince) / 1000, this.p);
    tokens.delete(this.token); this.token = null; this.bin = null;
    const room = this.room;
    room.members.delete(this.id);
    for (const c of room.members.values()) c.json({ t: 'leave', id: this.id });
    if (room.members.size) {
      if (!kicked) say(room, `${this.name} left.`);
      memberLeft(room, this);
    } else { stopTimers(room); rooms.delete(room.code); }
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
  const refused = notOurPage(req, { ws: true }) ? `not this site's page: ${clean(req.headers.origin, 60) || 'no Origin'}, ${clean(req.headers['user-agent'], 40) || 'no User-Agent'}` : clientCount >= LIMIT.clients ? 'server full'
    : (perIp.get(ip) || 0) >= LIMIT.perIp ? `${LIMIT.perIp} connections from one address already` : '';
  if (refused) {
    countTurnedAway(refusals, refused);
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
  // site: pages open on this server right now (each page's socket watches the room list)
  return { racing, lobby, site: watchers.size, rooms: [...rooms.values()].filter((r) => r.listed).length, names: names.slice(0, 40) };
}
