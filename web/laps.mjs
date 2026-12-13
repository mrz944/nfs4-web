// Lap records for the start page: the best lap per player on every track, each direction.
//
// The game page reports each lap the player finishes (POST /__lap, see reportLap() in main.js;
// the runtime reads the lap off the game, runtime/game.c). Every lap is appended to
// build/laps/laps-YYYY-MM.jsonl; GET /__laps gives the boards: per track and direction, each
// player's best lap, fastest first, under the player's current name. Times are in the game's
// own 1/64 s ticks. Tracks are the game's track numbers (0 Celtic Ruins .. 18 Empire City, the
// TRACKS list in main.js). Same as NFS3 Web's laps.mjs, which this file comes from.
//
// Players (players.mjs): a lap comes with the page's player key, and is stored with the
// player's public id (p) and the name it had then. Laps from before player keys have only a
// name: they count for the player who took that name (players.mjs 'legacy'), else they stay
// one row per (folded) name until someone does. A lap without a key (a page from before keys,
// still open) is taken only for a name no player has.
// Replays (replays.mjs): each lap carries its race's id (race, made by the page); when the
// game's replay of that race comes in, the boards link it on that race's laps (rp, lap, laps).
// The page sends the laps, so a determined cheat can post anything: the checks below only keep
// out nonsense.
// Three kinds of boards per track and direction: Open ("track:dir", every lap but these), Stock
// ("track:dir:s") and "cheats & mods" ("track:dir:x") for laps driven with mods on (the page flags
// them) or with a cheat code on (the runtime flags them), labelled on the board. Stock is the Open
// board without laps driven with driving assists (traction, braking, collision recovery; best
// line and the navigator only show the way), a tuned car or the smarter automatic: the manual or
// the game's automatic, instant steering allowed. A lap counts on each board it fits. The Open
// board can hide those, and instant steering, weather and mirrored laps too, or show only the laps
// with some (GET /__laps?hide=bits of HIDE&only=bits of HIDE): each player's
// best lap of the ones left. Laps whose assists aren't known (from builds before ASSISTS_SINCE,
// with no replay of their race kept) count as driven with assists there, so on Open only. Instant steering (16), the car's gearbox (manual 512, the game's automatic 1024,
// the smarter automatic 32) and a tuned car (256: the game's Car Tuning or the page's speedrun
// tuning, runtime/game.c) are tagged on the standard boards. A tuned lap comes with its sliders
// (tu: 7 of -100..100 %, engine, brake balance, steering, gear ratios, suspension, aerodynamics,
// tyres). Driving assists on (2048) come with which (as: 1 braking, 2 collision recovery,
// 4 traction, 8 best line, 16 navigator). Races driven before laps carried these (builds before
// 2026-12-08, 2026-12-09 for the assists) get them from the game's replay of the race
// (replays.mjs, its config copy), listed in cars.jsonl next to the laps ({t, race, f: the
// gearbox, tuned and assists flags, tu, as}; a later line for a race adds the assists).
// A replay played in the game isn't a race: builds before 2026-11-18 sent its laps as the
// watcher's (runtime/game.c now doesn't). A race whose every lap is, to the tick, the same lap of
// an earlier race (same track, settings and car) is such a replay, and doesn't count (copies).
// Cheat codes (GOFAST and the like, runtime/game.c): the game flags laps driven with one on.
// Races driven with one before that (builds before 2026-11-28 sent them as plain laps, and the
// ones up to 2026-11-30 didn't send them), or by a page that hides it, are cheat races too:
// cheats.jsonl next to the laps lists them ({t, race, why}), from the game's replay of the race
// (replays.mjs, the cheat byte in its config copy) or tools/lap-cheats.mjs.
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { badName, cleanName, clientIp, notOurPage } from './relay.mjs';
import { foldName, TOKEN } from './players.mjs';

