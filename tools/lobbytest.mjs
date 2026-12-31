// Regression tests for the online room as a lobby (web/lobby.mjs, web/relay.mjs, web/net.js):
// launches called off, a launch missed while reconnecting, Ready in a fresh room, Quick Race's
// choice of room, and the room's Mods setting. Dev only, no browser and no game:
//   node tools/lobbytest.mjs
// The relay runs in this process on a free local port; the players are plain WebSockets.
import { createServer } from 'node:http';
import { handleUpgrade, LIMIT, servedBuild } from '../web/relay.mjs';
import { LOBBY, AUTO_RACING } from '../web/lobby.mjs';
import { Net } from '../web/net.js';

LIMIT.perIp = 1000; LIMIT.clients = 1000;
// the relay takes only this site's page (relay.mjs notOurPage) and the game build it served
// (servedBuild): the players here look like that page, with that build
const BUILD = 'test:00000000';
servedBuild(BUILD);
const socks = [];                                                // the server's end of each player's socket (drop())
const server = createServer().on('upgrade', (req, sock) => {
  socks.push(sock);
  req.headers.origin = `http://${req.headers.host}`; req.headers['user-agent'] = 'Mozilla/5.0 (lobbytest)';
  handleUpgrade(req, sock);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `ws://127.0.0.1:${server.address().port}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0, passed = 0;
const check = (ok, what) => { if (ok) passed++; else { failed++; console.log(`  FAIL ${what}`); } };

// a player: its socket, everything it was sent, and a way to wait for a message
async function player(name) {
  const ws = new WebSocket(url);
  const p = { name, ws, got: [], id: null, room: null, waiters: [] };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data); p.got.push(m);
    for (const w of [...p.waiters]) if (w.test(m)) { p.waiters.splice(p.waiters.indexOf(w), 1); w.done(m); }
  };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  p.sock = socks.at(-1);
  p.drop = () => p.sock.destroy();                               // the connection lost, not closed: the place is kept
  p.send = (o) => ws.send(JSON.stringify(['create', 'hello', 'quick'].includes(o.t) && !('build' in o) ? { ...o, build: BUILD } : o));
  p.wait = (test, ms = 5000) => new Promise((done, fail) => {
    const old = p.got.find(test); if (old) return done(old);
    const w = { test, done: (m) => { clearTimeout(w.t); done(m); } };
    w.t = setTimeout(() => { p.waiters.splice(p.waiters.indexOf(w), 1); fail(new Error(`${name}: no message in ${ms} ms`)); }, ms);
    p.waiters.push(w);
  });
  p.since = () => { p.got = []; };
  p.welcome = async (msg) => { p.since(); p.send(msg); const w = await p.wait((m) => m.t === 'welcome' || m.t === 'error'); if (w.t === 'error') throw new Error(w.error); p.id = w.id; p.room = w.room; p.token = w.token; return w; };
  p.close = () => ws.close();
  return p;
}
const phase = (p, ph, ms) => p.wait((m) => m.t === 'phase' && m.phase === ph, ms);
const chatHas = (p, text, ms) => p.wait((m) => m.t === 'chat' && m.line?.text?.includes(text), ms);
// a room of the given players (the first makes it), everyone ready, the owner starts at once
async function launched(ps, opts = {}) {
  await ps[0].welcome({ t: 'create', room: { name: 'test', listed: opts.listed ?? false }, name: ps[0].name, mods: opts.mods });
  for (const p of ps.slice(1)) await p.welcome({ t: 'hello', room: ps[0].room, name: p.name, mustExist: true, mods: opts.mods });
  if (opts.ready === false) return;
  for (const p of ps) { p.since(); p.send({ t: 'me', ready: true }); }
  await phase(ps[0], 'countdown');
  ps[0].send({ t: 'go' });
  return (await phase(ps[0], 'launch', 6000)).launch;
}
async function test(name, f) {
  console.log(name);
  const made = [];
  try { await f((n) => player(n).then((p) => (made.push(p), p))); } catch (e) { failed++; console.log(`  FAIL ${e.message}`); }
  for (const p of made) p.close();
  await sleep(100);
}

await test('a launch is racing once a game says its race is loaded, not when the game has loaded', async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  const l = await launched([a, b]);
  a.since(); a.send({ t: 'state', state: 'game' }); b.send({ t: 'state', state: 'game' });
  await sleep(300);
  check(!a.got.some((m) => m.t === 'phase' && m.phase === 'racing'), 'loading the game alone makes it racing');
  (l.host === a.id ? a : b).send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  await phase(a, 'racing');
  check(true, 'racing');
});

await test("a guest's race doesn't make the launch racing: its host leaving still calls it off", async (mk) => {
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  const l = await launched([a, b, c]);
  const host = [a, b, c].find((p) => p.id === l.host), rest = [a, b, c].filter((p) => p !== host);
  for (const p of [a, b, c]) p.send({ t: 'state', state: 'game' });
  rest[0].since(); rest[0].send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  await sleep(300);
  check(!rest[0].got.some((m) => m.t === 'phase' && m.phase === 'racing'), "racing on a guest's word");
  host.close();
  await phase(rest[0], 'waiting');
  await chatHas(rest[0], 'its host left');
  check(true, 'called off');
});

await test('a late word from a launch the room called off, or from a player not in the launch, does not count', async (mk) => {
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  await a.welcome({ t: 'create', room: { name: 'test', listed: false }, name: 'Anna' });
  for (const p of [b, c]) await p.welcome({ t: 'hello', room: a.room, name: p.name, mustExist: true });
  const launch = async () => {
    a.since(); a.send({ t: 'me', ready: true }); b.send({ t: 'me', ready: true });   // Carl watches
    await phase(a, 'countdown'); a.send({ t: 'go' });
    return (await phase(a, 'launch', 6000)).launch;
  };
  LOBBY.launchMs = 300;                                          // the first launch: off by its timer
  const l1 = await launch();
  await phase(a, 'waiting', 3000); LOBBY.launchMs = 120e3;
  const l2 = await launch();
  check(l2.id !== l1.id, 'a new launch');
  const host = l2.host === a.id ? a : b, watch = host === a ? b : a;
  watch.since();
  host.send({ t: 'auto', state: AUTO_RACING, launch: l1.id });   // the race called off, late
  c.send({ t: 'auto', state: AUTO_RACING, launch: l2.id });      // not in it
  host.send({ t: 'auto', state: AUTO_RACING });                  // no launch said
  await sleep(300);
  check(!watch.got.some((m) => m.t === 'phase' && m.phase === 'racing'), "racing on a word that isn't the launch's");
  check(!watch.got.some((m) => m.t === 'auto'), "a word that isn't the launch's went to the room");
  host.send({ t: 'auto', state: AUTO_RACING, launch: l2.id });
  await phase(watch, 'racing');
  check(true, "racing on the host's word");
});

await test("the host's Racing sent again after a resume counts; the same again does nothing", async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  const l = await launched([a, b]);
  const host = l.host === a.id ? a : b, other = host === a ? b : a;
  // the host's socket drops; a new one takes its place back (net.js resume)
  host.drop(); await sleep(150);
  const h2 = await mk('Anna again');
  h2.since(); h2.send({ t: 'resume', token: host.token });
  const w = await h2.wait((m) => m.t === 'welcome');
  check(w.resumed && w.lobby.phase === 'launch' && w.lobby.launch.id === l.id, 'the launch is still there after the resume');
  other.since();
  h2.send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  h2.send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  await phase(other, 'racing');
  await sleep(200);
  check(other.got.filter((m) => m.t === 'auto').length === 1, `the same word twice went out ${other.got.filter((m) => m.t === 'auto').length} times`);
});

await test('the launch is off when its host leaves', async (mk) => {
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  const l = await launched([a, b, c]);
  const host = [a, b, c].find((p) => p.id === l.host), rest = [a, b, c].filter((p) => p !== host);
  for (const p of rest) p.send({ t: 'state', state: 'game' });
  rest[0].since(); host.close();
  await phase(rest[0], 'waiting');
  await chatHas(rest[0], 'its host left');
  const me = rest[0].got.filter((m) => m.t === 'me' && m.id === rest[0].id).at(-1);
  check(me && me.ready === false, 'its players are not ready any more');
});

await test('the launch is off with fewer than 2 players left in it', async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  const l = await launched([a, b]);
  const host = [a, b].find((p) => p.id === l.host), other = host === a ? b : a;
  host.send({ t: 'state', state: 'game' });
  host.since(); other.close();
  await phase(host, 'waiting');
  await chatHas(host, 'fewer than 2');
  check(true, 'called off');
});

await test('the launch is off when no race starts in time', async (mk) => {
  LOBBY.launchMs = 600;
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  await launched([a, b]);
  a.send({ t: 'state', state: 'game' }); b.send({ t: 'state', state: 'game' });
  await phase(a, 'waiting', 3000);
  await chatHas(a, "didn't start");
  LOBBY.launchMs = 120e3;
  check(true, 'timed out');
});

await test('Ready does not come along into another room on the same socket', async (mk) => {
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  await a.welcome({ t: 'create', room: { name: 'A', listed: false }, name: 'Anna' });
  a.send({ t: 'me', ready: true }); await a.wait((m) => m.t === 'me' && m.id === a.id && m.ready);
  a.send({ t: 'leave' }); await sleep(100);
  await b.welcome({ t: 'create', room: { name: 'B', listed: false }, name: 'Bert' });
  b.send({ t: 'me', ready: true }); await sleep(100);
  const w = await a.welcome({ t: 'hello', room: b.room, name: 'Anna', mustExist: true });
  check(w.lobby.members[a.id]?.ready === false, 'ready in the new room without a click');
  b.since(); await sleep(400);
  check(!b.got.some((m) => m.t === 'phase' && m.phase === 'countdown'), 'a countdown started with the carried-over Ready');
  void c;
});

await test('Quick Race: a room whose player drives alone, after the rooms where nobody does, never one that races', async (mk) => {
  const [a, b, c, q] = [await mk('Anna'), await mk('Bert'), await mk('Cara'), await mk('Quin')];
  const quick = async () => { q.send({ t: 'leave' }); await sleep(100); return (await q.welcome({ t: 'quick', name: 'Quin', mods: false })).room; };
  await a.welcome({ t: 'create', room: { name: 'solo', listed: true }, name: 'Anna', mods: false });
  await c.welcome({ t: 'hello', room: a.room, name: 'Cara', mustExist: true, mods: false });
  a.send({ t: 'state', state: 'game' });                         // Start Game, not the room's launch
  await b.welcome({ t: 'create', room: { name: 'open', listed: true }, name: 'Bert', mods: false });
  await sleep(100);
  check(await quick() === b.room, 'the fuller room, with a player driving alone, came before the one that waits');
  b.close(); q.send({ t: 'leave' }); await sleep(100);
  check(await quick() === a.room, 'a new room instead of the one whose player drives alone');
  q.send({ t: 'leave' }); c.send({ t: 'state', state: 'game' }); await sleep(100);
  check(await quick() !== a.room, 'a room with two in the game');
});

await test('the room list: racing for a race, driving alone for one player in the game on their own', async (mk) => {
  const [w, a, b, c] = [await mk('Wendy'), await mk('Anna'), await mk('Bert'), await mk('Cara')];
  const tags = async () => { await sleep(400); w.since(); w.send({ t: 'list' }); const r = (await w.wait((m) => m.t === 'rooms')).rooms.find((r) => r.code === a.room); return `${r.racing} ${r.alone}`; };
  const state = (p, state) => p.send({ t: 'state', state });
  await a.welcome({ t: 'create', room: { name: 'solo', listed: true }, name: 'Anna', mods: false });
  check(await tags() === 'false false', 'a room that waits');
  state(a, 'game');                                              // Start Game, not the room's launch
  check(await tags() === 'false true', 'one player in the game alone');
  await b.welcome({ t: 'hello', room: a.room, name: 'Bert', mustExist: true, mods: false });
  await c.welcome({ t: 'hello', room: a.room, name: 'Cara', mustExist: true, mods: false });
  check(await tags() === 'false true', 'two more came');
  for (const p of [b, c]) { p.since(); p.send({ t: 'me', ready: true }); }
  await phase(b, 'countdown');
  check(true, 'the others can race without the one who drives');
  state(b, 'game');
  check(await tags() === 'true false', 'two in the game from its own menus');
  state(a, 'lobby'); state(b, 'lobby');
  for (const p of [b, c]) { p.send({ t: 'me', ready: false }); }
  await sleep(100); for (const p of [b, c]) { p.since(); p.send({ t: 'me', ready: true }); }
  a.send({ t: 'go' });
  const l = (await phase(b, 'launch', 6000)).launch;
  check(!l.seats.includes(a.id) && await tags() === 'true false', 'the room\'s launch');
});

await test('others ready, the owner not: the race waits for the owner', async (mk) => {
  const [a, b, c] = [await mk('Olga'), await mk('Bert'), await mk('Cara')], left = async (p) => (await phase(p, 'countdown')).left;
  await a.welcome({ t: 'create', room: { name: 'owner' }, name: 'Olga', mods: false });
  for (const p of [b, c]) await p.welcome({ t: 'hello', room: a.room, name: p.name, mustExist: true, mods: false });
  const all = (o) => { for (const p of [a, b, c]) { p.since(); if (p !== a) p.send({ t: 'me', ...o }); } };
  LOBBY.ownerMs = 60e3; all({ ready: true });
  const ph = await phase(b, 'countdown');
  check(ph.wait === true && ph.left > 55e3, `it waits for the owner (wait ${ph.wait}, ${ph.left} ms)`);
  await chatHas(b, 'the race waits for Olga');
  b.since(); a.send({ t: 'me', ready: true });
  const p2 = await phase(b, 'countdown'); check(p2.wait === false && p2.left <= 5e3, 'the owner ready too: everyone is, 5 seconds');
  b.since(); a.send({ t: 'me', ready: false });
  const p3 = await phase(b, 'countdown'); check(p3.wait === true && p3.left > 55e3, 'the owner not ready after all: it waits again');
  // the owner says: without me
  b.since(); a.send({ t: 'go' }); const l = (await phase(b, 'launch', 6000)).launch;
  check(l.seats.length === 2 && !l.seats.includes(a.id), 'Start without me');
  check(!b.got.some((m) => m.t === 'chat' && /away/.test(m.line?.text)), 'nobody was away');
});
await test('two ready of four, the owner one of them: 20 seconds, as ever; the owner away: without them', async (mk) => {
  const [a, b, c, d] = [await mk('Olga'), await mk('Bert'), await mk('Cara'), await mk('Dina')];
  await a.welcome({ t: 'create', room: { name: 'owner2' }, name: 'Olga', mods: false });
  for (const p of [b, c, d]) await p.welcome({ t: 'hello', room: a.room, name: p.name, mustExist: true, mods: false });
  b.since(); a.send({ t: 'me', ready: true }); b.send({ t: 'me', ready: true });
  const ph = await phase(b, 'countdown'); check(!ph.wait && ph.left > 15e3 && ph.left <= 20e3, `20 seconds (${ph.left})`);
  a.send({ t: 'me', ready: false }); b.send({ t: 'me', ready: false }); await phase(b, 'waiting');
  // the owner chats now and then: here, so the race keeps waiting; then nothing more
  LOBBY.ownerMs = 1500; b.since(); for (const p of [b, c]) p.send({ t: 'me', ready: true });
  await phase(b, 'countdown'); await sleep(1100); a.send({ t: 'chat', text: 'one moment' }); await sleep(1000);
  check(!b.got.some((m) => m.t === 'phase' && m.phase === 'launch'), 'a word from the owner: it waits on');
  const l = (await phase(b, 'launch', 3000)).launch; check(l.seats.length === 2 && !l.seats.includes(a.id), 'the owner away: the others race');
  check(b.got.some((m) => m.t === 'chat' && /Olga seems to be away/.test(m.line?.text)), 'and it says so');
  LOBBY.ownerMs = 120e3;
});
await test('the owner leaves while the others wait: the next one runs the room', async (mk) => {
  const [a, b, c] = [await mk('Olga'), await mk('Bert'), await mk('Cara')];
  await a.welcome({ t: 'create', room: { name: 'owner3' }, name: 'Olga', mods: false });
  for (const p of [b, c]) await p.welcome({ t: 'hello', room: a.room, name: p.name, mustExist: true, mods: false });
  for (const p of [b, c]) p.send({ t: 'me', ready: true });
  await b.wait((m) => m.t === 'phase' && m.wait); b.since(); a.send({ t: 'leave' });
  const ph = await b.wait((m) => m.t === 'phase' && m.phase === 'countdown' && !m.wait, 3000); check(ph.owner === b.id && ph.left <= 5e3, `everybody left is ready: 5 seconds (${ph.left})`);
});
await test("the room's Mods setting: Quick Race, Ready, and a change after Ready", async (mk) => {
  const [a, b, q] = [await mk('Anna'), await mk('Bert'), await mk('Quin')];
  await a.welcome({ t: 'create', room: { name: 'plain', listed: true }, name: 'Anna', mods: false });
  check((await a.wait((m) => m.t === 'welcome')).lobby.mods === false, 'the room has its creator\'s setting');
  const w = await q.welcome({ t: 'quick', name: 'Quin', mods: true });
  check(w.room !== a.room, 'Quick Race put a player with Mods on in a room with them off');
  await b.welcome({ t: 'hello', room: a.room, name: 'Bert', mustExist: true, mods: true });   // an invite link
  b.send({ t: 'me', mods: true }); b.since(); b.send({ t: 'me', ready: true });
  await chatHas(b, 'Mods off');
  await sleep(100);
  check(!b.got.some((m) => m.t === 'me' && m.id === b.id && m.ready), 'Ready with Mods on in a room with them off');
  b.send({ t: 'me', mods: false }); b.send({ t: 'me', ready: true });
  await b.wait((m) => m.t === 'me' && m.id === b.id && m.ready);
  b.since(); b.send({ t: 'me', mods: true });                    // Mods switched on after Ready
  await b.wait((m) => m.t === 'me' && m.id === b.id && m.ready === false);
  check(true, 'unready after switching Mods on');
});

await test('each way into a room takes the Mods setting the page came with, also on a socket used before', async (mk) => {
  const [a, b, q] = [await mk('Anna'), await mk('Bert'), await mk('Quin')];
  const own = (w, p) => w.lobby.members[p.id]?.mods;
  let w = await a.welcome({ t: 'create', room: { name: 'on', listed: false }, name: 'Anna', mods: true });
  check(own(w, a) === true && w.lobby.mods === true, `Create: ${own(w, a)}, room ${w.lobby.mods}`);
  w = await b.welcome({ t: 'hello', room: a.room, name: 'Bert', mustExist: true, mods: true });
  check(own(w, b) === true, `Join with Mods on: ${own(w, b)}`);
  b.send({ t: 'leave' }); await sleep(100);
  await q.welcome({ t: 'create', room: { name: 'off', listed: true }, name: 'Quin', mods: false });
  w = await b.welcome({ t: 'hello', room: q.room, name: 'Bert', mustExist: true, mods: false });   // the same socket, Mods off now
  check(own(w, b) === false, `Join again with Mods off: ${own(w, b)}`);
  b.send({ t: 'me', ready: true });
  await b.wait((m) => m.t === 'me' && m.id === b.id && m.ready);
  check(true, 'Ready in the room with Mods off');
  b.send({ t: 'leave' }); await sleep(100);
  w = await b.welcome({ t: 'quick', name: 'Bert', mods: true });
  check(own(w, b) === true && w.room !== q.room, `Quick Race with Mods on: ${own(w, b)}, ${w.room === q.room ? 'the room with them off' : 'another room'}`);
  b.send({ t: 'leave' }); await sleep(100);
  w = await b.welcome({ t: 'hello', room: a.room, name: 'Bert', mustExist: true, mods: false });  // an invite link with Mods off
  check(own(w, b) === false, `Join with Mods off: ${own(w, b)}`);
  b.since(); b.send({ t: 'me', ready: true });
  await chatHas(b, 'Mods on');
  check(!b.got.some((m) => m.t === 'me' && m.id === b.id && m.ready), 'Ready with Mods off in a room with them on');
});

await test('Mods switched as the countdown runs out: that player is not in the launch', async (mk) => {
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  await a.welcome({ t: 'create', room: { name: 'test', listed: false }, name: 'Anna', mods: false });
  for (const p of [b, c]) await p.welcome({ t: 'hello', room: a.room, name: p.name, mustExist: true, mods: false });
  for (const p of [a, b, c]) p.send({ t: 'me', ready: true });
  await phase(a, 'countdown'); a.send({ t: 'go' });
  await sleep(2800);                                             // (go: 3 s)
  c.send({ t: 'me', mods: true });
  const l = (await phase(a, 'launch', 3000)).launch;
  check(l.seats.length === 2 && !l.seats.includes(c.id), `the launch has ${l.seats.length} players${l.seats.includes(c.id) ? ', Carl with Mods on among them' : ''}`);
});

await test('Mods switched by a player in the launch: the launch is off, everyone ready again', async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  await launched([a, b], { mods: false });
  a.since(); b.send({ t: 'me', mods: true });
  await phase(a, 'waiting');
  await chatHas(a, 'Bert has Mods on now');
  const me = a.got.filter((m) => m.t === 'me' && m.id === a.id).at(-1);
  check(me && me.ready === false, 'not ready after the launch is off');
});

await test('another game build is refused on Create, Join and Quick Race', async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  await a.welcome({ t: 'create', room: { name: 'ok', listed: true }, name: 'Anna', mods: false });
  for (const msg of [{ t: 'create', room: { name: 'x', listed: false }, name: 'Bert' }, { t: 'hello', room: a.room, name: 'Bert', mustExist: true }, { t: 'quick', name: 'Bert' }]) {
    b.since(); b.send({ ...msg, build: 'other:11111111' });
    const e = await b.wait((m) => m.t === 'error' || m.t === 'welcome');
    check(e.t === 'error' && e.code === 'version', `${msg.t} with another build: ${e.t} ${e.code || ''}`);
  }
});

// players with keys (players.mjs), in a folder of their own for these tests only
{
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { randomBytes } = await import('node:crypto');
  const { createPlayers } = await import('../web/players.mjs');
  const { setPlayers } = await import('../web/relay.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'lobbytest-players-'));
  setPlayers(createPlayers(dir, { watch: false }));
  const key = () => randomBytes(32).toString('hex');
  await test('an owner who reloads the page (new options for the game) gets the room back', async (mk) => {
    const ka = key(), kb = key();
    const [a, b] = [await mk('Ola'), await mk('Piotr')];
    await a.welcome({ t: 'create', room: { name: 'test', listed: false }, name: 'Ola', k: ka });
    await b.welcome({ t: 'hello', room: a.room, name: 'Piotr', mustExist: true, k: kb });
    a.send({ t: 'pin', id: a.id }); await b.wait((m) => m.t === 'phase' && m.pin === a.id);
    b.since(); a.close();                                          // the page goes away (a reload)
    check((await b.wait((m) => m.t === 'phase' && m.owner === b.id)).pin === null, 'the other player runs the room meanwhile, no picked host');
    const a2 = await mk('Ola');
    b.since();
    await a2.welcome({ t: 'hello', room: a.room, name: 'Ola', mustExist: true, k: ka });
    const ph = await b.wait((m) => m.t === 'phase' && m.owner === a2.id, 3000).catch(() => null);
    check(ph, 'the owner back from the reload runs the room again');
    check(ph?.pin === a2.id, 'and is the picked host again');
    await chatHas(b, 'Ola runs the room again.').catch(() => check(false, 'the room says so'));
    // anyone else coming in doesn't get it
    const c = await mk('Rafal'); b.since(); a2.close();
    await b.wait((m) => m.t === 'phase' && m.owner === b.id);
    await c.welcome({ t: 'hello', room: a.room, name: 'Rafal', mustExist: true, k: key() });
    await sleep(300);
    check(!b.got.some((m) => m.t === 'phase' && m.owner === c.id), 'another player coming in is not made the owner');
  });
  await test("the owner's place lapses: back after LOBBY.backMs, the room stays with the other player", async (mk) => {
    const was = LOBBY.backMs; LOBBY.backMs = 200;
    const ka = key();
    const [a, b] = [await mk('Ewa'), await mk('Jan')];
    await a.welcome({ t: 'create', room: { name: 'test', listed: false }, name: 'Ewa', k: ka });
    await b.welcome({ t: 'hello', room: a.room, name: 'Jan', mustExist: true, k: key() });
    b.since(); a.close();
    await b.wait((m) => m.t === 'phase' && m.owner === b.id);
    await sleep(400);
    const a2 = await mk('Ewa'); b.since();
    await a2.welcome({ t: 'hello', room: a.room, name: 'Ewa', mustExist: true, k: ka });
    await sleep(300);
    check(!b.got.some((m) => m.t === 'phase' && m.owner === a2.id), 'too late: Jan keeps the room');
    LOBBY.backMs = was;
  });
  setPlayers(null);
  rmSync(dir, { recursive: true, force: true });
}

await test("each player's game options reach the room: on joining and when they change", async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  await a.welcome({ t: 'create', room: { name: 'test', listed: false }, name: 'Anna' });
  a.send({ t: 'me', aids: { instant: true, gears: false, tuning: true, extra: 1 } });
  await a.wait((m) => m.t === 'me' && m.id === a.id);
  const w = await b.welcome({ t: 'hello', room: a.room, name: 'Bert', mustExist: true });
  const seen = w.lobby?.members?.[a.id]?.aids;
  check(seen && seen.instant === true && seen.gears === false && seen.tuning === true && !('extra' in seen), `Bert sees Anna's options on the way in: ${JSON.stringify(seen)}`);
  b.since(); a.send({ t: 'me', aids: { instant: false, gears: true, tuning: false } });
  const m = await b.wait((x) => x.t === 'me' && x.id === a.id).catch(() => null);
  check(m?.aids?.gears === true && m.aids.instant === false, 'and the change');
  a.send({ t: 'me', aids: 'all of them' });
  await sleep(200);
  check(!b.got.some((x) => x.t === 'me' && x.id === a.id && typeof x.aids === 'string'), 'nonsense is not passed on');
});

