// others.mjs: who is on the other games' sites right now, and their open rooms, for the badges on
// the links to them and the More Races panel (/__live, "others"). This server asks, not the
// visitor's browser: at most every 10 s, and only while somebody has a page open here. A site that
// doesn't answer isn't shown. The same file on all four sites.
const SITES = ['nfs2se.xyz', 'nfs3.xyz', 'nfs4.xyz', 'nfs5.xyz'];
const EVERY = 10e3, KEEP = 120e3, WAIT = 1000;

// ?brief: the counts and the open rooms alone, so the sites don't keep asking each other in circles
const ask = async (site) => {
  const r = await fetch(`https://${site}/__live?brief`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};
const count = (n) => (Number.isInteger(n) && n > 0 ? Math.min(n, 9999) : 0);
const text = (s, most) => (typeof s === 'string' ? s.slice(0, most) : '');

// this site's listed rooms (relay.mjs listedRooms) for the others: their pages don't know this
// game's tracks and settings, so the race goes in words (lobby.mjs raceText)
export const shareRooms = (rooms, raceText) => rooms.map((r) => ({
  code: r.code, name: r.name, locked: r.locked, max: r.max, racing: r.racing,
  players: r.players.map((p) => ({ name: p.name, ...(p.cc ? { cc: p.cc } : {}) })),
  ...(r.race ? { ready: r.race.ready, soon: r.race.phase === 'countdown', race: raceText(r.race) } : {}),
}));
// a room from another site: only what the page shows, and nothing longer than it should be
const room = (r) => (r && /^[a-z0-9-]{1,40}$/.test(r.code) && Array.isArray(r.players) ? {
  code: r.code, name: text(r.name, 40) || r.code, locked: !!r.locked, max: count(r.max), racing: !!r.racing,
  players: r.players.slice(0, 16).map((p) => ({ name: text(p?.name, 24), ...(/^[A-Za-z]{2}$/.test(p?.cc) ? { cc: p.cc } : {}) })),
  ready: count(r.ready), soon: !!r.soon,
  ...(r.race ? { race: { track: text(r.race.track, 40), laps: count(r.race.laps), pursuit: !!r.race.pursuit, more: (Array.isArray(r.race.more) ? r.race.more : []).slice(0, 8).map((m) => text(m, 40)).filter(Boolean) } } : {}),
} : null);

export function createOthers(own, { sites = SITES, get = ask, now = Date.now } = {}) {
  const rest = sites.filter((s) => s !== own), got = new Map();
  let asked = -Infinity, pending = null;
  function refresh() {
    asked = now();
    pending = Promise.all(rest.map(async (site) => {
      try {
        const d = await get(site), online = count(d.racing) + count(d.lobby);
        got.set(site, { t: now(), online, site: Math.max(count(d.site), online), rooms: (Array.isArray(d.rooms) ? d.rooms : []).slice(0, 30).map(room).filter(Boolean) });
      } catch {}                                          // the last answer stays until it is too old
    })).finally(() => { pending = null; });
    return pending;
  }
  const fresh = () => Object.fromEntries(rest.filter((s) => now() - (got.get(s)?.t ?? -Infinity) < KEEP).map((s) => { const { t, ...v } = got.get(s); return [s, v]; }));
  // what is known now; the first page after a quiet time waits a moment for new answers
  return async () => {
    if (!pending && now() - asked >= EVERY) refresh();
    const have = fresh();
    if (Object.keys(have).length || !pending) return have;
    await Promise.race([pending, new Promise((ok) => setTimeout(ok, WAIT))]);
    return fresh();
  };
}