export const FLAG = { backward: 1, mirrored: 2, night: 4, weather: 8, instant: 16, gears: 32, mods: 64, cheat: 128, tuned: 256, manual: 512, auto: 1024, assists: 2048 };
const GEARBOX = FLAG.gears | FLAG.manual | FLAG.auto, SETUP = GEARBOX | FLAG.tuned | FLAG.assists;   // what a replay tells of the car
const APART = FLAG.mods | FLAG.cheat;   // laps on the cheats & mods boards
const boardKey = (r, f) => `${r.track}:${f & FLAG.backward ? 'b' : 'f'}${f & APART ? ':x' : ''}`;
const TOP = 20;
export const HIDE = { assists: 1, tuned: 2, gears: 4, instant: 8, weather: 16, mirrored: 32 };   // what the Open board can hide
const STOCK = HIDE.assists | HIDE.tuned | HIDE.gears;                  // the Stock board: Open without these
const AIDS = 1 | 2 | 4;                // assists that count (as bits): braking, collision recovery, traction
const ASSISTS_SINCE = '2026-12-12T00:00:00Z';   // NFS4 Web: the first builds that send their laps' assists (lap b; runtime/game.c)
// NFS4's replays.mjs can't read the car's setup from a replay yet (replayCar), so a lap's replay
// doesn't make its assists known: only its build does. (Setups recorded from replays before
// 2026-12-13 say flags 0 for every race, and are ignored for the same reason.)
const REPLAYS_TELL_CAR = false;
// a car's tuning as laps carry it: 7 sliders, -100..100 % from the game's default
export const okAssists = (as) => Number.isInteger(as) && as >= 1 && as <= 31;
export const okTuning = (tu) => Array.isArray(tu) && tu.length === 7 && tu.every((v) => Number.isInteger(v) && v >= -100 && v <= 100);
const MIN_TICKS = 64 * 20, MAX_TICKS = 64 * 60 * 20;   // 20 s .. 20 min a lap