await test("the owner picks another player to host, and the launch goes to them", async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  await a.welcome({ t: 'create', room: { name: 'test', listed: false }, name: 'Anna' });
  await b.welcome({ t: 'hello', room: a.room, name: 'Bert', mustExist: true });
  a.since(); b.since();
  a.send({ t: 'pin', id: b.id });
  const ph = await b.wait((m) => m.t === 'phase' && m.pin === b.id, 3000).catch(() => null);
  check(ph, `no phase with the pin: ${JSON.stringify(b.got.slice(-3))}`);
  b.send({ t: 'pin', id: b.id });                                  // not the owner: ignored
  for (const p of [a, b]) p.send({ t: 'me', ready: true });
  await phase(a, 'countdown'); a.send({ t: 'go' });
  const l = (await phase(a, 'launch', 6000)).launch;
  check(l.host === b.id, `the launch went to ${l.host === a.id ? 'the owner' : l.host}`);
});

await test('a manifest without its fields is never served; a real new build is, and the old one keeps its grace', async (mk) => {
  const tryWith = async (p, build) => {
    p.since(); p.send({ t: 'create', room: { name: 'x', listed: false }, name: p.name, build });
    const e = await p.wait((m) => m.t === 'error' || m.t === 'welcome');
    if (e.t === 'welcome') { p.send({ t: 'leave' }); await sleep(100); }
    return e.t === 'welcome' ? 'in' : e.code;
  };
  const p = await mk('Anna');
  servedBuild(':'); servedBuild('2026-12-04T00:00:00Z:'); servedBuild('nohash');   // {} and broken manifests
  check(await tryWith(p, ':') === 'version', 'a room for the build ":"');
  check(await tryWith(p, BUILD) === 'in', 'the good build lost its rooms to a broken manifest');
  const NEW = '2026-12-04T01:00:00Z:abcdef12';
  servedBuild(NEW);                                               // a real rebuild
  check(await tryWith(p, NEW) === 'in', 'the new build');
  check(await tryWith(p, BUILD) === 'in', 'the replaced build within its grace');
  servedBuild(BUILD);                                             // back, for the tests after
});

