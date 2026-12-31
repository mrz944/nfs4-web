// Tests of web/others.mjs (the other sites' player counts) with made-up sites and a made-up clock:
//   node tools/otherstest.mjs
import assert from 'node:assert/strict';
import { createOthers, shareRooms } from '../web/others.mjs';
import { raceText, SPEC } from '../web/lobby.mjs';
let t = 1e6, asks = []; const now = () => t;
const make = (get) => createOthers('b', { sites: ['a', 'b', 'c'], now, get: (s) => { asks.push(s); return get(s); } });
const D = { a: { racing: 2, lobby: 1, site: 9 }, c: { racing: 4, lobby: 0, site: 1 } };
let n = 0; const ok = (name, f) => f().then(() => { n++; console.log('ok', name); });
await ok('first page gets the counts at once; own site is not asked; rooms never exceed people', async () => {
  const o = make(async (s) => D[s]); asks = [];
  assert.deepEqual(await o(), { a: { site: 9, online: 3, rooms: [] }, c: { site: 4, online: 4, rooms: [] } }); assert.deepEqual(asks, ['a', 'c']);
  t += 9e3; await o(); assert.equal(asks.length, 2); t += 2e3; await o(); assert.equal(asks.length, 4); });
await ok('many pages at once: one question per site', async () => { const o = make(async (s) => D[s]); asks = []; await Promise.all(Array.from({ length: 50 }, o)); assert.equal(asks.length, 2); });
await ok('a site that fails has no badge, the others do', async () => { const o = make(async (s) => { if (s === 'a') throw new Error('down'); return D[s]; }); assert.deepEqual(Object.keys(await o()), ['c']); });
await ok('goes down later: the last count stays 2 minutes, then goes', async () => { let down = false; const o = make(async (s) => { if (down) throw new Error('x'); return D[s]; });
  await o(); down = true; t += 60e3; assert.equal(Object.keys(await o()).length, 2); t += 61e3; assert.deepEqual(await o(), {}); });
await ok('a site that never answers: 1 s wait at most, once', async () => { const o = make(() => new Promise(() => {})); const a = Date.now(); assert.deepEqual(await o(), {}); const w = Date.now() - a; assert.ok(w > 900 && w < 1300, w); });
await ok('nonsense answers', async () => { const o = make(async (s) => (s === 'a' ? { site: '<b>', racing: -3, lobby: 1.5 } : null)); assert.deepEqual(await o(), { a: { site: 0, online: 0, rooms: [] } }); });
// the rooms: one from this game's own relay, as the other sites get it
const race = Object.fromEntries(SPEC.map((x) => [x.key, x.opts[0][0]]));
const mine = { code: 'abc123', name: 'My room', host: 'x', locked: true, max: 8, created: 1, racing: false, players: [{ name: 'Anna', rtt: 20, state: 'lobby', ready: true, p: 'secret1', cc: 'PL' }, { name: 'Bob', state: 'lobby' }], race: { ...race, phase: 'countdown', ready: 2 } };
await ok('a room goes to the other sites in words, without player keys and pings', async () => {
  const [r] = shareRooms([mine], raceText); assert.ok(!/secret1|rtt|host/.test(JSON.stringify(r)));
  const o = make(async () => ({ racing: 0, lobby: 2, site: 5, rooms: JSON.parse(JSON.stringify([r])) })), got = (await o()).a.rooms[0];
  assert.deepEqual([got.code, got.name, got.locked, got.max, got.ready, got.soon, got.players], ['abc123', 'My room', true, 8, 2, true, [{ name: 'Anna', cc: 'PL' }, { name: 'Bob' }]]);
  assert.ok(got.race.track.length > 2, got.race.track); });
await ok('every track has a name', async () => { for (const [v] of SPEC.find((x) => x.key === 'track').opts) assert.equal(typeof raceText({ ...race, track: v }).track, 'string'); });
await ok('rooms that make no sense are left out, long ones cut', async () => {
  const o = make(async () => ({ rooms: [null, {}, { code: '<b>', players: [] }, { code: 'a/../b', players: [] }, { code: 'ok1', name: 'x'.repeat(900), max: 1e9, players: Array(99).fill({ name: 'y'.repeat(99), cc: '<x>' }), race: { track: {}, laps: 'z', more: [1, 'Night', {}] } }] }));
  const { rooms } = (await o()).a; assert.equal(rooms.length, 1); const r = rooms[0];
  assert.deepEqual([r.name.length, r.max, r.players.length, r.players[0].name.length, r.players[0].cc, r.race], [40, 9999, 16, 24, undefined, { track: '', laps: 0, pursuit: false, more: ['Night'] }]); });
console.log(`${n} passed`);