export function createLaps(dir, players) {
  mkdirSync(dir, { recursive: true });
  const laps = [];                    // every lap, oldest first
  const legacy = new Map();           // folded name -> laps from before player keys under it
  const races = new Map();            // race id -> its laps
  const sameLap = new Map();          // "track:f:car:lap:ticks" -> the races with that lap
  const copies = new Map();           // race id -> the earlier race it is a replay of
  const cheats = new Map();           // race id -> the cheat its laps were driven with (cheats.jsonl)
  const setups = new Map();           // race id -> {f, tu, as} of its car, from its replay (cars.jsonl)
  const api = { hasReplay: () => false };   // replays.mjs: is there a replay of this race?
  let cache = null, cacheFor = '', json = null, kinds = null;
  const hidden = new Map();           // "hide:only" bits -> those Open boards, and their JSON

  const lapKey = (r) => `${r.track}:${r.f & 63}:${r.car}:${r.lap}:${r.ticks}`;
  // the earlier race whose laps a race's laps all are (a replay of it), or null
  function copyOf(id) {
    const own = races.get(id), first = own[0];
    for (const q of sameLap.get(lapKey(first)) || []) {
      const qs = races.get(q);
      if (q === id || qs[0].t >= first.t) continue;
      const at = new Map(qs.map((r) => [r.lap, r.ticks]));
      if (own.every((r) => at.get(r.lap) === r.ticks)) return q;   // same track, settings, car: by the key
    }
    return null;
  }
  function keep(r) {
    laps.push(r);
    if (r.race) {
      if (!races.has(r.race)) races.set(r.race, []);
      races.get(r.race).push(r);
      const k = lapKey(r);
      if (!sameLap.has(k)) sameLap.set(k, []);
      sameLap.get(k).push(r.race);
      const q = copyOf(r.race);
      if (q) copies.set(r.race, q); else copies.delete(r.race);
    }
    if (!r.p) { const f = foldName(r.n); legacy.set(f, (legacy.get(f) || 0) + 1); }
  }
  for (const f of readdirSync(dir).filter((f) => /^laps-.*\.jsonl$/.test(f)).sort()) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      try { keep(JSON.parse(line)); } catch {}
    }
  }
  players.legacyLaps = (f) => legacy.has(f);
  const cheatsFile = join(dir, 'cheats.jsonl');
  try {
    for (const line of readFileSync(cheatsFile, 'utf8').split('\n')) {
      if (!line) continue;
      try { const c = JSON.parse(line); if (c.race) cheats.set(c.race, c.why || 'cheat'); } catch {}
    }
  } catch {}
  const carsFile = join(dir, 'cars.jsonl');
  const okSetup = (c) => Number.isInteger(c?.f) && !(c.f & ~SETUP) && (!(c.f & FLAG.tuned) || okTuning(c.tu)) && (!(c.f & FLAG.assists) || okAssists(c.as));
  const setupFrom = (c) => ({ f: c.f, ...(c.f & FLAG.tuned ? { tu: c.tu } : {}), ...(c.f & FLAG.assists ? { as: c.as } : {}) });
  try {
    for (const line of readFileSync(carsFile, 'utf8').split('\n')) {
      if (!line) continue;
      try { const c = JSON.parse(line); if (c.race && okSetup(c)) setups.set(c.race, setupFrom(c)); } catch {}
    }
  } catch {}
  // a race's car as its replay shows it (laps from builds before 2026-12-08 don't say), or the
  // assists of one listed without them (before 2026-12-09); false if known
  function carSetup(race, c) {
    if (!race || !okSetup(c)) return false;
    const had = setups.get(race);
    if (had && (had.f & FLAG.assists || !(c.f & FLAG.assists))) return false;
    const s = had ? { ...had, f: had.f | FLAG.assists, as: c.as } : setupFrom(c);
    setups.set(race, s);
    try { appendFileSync(carsFile, JSON.stringify({ t: Date.now(), race, ...s }) + '\n'); } catch (e) { console.log('[laps] cars write failed:', e.message); }
    cache = null; json = null;
    return true;
  }
  // a race driven with a cheat code on: its laps go to the cheats & mods boards; false if they were
  function cheated(race, why) {
    if (!race || cheats.has(race)) return false;
    cheats.set(race, why);
    try { appendFileSync(cheatsFile, JSON.stringify({ t: Date.now(), race, why }) + '\n'); } catch (e) { console.log('[laps] cheats write failed:', e.message); }
    cache = null; json = null;
    return true;
  }

  // whose a lap is now: a player's id, or "n:<folded name>" for old laps nobody has taken
  // (null: its player was deleted)
  function owner(r) {
    if (r.p) return players.resolve(r.p);
    const f = foldName(r.n), lo = players.legacyOwner(f);
    return lo === undefined ? 'n:' + f : lo;
  }
  const hasRp = (r) => !!r.race && api.hasReplay(r.race);
  // the lap's own flags, and what its race's replay adds: a cheat code, a tuned car (the game's
  // tuning is in every replay), driving assists, the gearbox when the lap doesn't say (replays don't tell the
  // smarter automatic from the game's: laps driven with it always said so)
  const setupOf = (r) => (REPLAYS_TELL_CAR && r.race && setups.get(r.race)) || null;
  const flagsOf = (r) => { const s = setupOf(r); return r.f | (r.race && cheats.has(r.race) ? FLAG.cheat : 0) | (s ? (s.f & (FLAG.tuned | FLAG.assists)) | (r.f & GEARBOX ? 0 : s.f & GEARBOX) : 0); };
  const tuningOf = (r) => (r.f & FLAG.tuned && r.tu) || setupOf(r)?.tu || null;
  const assistsOf = (r) => (r.f & FLAG.assists ? r.as | 0 : 0) | (setupOf(r)?.as | 0);
  // its assists are known: sent with it, or its race's replay was read (replays.mjs, lap-cars.mjs)
  const assistsKnown = (r) => String(r.b || '') >= ASSISTS_SINCE || (REPLAYS_TELL_CAR && (hasRp(r) || (!!r.race && setups.has(r.race))));
  // what the Open board's filters see in a lap (HIDE bits)
  const kindOf = (r, f) => ((assistsOf(r) & AIDS) || !assistsKnown(r) ? HIDE.assists : 0) | (f & FLAG.tuned ? HIDE.tuned : 0)
    | (f & FLAG.gears ? HIDE.gears : 0) | (f & FLAG.instant ? HIDE.instant : 0) | (f & FLAG.weather ? HIDE.weather : 0) | (f & FLAG.mirrored ? HIDE.mirrored : 0);
  // the same time again: the lap with a replay
  const better = (r, had) => !had || r.ticks < had.r.ticks || (r.ticks === had.r.ticks && hasRp(r) && !hasRp(had.r));
  // "track:f|b[:x]" -> Map(owner -> best lap); and for the Open boards, each owner's best of each
  // kind (kinds: "track:f|b" -> Map(owner -> [best of kind 0..63]))
  function boards() {
    const stamp = `${laps.length}:${players.version}`;
    if (cache && cacheFor === stamp) return cache;
    const b = new Map(), k = new Map();
    for (const r of laps) {
      if (r.race && copies.has(r.race)) continue;
      const o = owner(r); if (!o) continue;
      const f = flagsOf(r), key = boardKey(r, f);
      if (!b.has(key)) b.set(key, new Map());
      const m = b.get(key);
      if (better(r, m.get(o))) m.set(o, { o, r });
      if (f & APART) continue;
      if (!k.has(key)) k.set(key, new Map());
      const km = k.get(key), c = kindOf(r, f);
      if (!km.has(o)) km.set(o, []);
      const best = km.get(o);
      if (better(r, best[c])) best[c] = { o, r };
    }
    cacheFor = stamp; cache = b; kinds = k; json = null; hidden.clear();
    return b;
  }
  // the Open boards without the laps of these kinds (HIDE bits), and with only the laps of those:
  // "track:f|b" -> Map(owner -> best)
  function openWithout(hide, only = 0) {
    boards();
    const hk = `${hide}:${only}`;
    if (hidden.has(hk)) return hidden.get(hk).b;
    const b = new Map();
    for (const [key, km] of kinds) {
      const m = new Map();
      for (const [o, best] of km) {
        let pick = null;
        for (let c = 0; c < best.length; c++) if (best[c] && !(c & hide) && (c & only) === only && better(best[c].r, pick)) pick = best[c];
        if (pick) m.set(o, pick);
      }
      if (m.size) b.set(key, m);
    }
    if (hidden.size >= 64) hidden.clear();       // 729 ways to ask: keep the ones asked lately
    hidden.set(hk, { b, json: null });
    return b;
  }
  const row = ({ o, r }) => ({ ...(o.startsWith('n:') ? {} : { p: o }), n: o.startsWith('n:') ? r.n : players.nameOf(o) || r.n, car: r.car, ticks: r.ticks, f: flagsOf(r), t: r.t, ...(tuningOf(r) ? { tu: tuningOf(r) } : {}), ...(assistsOf(r) ? { as: assistsOf(r) } : {}),
    ...(assistsKnown(r) ? {} : { au: 1 }), ...(r.race && api.hasReplay(r.race) ? { rp: r.race, lap: r.lap, ...(r.laps >= r.lap ? { laps: r.laps } : {}) } : {}) });
  const top = (m) => [...m.values()].sort((x, y) => x.r.ticks - y.r.ticks || x.r.t - y.r.t).slice(0, TOP).map(row);
  // all boards (Open, Stock ":s", cheats & mods ":x"); with hide or only, just those Open boards
  function boardsJson(hide = 0, only = 0) {
    const b = boards();
    if (hide || only) {
      openWithout(hide, only);
      const h = hidden.get(`${hide}:${only}`);
      if (!h.json) { const out = {}; for (const [key, m] of h.b) out[key] = top(m); h.json = JSON.stringify({ boards: out, hide, only }); }
      return h.json;
    }
    if (json) return json;
    const out = {};
    for (const [key, m] of b) out[key] = top(m);
    for (const [key, m] of openWithout(STOCK)) out[key + ':s'] = top(m);
    json = JSON.stringify({ boards: out });
    return json;
  }

  const recent = new Map();           // ip -> [count, 10-minute window]
  function handlePost(req, res) {
    if (notOurPage(req)) { res.writeHead(403).end(); req.resume(); return; }
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { body += d; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      const ip = clientIp(req), win = Math.floor(Date.now() / 600e3), c = recent.get(ip);
      if (c && c[1] === win && c[0] >= 40) { res.writeHead(429).end(); return; }
      if (recent.size > 10000) recent.clear();
      recent.set(ip, [c && c[1] === win ? c[0] + 1 : 1, win]);
      let m; try { m = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
      let n = cleanName(m?.n);
      // laps: the race's laps, as the game's settings had them (a lap past it can still be real:
      // a knockout round, say)
      if (!n || badName(n) || !int(m.track, 0, 63) || !int(m.f, 0, 4095) || (m.f & ~(63 | SETUP | APART)) || !int(m.lap, 1, 16) || !int(m.laps, 0, 99)
          || !int(m.ticks, MIN_TICKS, MAX_TICKS) || typeof m.car !== 'string' || !/^[a-z0-9]{1,4}$/.test(m.car)) { res.writeHead(400).end(); return; }
      const send = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(o)); };
      let p = null, taken = null;
      if (TOKEN.test(m.k || '')) {
        // another player's name doesn't lose the lap: it counts under this player's own name
        // (a new player gets a free PlayerNNNN, players.mjs use), and the page says so
        const u = players.use(m.k, n, ip, { fallback: true });
        if (u.error) { send(u.error === 'busy' ? 429 : 409, { error: u.error }); return; }
        if (u.taken) taken = u.taken;
        else if (foldName(u.pl.n) !== foldName(n) && players.nameState(n, u.pl.p).state === 'taken') taken = n;
        p = u.pl.p; n = u.pl.n;
        players.session(u.pl, m.s);
      } else if (players.nameState(n).state === 'taken') { send(409, { error: 'taken' }); return; }
      const race = typeof m.race === 'string' && /^[a-z0-9]{8,16}$/.test(m.race) ? m.race : null;
      const r = { t: Date.now(), n, ...(p ? { p } : {}), ...(race ? { race } : {}), track: m.track, f: m.f, car: m.car, ticks: m.ticks, lap: m.lap, laps: m.laps, b: String(m.b || '').slice(0, 24),
        ...(m.f & FLAG.tuned && okTuning(m.tu) ? { tu: m.tu } : {}), ...(m.f & FLAG.assists && okAssists(m.as) ? { as: m.as } : {}) };
      const f = flagsOf(r), o = owner(r), had = o && boards().get(boardKey(r, f))?.get(o);
      const stock = !!o && !(f & APART) && !(kindOf(r, f) & STOCK), hadStock = stock && openWithout(STOCK).get(boardKey(r, f))?.get(o);
      try { appendFileSync(join(dir, `laps-${new Date().toISOString().slice(0, 7)}.jsonl`), JSON.stringify(r) + '\n'); } catch (e) { console.log('[laps] write failed:', e.message); }
      keep(r);
      const copy = race && copies.get(race);
      if (copy) console.log(`[laps] ${n}: race ${race} is a replay of race ${copy} (lap ${r.lap}), not counted`);
      if (race && cheats.has(race) && !(r.f & FLAG.cheat)) console.log(`[laps] ${n}: race ${race} was driven with ${cheats.get(race)}: on the cheats & mods boards`);
      send(200, { best: !copy && (!had || r.ticks < had.r.ticks), ...(stock && !copy && (!hadStock || r.ticks < hadStock.r.ticks) ? { stock: true } : {}), ...(flagsOf(r) & APART ? { apart: true } : {}), ...(p ? { p, n } : {}), ...(taken ? { taken } : {}) });
    });
  }

  function handleGet(req, res) {
    const q = new URL(req.url, 'http://x').searchParams, bits = (k) => (Number(q.get(k)) | 0) & 63;
    const hide = bits('hide'), only = bits('only') & ~hide;
    const body = boardsJson(hide, only);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
    res.end(body);
  }
  // for the stats page and tools/players.mjs: a player's laps (their own and the old ones they took)
  const lapsOf = (p) => laps.filter((r) => owner(r) === p);
  // replays.mjs: a race's laps, and the races whose laps are someone's best on a board (their
  // replays are kept, the others go)
  const lapsOfRace = (id) => races.get(id) || [];
  function bestRaces() {
    const out = new Set();
    for (const m of boards().values()) for (const { r } of m.values()) if (r.race) out.add(r.race);
    for (const km of kinds.values()) for (const best of km.values()) for (const x of best) if (x?.r.race) out.add(x.r.race);   // Stock and the filters
    return out;
  }
  const changed = () => { json = null; cache = null; };     // a replay came or went
  return Object.assign(api, { handlePost, handleGet, lapsOf, owner, lapsOfRace, bestRaces, changed, cheated, carSetup, cheatOf: (race) => cheats.get(race) });
}