// net.js: a launch reaches the page once, live or from the room a reconnect brings back
await test('a launch missed while reconnecting starts once, and one already handled does not again', async () => {
  const n = new Net(); n.send = () => {};
  const seen = [];
  n.addEventListener('launch', (e) => seen.push(e.detail.id));
  const lobby = (launch, ph = 'launch') => ({ phase: ph, launch, members: {}, chat: [], race: {} });
  const L = (id) => ({ id, host: 'h', seats: ['me', 'h'], race: {} });
  n.onMessage({ t: 'welcome', id: 'me', room: 'r', info: {}, token: 't', peers: [], lobby: lobby(null, 'waiting') });
  n.onMessage({ t: 'phase', phase: 'launch', launch: L('one') });
  n.onMessage({ t: 'phase', phase: 'launch', launch: L('one') });
  check(seen.join() === 'one', `live launch: ${seen.join() || 'none'}`);
  // away before the launch: the resumed room has it
  n.lostAt = Date.now() - 1000;
  n.onMessage({ t: 'welcome', resumed: true, id: 'me', token: 't2', info: {}, peers: [], lobby: lobby(L('two')) });
  check(seen.join() === 'one,two', `launch while away: ${seen.join()}`);
  // away after the launch was handled: nothing again
  n.lostAt = Date.now() - 1000;
  n.onMessage({ t: 'welcome', resumed: true, id: 'me', token: 't3', info: {}, peers: [], lobby: lobby(L('two')) });
  n.onMessage({ t: 'phase', phase: 'launch', launch: L('two') });
  check(seen.join() === 'one,two', `handled launch again: ${seen.join()}`);
  // a launch that is already racing when we're back: too late to join
  n.lostAt = Date.now() - 1000;
  n.onMessage({ t: 'welcome', resumed: true, id: 'me', token: 't4', info: {}, peers: [], lobby: lobby(L('three'), 'racing') });
  check(seen.join() === 'one,two', `racing launch started: ${seen.join()}`);
  // new in a room during a launch: not ours
  const m = new Net(); m.send = () => {}; let got = 0;
  m.addEventListener('launch', () => got++); m.addEventListener('launch-other', () => got++);
  m.onMessage({ t: 'welcome', id: 'me', room: 'r', info: {}, token: 't', peers: [], lobby: lobby(L('four')) });
  check(got === 0, 'a newcomer got the launch going on');
});

