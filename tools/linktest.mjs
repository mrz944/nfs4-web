// Tests for the unsteady-connection notice (web/net.js LinkWatch): what it tells, and to whom.
// Dev only, no browser and no game:   node tools/linktest.mjs
import { LinkWatch, WATCH } from '../web/net.js';

let failed = 0, passed = 0;
const check = (ok, what) => { if (ok) passed++; else { failed++; console.log(`  FAIL ${what}`); } };
// looks: how many; peers(i): what each player's link shows in look i; gives the last answer, or all
const run = (looks, peers, opt = {}, w = new LinkWatch()) => { const all = []; for (let i = 0; i < looks; i++) all.push(w.look(peers(i), typeof opt === 'function' ? opt(i) : opt)); all.w = w; return all; };
const P = (id, gap, o = {}) => ({ id, packets: 60, gap, rtt: 50, server: 40, ...o });
const base = { server: 40, host: 'H' };

{ // ---- in a race
  check(run(40, () => [P('H', 60), P('X', 60)], base).every((l) => !l.show), 'a steady race says nothing');
  check(run(40, () => [P('H', 60, { rtt: 280, server: 200 })], { ...base, server: 200 }).every((l) => !l.show), 'far away but steady says nothing');
  let a = run(20, (i) => [P('H', i === 10 ? 900 : 60)], base); check(a.every((l) => !l.show), 'one hiccup says nothing');
  a = run(20, (i) => [P('H', i % 2 ? 400 : 60), P('X', 60), P('Y', 60)], base).at(-1);
  check(a.show && !a.mine && a.slow[0].id === 'H' && a.ms === 400, `the host's packets stop again and again: ${JSON.stringify(a)}`);
  a = run(20, (i) => [P('H', 60), P('X', i % 2 ? 400 : 60), P('Y', 60)], base).at(-1);
  check(!a.show && a.slow[0].id === 'X', 'a guest does not hear about another guest');
  a = run(20, (i) => [P('X', i % 2 ? 400 : 60), P('Y', 60)], { server: 40, host: 'me', me: true }).at(-1);
  check(a.show && !a.mine, 'the host does');
  a = run(20, (i) => ['H', 'X', 'Y'].map((id) => P(id, i % 2 ? 400 : 60)), base).at(-1); check(a.show && a.mine, 'every link slow: our own connection');
  a = run(20, () => [P('X', 60, { says: 520 }), P('Y', 60, { says: 300 })], { server: 40, host: 'me', me: true }).at(-1);
  check(a.show && a.mine && a.ms === 520, 'every guest calls the host slow: the host hears it is theirs, and how late');
  // two players: the way to the server tells whose it is
  const two = (mine, theirs) => run(40, (i) => [P('H', i % 2 ? 400 : 60, { server: theirs && i > 20 ? 300 : 40 })], (i) => ({ host: 'H', server: mine && i > 20 ? 300 : 40 })).at(-1);
  check(two(true, false).mine, 'two players, our way to the server slow too: ours');
  check(!two(false, true).mine && !two(true, true).mine && !two(false, false).mine && two(false, false).show, 'two players otherwise: the connection to them');
  a = run(20, () => [P('H', 60)], base); const w = a.w;
  check(run(3, () => [P('H', 40000)], base, w).every((l) => !l.show), 'a pause of the game is no slow connection');
  run(6, () => [P('H', 400)], base, w); a = run(WATCH.clean, () => [P('H', 60)], base, w);
  check(a[WATCH.clean - 2].show && !a[WATCH.clean - 1].show, 'over after 10 s without a delay');
  a = run(12, (i) => [P('H', i % 2 ? 400 : 60, i === 9 ? { packets: 0, gap: 0 } : {})], base).at(-1); check(a.show && a.race, 'one look without a report does not start it afresh');
  a = run(WATCH.warm, () => [P('H', 900)], base); check(!a.at(-1).slow.length && !run(4, () => [P('H', 60)], base, a.w).at(-1).show, 'the start of a race does not count');
}
{ // ---- in the room: no game packets, the round trips
  const Q = (id, rtt, o) => P(id, 0, { packets: 0, rtt, ...o });
  check(run(60, () => [Q('X', 250)], base).every((l) => !l.show && !l.race), 'far away but steady says nothing');
  let a = run(40, (i) => [Q('X', i > 20 && i % 2 ? 420 : 40), Q('Y', 40)], base).at(-1); check(a.show && !a.mine && a.slow[0].id === 'X', 'the link to one player');
  a = run(40, () => [Q('X', 40)], (i) => ({ server: i > 20 && i % 2 ? 420 : 40 })).at(-1); check(a.show && a.mine && a.ms === 420, 'our way to the server: ours');
  check(!run(5, () => [Q('X', null, { server: undefined })], {}).at(-1).show, 'nothing measured yet');
  check(!run(5, () => [], base).at(-1).show, 'alone in the room');
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
