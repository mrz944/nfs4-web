// others.mjs: how many people the other games' sites have right now, for the badges on the
// links to them (/__live, "others"). This server asks, not the visitor's browser: at most every
// 20 s, and only while somebody has a page open here. A site that doesn't answer has no badge.
const SITES = ['nfs2se.xyz', 'nfs3.xyz', 'nfs4.xyz', 'nfs5.xyz'];
const EVERY = 20e3, KEEP = 120e3, WAIT = 1000;

// ?brief: the counts alone, so the sites don't keep asking each other in circles
const ask = async (site) => {
  const r = await fetch(`https://${site}/__live?brief`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};
const count = (n) => (Number.isInteger(n) && n > 0 ? Math.min(n, 9999) : 0);

export function createOthers(own, { sites = SITES, get = ask, now = Date.now } = {}) {
  const rest = sites.filter((s) => s !== own), got = new Map();
  let asked = -Infinity, pending = null;
  function refresh() {
    asked = now();
    pending = Promise.all(rest.map(async (site) => {
      try {
        const d = await get(site), online = count(d.racing) + count(d.lobby);
        got.set(site, { t: now(), online, site: Math.max(count(d.site), online) });
      } catch {}                                          // the last answer stays until it is too old
    })).finally(() => { pending = null; });
    return pending;
  }
  const fresh = () => Object.fromEntries([...got].filter(([, v]) => now() - v.t < KEEP).map(([k, v]) => [k, { site: v.site, online: v.online }]));
  // the counts known now; the first page after a quiet time waits a moment for new ones
  return async () => {
    if (!pending && now() - asked >= EVERY) refresh();
    const have = fresh();
    if (Object.keys(have).length || !pending) return have;
    await Promise.race([pending, new Promise((ok) => setTimeout(ok, WAIT))]);
    return fresh();
  };
}