await test("net.js: the autopilot's word lost while away goes again after a resume, once", async () => {
  const n = new Net(); const sent = []; n.send = (o) => sent.push(o);
  const L = { id: 'L1', host: 'me', seats: ['me', 'h'], race: {} };
  const lobby = (auto, launch = L) => ({ phase: 'launch', launch, members: { me: { auto }, h: {} }, chat: [], race: {} });
  n.onMessage({ t: 'welcome', id: 'me', room: 'r', info: {}, token: 't', peers: [], lobby: lobby(0, null) });
  n.lobby = lobby(0);
  n.setAuto(4, 'L1');                                           // Ready, reached while the socket was down
  sent.length = 0;
  n.lostAt = Date.now() - 1000;
  n.onMessage({ t: 'welcome', resumed: true, id: 'me', token: 't2', info: {}, peers: [], lobby: lobby(0) });
  check(sent.filter((o) => o.t === 'auto').map((o) => `${o.state}:${o.launch}`).join() === '4:L1', `after a resume: ${JSON.stringify(sent.filter((o) => o.t === 'auto'))}`);
  sent.length = 0;
  n.lostAt = Date.now() - 1000;                                 // resumed again: the room has it now
  n.onMessage({ t: 'welcome', resumed: true, id: 'me', token: 't3', info: {}, peers: [], lobby: lobby(4) });
  check(!sent.some((o) => o.t === 'auto'), 'sent again though the room had it');
  n.lostAt = Date.now() - 1000;                                 // the launch is over: not again
  n.onMessage({ t: 'welcome', resumed: true, id: 'me', token: 't4', info: {}, peers: [], lobby: lobby(0, { ...L, id: 'L2' }) });
  check(!sent.some((o) => o.t === 'auto'), 'sent for another launch');
});

