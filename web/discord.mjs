// Open rooms on Discord: while a room anyone can join waits for players, the site's bot keeps a
// message with its link in one channel. No dependencies. The same file in all three games' sites,
// which share the channel: each message names its game.
//
// <dir>/token is the bot's token and <dir>/alerts.json is {"channel": "<channel id>"} (build/discord/,
// never committed; docs/discord.md). Without both nothing is sent: the log says what would have been.
//
// One message at a time, at most one per 10 minutes, for a room that has waited 30 s. It follows
// the room (players, racing) and goes away with it, so the channel never fills up with closed rooms.
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mask, SPEC } from './lobby.mjs';

export const ALERT = { waitMs: 30e3, gapMs: 10 * 60e3, tickMs: 15e3 };

// A player's name goes to the server's members: letters, digits, spaces, _ and - only, so it can't
// carry a mention, a link or formatting. (The room's own name is free text and is left out.)
const safe = (s) => mask(String(s ?? '')).replace(/[^\p{L}\p{N} _-]/gu, '').replace(/_/g, '\\_').trim().slice(0, 40) || 'A player';
const open = (r) => !r.locked && r.players.length > 0 && r.players.length < r.max;

// what the room's race setting reads as in the lobby (not every game has every setting)
const label = (r, key) => SPEC.find((s) => s.key === key)?.opts.find(([v]) => v === r.race?.[key])?.[1];
export function alertText(r, site, game) {
  const n = r.players.length, who = safe(r.host), laps = label(r, 'laps');
  const race = [label(r, 'type'), label(r, 'track'), laps && `${laps} laps`].filter(Boolean).join(' · ');
  if (r.racing || !['waiting', 'countdown'].includes(r.race?.phase)) return `🏁 **${game}**: **${who}**'s room is racing now (${n} of ${r.max} players). Join for the next one: <${site}#room=${r.code}>`;
  return `🚦 **${game}**: **${who}** is waiting for someone to race: ${race}. ${n} of ${r.max} players.\nJoin: <${site}#room=${r.code}>`;
}

// list(): the listed rooms (relay.mjs listedRooms). fetchFn, now: for the tests.
export function createAlerts(dir, { site, game, list, fetchFn = fetch, now = Date.now, log = console.log }) {
  const read = (f) => { try { return readFileSync(join(dir, f), 'utf8').trim(); } catch { return ''; } };
  const token = read('token');
  let channel = ''; try { channel = String(JSON.parse(read('alerts.json')).channel || ''); } catch {}
  const on = !!token && /^\d+$/.test(channel);
  const liveFile = join(dir, 'alerts-live.json');       // the message that is up, for the next start
  const seen = new Set();                               // rooms that had their message
  let cur = null, last = -Infinity, busy = false, quiet = 0;

  async function api(method, path, body) {
    const r = await fetchFn(`https://discord.com/api/v10/channels/${channel}/messages${path}`, {
      method, body: body && JSON.stringify(body), signal: AbortSignal.timeout(10e3),
      headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://github.com/mrz944/nfs3-web, 1)' },
    });
    if (r.status === 429) quiet = now() + 60e3;                    // told to slow down: a minute without calls
    if (!r.ok && !(r.status === 404 && method !== 'POST')) throw new Error(`HTTP ${r.status}`);
    return r;
  }
  const say = (content) => ({ content, allowed_mentions: { parse: [] }, flags: 4 });   // 4: no link preview
  const keep = () => { if (!on) return; try { if (cur) writeFileSync(liveFile, JSON.stringify({ id: cur.id })); else rmSync(liveFile, { force: true }); } catch {} };

  // left by a server that stopped while a room was open: its room is gone
  if (on) { try { const { id } = JSON.parse(read('alerts-live.json')); if (/^\d+$/.test(id)) cur = { id, code: null, text: '' }; } catch {} }

  async function tick() {
    if (busy || now() < quiet) return;
    busy = true;
    try {
      const rooms = list();
      for (const c of seen) if (!rooms.some((r) => r.code === c)) seen.delete(c);
      if (cur) {
        const r = rooms.find((r) => r.code === cur.code);
        if (!r || !r.players.length || r.locked) {
          if (on) await api('DELETE', '/' + cur.id);
          if (cur.code) log(`[discord] ${cur.code} closed: message removed`);
          cur = null; keep();
        } else {
          const text = alertText(r, site, game);
          if (text !== cur.text) { if (on) await api('PATCH', '/' + cur.id, say(text)); cur.text = text; }
        }
      }
      if (!cur && now() - last >= ALERT.gapMs) {
        const r = rooms.filter((r) => open(r) && !r.racing && r.race?.phase === 'waiting' && !seen.has(r.code) && now() - r.created >= ALERT.waitMs)
          .sort((a, b) => b.players.length - a.players.length || a.created - b.created)[0];
        if (r) {
          const text = alertText(r, site, game);
          last = now(); seen.add(r.code);                          // also when it fails: no retry storm
          const id = on ? (await (await api('POST', '', say(text))).json()).id : 'dry';
          cur = { id, code: r.code, text }; keep();
          log(`[discord] ${on ? 'posted' : 'would post (no alerts.json)'}: ${r.code}`);
        }
      }
    } catch (e) { log('[discord] alert failed:', e.message); } finally { busy = false; }
  }
  return { tick, on, start() { setInterval(tick, ALERT.tickMs).unref(); return this; } };
}
