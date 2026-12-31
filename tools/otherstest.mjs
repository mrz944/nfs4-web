// Tests of web/others.mjs (the other sites' player counts) with made-up sites and a made-up clock:
//   node tools/otherstest.mjs
import assert from 'node:assert/strict';
import { createOthers } from '../web/others.mjs';
let t = 1e6, asks = []; const now = () => t;
const make = (get) => createOthers('b', { sites: ['a', 'b', 'c'], now, get: (s) => { asks.push(s); return get(s); } });
const D = { a: { racing: 2, lobby: 1, site: 9 }, c: { racing: 4, lobby: 0, site: 1 } };
let n = 0; const ok = (name, f) => f().then(() => { n++; console.log('ok', name); });
await ok('first page gets the counts at once; own site is not asked; rooms never exceed people', async () => {
  const o = make(async (s) => D[s]); asks = [];
  assert.deepEqual(await o(), { a: { site: 9, online: 3 }, c: { site: 4, online: 4 } }); assert.deepEqual(asks, ['a', 'c']);
  t += 19e3; await o(); assert.equal(asks.length, 2); t += 2e3; await o(); assert.equal(asks.length, 4); });
await ok('many pages at once: one question per site', async () => { const o = make(async (s) => D[s]); asks = []; await Promise.all(Array.from({ length: 50 }, o)); assert.equal(asks.length, 2); });
await ok('a site that fails has no badge, the others do', async () => { const o = make(async (s) => { if (s === 'a') throw new Error('down'); return D[s]; }); assert.deepEqual(Object.keys(await o()), ['c']); });
await ok('goes down later: the last count stays 2 minutes, then goes', async () => { let down = false; const o = make(async (s) => { if (down) throw new Error('x'); return D[s]; });
  await o(); down = true; t += 60e3; assert.equal(Object.keys(await o()).length, 2); t += 61e3; assert.deepEqual(await o(), {}); });
await ok('a site that never answers: 1 s wait at most, once', async () => { const o = make(() => new Promise(() => {})); const a = Date.now(); assert.deepEqual(await o(), {}); const w = Date.now() - a; assert.ok(w > 900 && w < 1300, w); });
await ok('nonsense answers', async () => { const o = make(async (s) => (s === 'a' ? { site: '<b>', racing: -3, lobby: 1.5 } : null)); assert.deepEqual(await o(), { a: { site: 0, online: 0 } }); });
console.log(`${n} passed`);