await test('a guest that never got into the race (45 s fallback) does not hold the room: the race ends and the next countdown starts', async (mk) => {
  LOBBY.lateMs = 600;
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  const l = await launched([a, b, c]);
  const all = [a, b, c], host = all.find((p) => p.id === l.host), rest = all.filter((p) => p !== host);
  const [inIt, missed] = rest;
  for (const p of all) p.send({ t: 'state', state: 'game' });
  missed.send({ t: 'auto', state: 3, launch: l.id });             // joined the game's lobby, the race went without it
  inIt.send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  host.send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  await phase(host, 'racing');
  host.since();
  await sleep(700);                                               // past lateMs, both still racing
  check(!host.got.some((m) => m.t === 'phase' && m.phase === 'waiting'), 'over while both racers still race');
  host.send({ t: 'state', state: 'lobby' }); inIt.send({ t: 'state', state: 'lobby' });   // both finished, back in the room
  await phase(host, 'waiting', 3000);
  await chatHas(host, 'Race over');
  host.since();
  host.send({ t: 'me', ready: true }); inIt.send({ t: 'me', ready: true });
  await phase(host, 'countdown', 3000);
  check(true, 'next countdown');
  LOBBY.lateMs = 60e3;
});

await test('a racer still in the race keeps it going; one whose word comes late within lateMs counts', async (mk) => {
  LOBBY.lateMs = 800;
  const [a, b, c] = [await mk('Anna'), await mk('Bert'), await mk('Carl')];
  const l = await launched([a, b, c]);
  const all = [a, b, c], host = all.find((p) => p.id === l.host), [slow, still] = all.filter((p) => p !== host);
  for (const p of all) p.send({ t: 'state', state: 'game' });
  still.send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  host.send({ t: 'auto', state: AUTO_RACING, launch: l.id });
  await phase(host, 'racing');
  host.since();
  host.send({ t: 'state', state: 'lobby' }); still.send({ t: 'state', state: 'lobby' });   // the two who said so are done
  await sleep(300);
  check(!host.got.some((m) => m.t === 'phase' && m.phase === 'waiting'), 'over while the slow one may still be on its way');
  slow.send({ t: 'auto', state: AUTO_RACING, launch: l.id });   // its word, late (a slow game, a reconnect)
  await sleep(800);                                               // past lateMs: it said so, it counts
  check(!host.got.some((m) => m.t === 'phase' && m.phase === 'waiting'), 'over while a late racer still races');
  slow.send({ t: 'state', state: 'lobby' });
  await phase(host, 'waiting', 3000);
  check(true, 'over once the last racer is back');
  LOBBY.lateMs = 60e3;
});

await test('results keep the order of the races: a late report from the race before never replaces a newer one', async (mk) => {
  const [a, b] = [await mk('Anna'), await mk('Bert')];
  const report = (p, launch, finished) => p.send({ t: 'results', launch, players: [
    { name: 'Anna', car: 'merc', done: finished > 0 ? 1 : 0, laps: 2, time: 9000, best: 4400 },
    { name: 'Bert', car: 'merc', done: finished > 1 ? 1 : 0, laps: 2, time: 9500, best: 4600 }] });
  const shown = async (p) => { await sleep(200); return p.got.filter((m) => m.t === 'results').at(-1)?.results; };
  // a race, run to its end
  async function race(first) {
    const l = first ? await launched([a, b]) : await (async () => {
      for (const p of [a, b]) { p.since(); p.send({ t: 'me', ready: true }); }
      await phase(a, 'countdown'); a.send({ t: 'go' });
      return (await phase(a, 'launch', 6000)).launch;
    })();
    const host = l.host === a.id ? a : b;
    for (const p of [a, b]) { p.send({ t: 'state', state: 'game' }); p.send({ t: 'auto', state: AUTO_RACING, launch: l.id }); }
    await phase(host, 'racing');
    for (const p of [a, b]) p.send({ t: 'state', state: 'lobby' });
    await phase(host, 'waiting', 3000);
    return l;
  }
  const one = await race(true);
  report(a, one.id, 2);
  check((await shown(b))?.launch === one.id, 'first race results');
  // the next race: launched, its results first, then a late one from the race before
  for (const p of [a, b]) { p.since(); p.send({ t: 'me', ready: true }); }
  await phase(a, 'countdown'); a.send({ t: 'go' });
  const two = (await phase(a, 'launch', 6000)).launch;
  report(a, two.id, 1);
  check((await shown(b))?.launch === two.id, 'newer race results');
  b.since(); report(b, one.id, 2);
  const r1 = await shown(b);
  check(!r1 || r1.launch === two.id, `a late report rolled the board back to ${r1?.launch}`);
  // the same race, more finished: it replaces; less finished: it doesn't
  b.since(); report(b, two.id, 2);
  const r2 = await shown(b);
  check(r2?.launch === two.id && r2.players.filter((p) => p.done === 1).length === 2, 'a fuller report of the same race');
  b.since(); report(a, two.id, 1);
  check(!(await shown(b)), 'a thinner report of the same race replaced it');
  // the other order: race three ends without a report, race four starts, then three's comes in
  // late, while four has none yet: it shows; four's then replaces it
  const run = async (l) => {
    const host = l.host === a.id ? a : b;
    for (const p of [a, b]) { p.send({ t: 'state', state: 'game' }); p.send({ t: 'auto', state: AUTO_RACING, launch: l.id }); }
    await phase(host, 'racing');
    for (const p of [a, b]) p.send({ t: 'state', state: 'lobby' });
    await phase(host, 'waiting', 3000);
  };
  const next = async () => {
    for (const p of [a, b]) { p.since(); p.send({ t: 'me', ready: true }); }
    await phase(a, 'countdown'); a.send({ t: 'go' });
    return (await phase(a, 'launch', 6000)).launch;
  };
  await run(two);
  const three = await next(); await run(three);
  const four = await next();
  b.since(); report(a, three.id, 2);
  check((await shown(b))?.launch === three.id, 'the race before, late, before the new one has results');
  b.since(); report(b, four.id, 1);
  check((await shown(b))?.launch === four.id, 'the new race then replaces it');
});

await test('net.js: an invite followed before the build is known waits for it and joins once', async () => {
  const n = new Net(); const sent = [];
  n.connect = () => Promise.resolve(); n.iceWait = () => Promise.resolve(); n.send = (o) => sent.push(o);
  const a = n.join('room1', 'me', '', false), b = n.join('room1', 'me', '', false);   // page start + hashchange
  await sleep(50);
  check(sent.length === 0, `sent before the build was known: ${JSON.stringify(sent)}`);
  n.setBuild('2026-12-04T00:00:00Z:abcdef12');
  await sleep(50);
  const hellos = sent.filter((o) => o.t === 'hello');
  check(hellos.length === 1 && hellos[0].build === '2026-12-04T00:00:00Z:abcdef12' && hellos[0].room === 'room1', `requests: ${JSON.stringify(sent)}`);
  n.onMessage({ t: 'welcome', id: 'me', room: 'room1', info: {}, token: 't', peers: [] });
  const [ra, rb] = await Promise.allSettled([a, b]);
  check(ra.status === 'fulfilled' && rb.status === 'fulfilled', `joins: ${ra.status} ${rb.status}`);
  check(!n.pending, 'a request still marked on its way');
  // the page has no build: the request fails, nothing goes out, nothing stays pending
  const m = new Net(); const out = [];
  m.connect = () => Promise.resolve(); m.iceWait = () => Promise.resolve(); m.send = (o) => out.push(o);
  const c = m.quick('me', {}, false);
  m.noBuild(new Error('no build'));
  const rc = await Promise.allSettled([c]);
  check(rc[0].status === 'rejected' && out.length === 0 && !m.pending && !m.waiting, `without a build: ${rc[0].status}, sent ${out.length}`);
  const d = await Promise.allSettled([m.create({ name: 'x' }, 'me', false)]);      // and later requests fail at once
  check(d[0].status === 'rejected' && out.length === 0, 'a later request went out without a build');
});

server.close();
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
