// NFS4 High Stakes Web Runtime: page side.
//  1. The hosted NFS4 files are downloaded once into OPFS (navigator.storage, origin-private).
//  2. The wasm runtime (dist/nfs4.js, built from the server game executable)
//     mounts OPFS at /opfs and runs the game in Web Workers on shared memory.
//  3. Each animation frame we upload the shared framebuffer to WebGL; input goes
//     into a lock-free ring; audio comes out of a ring through an AudioWorklet.

const $ = (id) => document.getElementById(id);
const status = (msg, err = false) => { $('status').textContent = msg; $('status').className = err ? 'err' : ''; };

// on-page log (the console is hard to reach on some devices); ?log keeps it over the game
const t0 = performance.now();
// the log is hidden unless asked for: ?log in the URL, or "Show technical log" (remembered)
const logWanted = () => { try { return new URLSearchParams(location.search).has('log') || localStorage.getItem('nfs4.log') === '1'; } catch { return false; } };
function log(...a) {
  const el = $('log'); if (!el) return;
  const line = `${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}  ${a.join(' ')}\n`;
  el.textContent = (el.textContent + line).slice(-20000);
  el.scrollTop = el.scrollHeight;
  logQueue.push(line);
  if (/ERROR|ABORT|stall/.test(line)) flushLog();
}
// every log line also goes to the server (build/clientlogs/<session>.log), so problems
// on a player's machine can be looked at afterwards
const logSession = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '') + '-' + Math.random().toString(36).slice(2, 8);
const logQueue = [`session ${logSession} ${navigator.userAgent} cores=${navigator.hardwareConcurrency} ${location.href}\n`];
function flushLog(beacon = false) {
  if (!logQueue.length) return;
  const body = logQueue.join(''); logQueue.length = 0;
  const url = `__log?s=${logSession}`;
  try { if (beacon) navigator.sendBeacon(url, body); else fetch(url, { method: 'POST', body, keepalive: body.length < 60000 }).catch(() => {}); } catch {}
}
setInterval(flushLog, 3000);

// ------------------------------------------------------------------ player key
// This browser races as a player (web/players.mjs): 8 words from words.js, made here once and
// kept in localStorage. The server only ever gets their SHA-256, the token (me.k), with laps,
// rooms, name changes and page events. The same words on another device are the same player there
// (setupPlayer: Your Passphrase).
const PLAYER_STORE = 'nfs4.player';
const me = { words: '', k: '', p: null, n: '', ready: null };
const WORD_SET = new Set(WORDS);
function newWords() {
  const out = [], r = new Uint16Array(16);
  while (out.length < 8) { crypto.getRandomValues(r); for (const x of r) if (x < 64800 && out.length < 8) out.push(WORDS[x % WORDS.length]); }   // 64800 = 50 x 1296: no bias
  return out.join(' ');
}
// typed or pasted words, each one maybe cut to its first 3 or more letters (the list tells
// its words apart by 3)
function readWords(text) {
  const words = [];
  for (const t of String(text || '').toLowerCase().split(/[^a-z-]+/).map((w) => w.replace(/^-+|-+$/g, '')).filter(Boolean)) {
    if (WORD_SET.has(t)) { words.push(t); continue; }
    const m = t.length >= 3 ? WORDS.filter((w) => w.startsWith(t)) : [];
    if (m.length !== 1) return { words, bad: t };
    words.push(m[0]);
  }
  return { words };
}
async function tokenOf(words) {
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('nfs4 player v1:' + words)));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}
async function setKey(words) {
  const k = await tokenOf(words);
  Object.assign(me, { words, k, p: null, n: '' });
  try { localStorage.setItem(PLAYER_STORE, JSON.stringify({ w: words, k })); } catch {}
}
try { const s = JSON.parse(localStorage.getItem(PLAYER_STORE) || 'null'); if (s?.w && /^[0-9a-f]{64}$/.test(s.k)) { me.words = s.w; me.k = s.k; } } catch {}
me.ready = me.k ? Promise.resolve() : setKey(newWords()).catch(() => {});   // no crypto.subtle (not https): no player
// the players endpoints (players.mjs); null from a server without them, or when offline
async function playerApi(path, body) {
  try {
    const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return (r.headers.get('content-type') || '').includes('json') ? await r.json() : null;
  } catch { return null; }
}

// page analytics (web/analytics.mjs on our own server: no cookies, no third parties); with the
// player key, so one player's visits can be told apart from another's
function track(e, d = {}) {
  const body = JSON.stringify({ e, s: logSession, d, k: me.k || undefined });
  try { if (!navigator.sendBeacon('__event', body)) fetch('__event', { method: 'POST', body, keepalive: true }).catch(() => {}); } catch {}
}
const pageT0 = Date.now();
let playStats = { played: false, frames: 0, ms: 0 };
// "Open in Chrome" from an in-app browser can't carry #room=… (an intent link's # is its own),
// so it comes as ?room=…: back into the hash before anything reads it
{
  const q = new URLSearchParams(location.search), r = q.get('room');
  if (r && !location.hash) { q.delete('room'); const s = q.toString(); history.replaceState(null, '', location.pathname + (s ? '?' + s : '') + '#room=' + encodeURIComponent(r)); }
}
// the game download, for the end-of-visit event: how far it got, and what the page told the visitor
const dl = { state: 'none', got: 0, total: 0, notice: '' };
track('view', { w: innerWidth, h: innerHeight, lang: navigator.language, room_link: !!location.hash.match(/room=/) });
window.addEventListener('pagehide', () => track('end', {
  secs: (Date.now() - pageT0) / 1000, played: playStats.played, fps: playStats.ms ? playStats.frames * 1000 / playStats.ms : 0,
  dl: dl.state, dl_pct: dl.total ? Math.floor(dl.got / dl.total * 100) : 0, notice: dl.notice, hidden: document.hidden,
}));
window.addEventListener('pagehide', () => flushLog(true));
// gave up while the game was loading (black screen, too slow): worth knowing, with the phases so far
window.addEventListener('pagehide', () => { if (phase.click != null && phase.shown == null) track('error', { kind: 'left_loading', msg: Object.entries(phase).map(([k, v]) => `${k}=${v}`).join(' '), secs: (performance.now() - t0) / 1000 }); });
for (const k of ['log', 'warn', 'error']) { const orig = console[k].bind(console); console[k] = (...a) => { orig(...a); log(...a.map(String)); }; }
window.addEventListener('error', (e) => log('ERROR', e.message, e.filename ? `${e.filename}:${e.lineno}` : ''));
window.addEventListener('unhandledrejection', (e) => log('ERROR (promise)', e.reason?.stack || e.reason));

import { Net } from './net.js';
import { openWritable, writeFile } from './opfs.js';
import { WORDS } from './words.js';
import { raceTracker, sendLateReplay, watchReplay } from './replay-watch.js';

const GAME_DIR = 'nfs4';
const net = new Net();
const roomFromHash = () => (new URLSearchParams(location.hash.slice(1)).get('room') || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
const roomLink = (r) => `${location.origin}${location.pathname}#room=${r}`;
let buildInfo = null;

// ----------------------------------------------------------------- storage
async function gameDir(create = false) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(GAME_DIR, { create });
}
async function hasGame() {
  try { const d = await gameDir(); await d.getFileHandle('.download-complete'); return true; } catch { return false; }
}
async function sha256(blob) {
  const h = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// `node web/serve.mjs --game DIR`: the page copies that folder from the server (no folder picker)
async function serverHasGame() {
  try { const r = await fetch('__dev/game-list', { method: 'HEAD' }); return r.ok; } catch { return false; }
}
async function serverFiles() {
  const response = await fetch('__dev/game-list');
  if (!response.ok) throw new Error('Game download unavailable. Reload to retry.');
  const list = await response.json();
  return list.map(([path, size]) => ({
    name: path.split('/').at(-1), size, webkitRelativePath: 'dev/' + path,
    blob: () => fetch('__dev/game/' + path.split('/').map(encodeURIComponent).join('/')).then((r) => {
      if (!r.ok) throw new Error(`Download failed: ${path} (${r.status}). Reload to retry.`);
      return r.blob();
    }),
  }));
}

// Static game pack (tools/pack-game.mjs, hosted on Cloudflare R2 or any CDN with CORS).
// web/game-source.json = {"url": "https://files.example.com/nfs4/<id>/"}. The page reads
// <url>index.json, then streams each chunk-NNN.gz through the browser's gzip decoder
// straight into OPFS, file by file. Finished chunks are remembered, so a reload resumes
// with the next chunk instead of starting over.
async function packSource() {
  try {
    const r = await fetch('game-source.json', { cache: 'no-cache' });
    if (!r.ok) return null;
    const { url } = await r.json();
    return url ? url.replace(/\/?$/, '/') : null;
  } catch { return null; }
}
async function readText(dir, name) { try { return await (await (await dir.getFileHandle(name)).getFile()).text(); } catch { return null; } }
async function writeText(dir, name, text) { await writeFile(dir, name, text); }
const MB = 2 ** 20;
const onPhone = () => matchMedia('(pointer: coarse)').matches;
// a failed download that is the browser's limits, not the network: said as it is, not retried
const stopped = (msg, notice) => { dl.state = 'blocked'; dl.notice = notice; const e = new Error(msg); e.blocked = true; return e; };
// the page is on screen and online (a phone cuts downloads off when the screen locks or the app
// is switched; they carry on from here)
const usable = () => new Promise((ok) => {
  const check = () => {
    if (document.hidden || !navigator.onLine) return;
    document.removeEventListener('visibilitychange', check); removeEventListener('online', check); ok();
  };
  document.addEventListener('visibilitychange', check); addEventListener('online', check); check();
});
// index.json, the first request to the download host. When it fails ("Failed to fetch"), it
// mostly fails within a second and on every visit: something between this browser and the host
// blocks it (an ad blocker or privacy extension, a VPN, a school, work or country filter). Players'
// logs show the same visitors failing again and again, and the bare "Failed to fetch" told them
// nothing. Tried 3 times, then said as it is. (No no-cors probe: COEP require-corp blocks it too.)
async function fetchIndex(base) {
  const url = base + 'index.json', host = new URL(url, location.href).host, WAITS = [2, 5];
  for (let attempt = 0; ; attempt++) {
    const t = performance.now();
    try { return await fetch(url); } catch (e) {
      const ms = Math.round(performance.now() - t);
      log(`game pack: ${host}/index.json failed (${e.name}: ${e.message}) after ${ms} ms, attempt ${attempt + 1}, ${navigator.onLine ? 'online' : 'offline'}${document.hidden ? ', page hidden' : ''}`);
      if (attempt >= WAITS.length) {
        dl.state = 'unreachable'; dl.notice = 'pack-host';
        const err = new Error(`Can't reach the game download (${host}). Something on this device or network blocks it: an ad blocker or privacy extension, a VPN, or a school, work or country filter. Allow ${host} or try another network, then reload. Or choose your own NFS4 folder.`);
        err.info = { host, ms, online: navigator.onLine };
        err.blocked = true;                                  // analytics: kind pack-host
        throw err;
      }
      status(`Can't reach the game download yet. Trying again in ${WAITS[attempt]} s…`);
      await new Promise((ok) => setTimeout(ok, WAITS[attempt] * 1000));
      await usable();
    }
  }
}
async function importPack(base) {
  status('Checking the game download…');
  // DecompressionStream: Safari 16.4 (iOS 16.4) and newer
  if (typeof DecompressionStream === 'undefined') throw stopped('This browser is too old to unpack the game download. Update it (on iPhone and iPad: iOS 16.4 or newer), then reload.', 'old');
  const ir = await fetchIndex(base);
  if (!ir.ok) throw new Error(`Game download unavailable (${ir.status}). Reload to retry.`);
  const idx = await ir.json();
  if (idx.format !== 1) throw new Error('Unknown game pack format. Reload to retry.');
  if (buildInfo?.exe_sha256 && idx.exe_sha256 !== buildInfo.exe_sha256)
    throw new Error(`The hosted game files don't match this build (nfs4.exe ${idx.exe_sha256.slice(0, 12)}…, build expects ${buildInfo.exe_sha256.slice(0, 12)}…).`);
  const root = await navigator.storage.getDirectory();
  let dir = await gameDir(true);
  if ((await readText(dir, '.pack-id')) !== idx.id) {               // other or no earlier download: start clean
    await root.removeEntry(GAME_DIR, { recursive: true }).catch(() => {});
    dir = await gameDir(true);
    await writeText(dir, '.pack-id', idx.id);
  }
  const doneChunks = new Set(((await readText(dir, '.pack-done')) || '').split(',').filter(Boolean));
  const todo = idx.chunks.filter((c) => !doneChunks.has(c.name));
  const sizeOf = (cs) => cs.reduce((s, c) => s + c.files.reduce((t, f) => t + f[1], 0), 0);
  const need = sizeOf(todo), total = sizeOf(idx.chunks), gzLeft = todo.reduce((s, c) => s + c.gz, 0);
  // room for it? Private and incognito windows get little storage, and a full disk fails late:
  // say so before downloading anything
  let est = null;
  try { est = await navigator.storage.estimate(); } catch {}
  if (est?.quota) {
    const free = est.quota - (est.usage || 0);
    log(`storage: ${(free / MB).toFixed(0)} MB free of ${(est.quota / MB).toFixed(0)} MB, the game needs ${(need / MB).toFixed(0)} MB more`);
    if (free < need * 1.02) {
      if (est.quota < total * 1.1) throw stopped(`This browser window doesn't have room for the game files (about ${(total / MB).toFixed(0)} MB): private and incognito windows get very little storage. Open the page in a normal window.`, 'quota_window');
      throw stopped(`Not enough free disk space for the game files: they need about ${((need - free) / MB + 20).toFixed(0)} MB more. Free some space, then reload.`, 'quota_disk');
    }
  }
  // on mobile data or data saver (Android tells): only on a click
  const conn = navigator.connection;
  if (conn && (conn.saveData || conn.type === 'cellular') && gzLeft > 50 * MB) {
    const how = conn.saveData ? 'data saver' : 'mobile data';
    dl.state = 'asked'; dl.notice = 'mobile_data';
    status(`You're on ${how}. The game is a one-time download of ${(gzLeft / MB).toFixed(0)} MB, kept in this browser afterwards. On Wi-Fi it starts by itself.`);
    const go = $('dl-go'); go.textContent = `Download ${(gzLeft / MB).toFixed(0)} MB`; go.hidden = false;
    log(`download: waiting for a click (${how}, ${(gzLeft / MB).toFixed(0)} MB)`);
    await new Promise((ok) => go.addEventListener('click', ok, { once: true }));
    go.hidden = true; dl.notice = ''; log('download: started by the click');
  }
  const dirs = new Map([['', dir]]);
  const subdir = async (path) => {
    const parts = path.split('/').slice(0, -1);
    let key = '', d = dir;
    for (const p of parts) { key += p + '/'; if (!dirs.has(key)) dirs.set(key, await d.getDirectoryHandle(p, { create: true })); d = dirs.get(key); }
    return d;
  };
  const t0 = performance.now();
  let got = idx.chunks.filter((c) => doneChunks.has(c.name)).reduce((s, c) => s + c.gz, 0), fresh = 0, file = '';
  Object.assign(dl, { state: 'downloading', got, total: idx.gz });
  $('progress').hidden = false;
  const rate = () => fresh / Math.max((performance.now() - t0) / 1000, 0.5);
  const show = () => {
    dl.got = got;
    $('progress').value = got / idx.gz;
    const secs = (performance.now() - t0) / 1000;
    status(`Downloading the game files… ${(got / MB).toFixed(0)} / ${(idx.gz / MB).toFixed(0)} MB` + (secs > 2 && rate() > 0 ? ` · ${(rate() / MB).toFixed(1)} MB/s` : '')
      + (onPhone() ? ' · Keep this page open: it carries on where it stopped.' : ''));
  };
  if (got) log(`game pack ${idx.id}: resuming, ${doneChunks.size}/${idx.chunks.length} chunks already here`);
  // the screen stays on while it downloads (a locked phone stops it); asked again after the page was away
  let lock = null;
  const wake = async () => { if (document.hidden || !navigator.wakeLock) return; try { lock = await navigator.wakeLock.request('screen'); } catch {} };
  document.addEventListener('visibilitychange', wake); wake();
  const ticker = setInterval(() => log(`download: ${(got / MB).toFixed(0)}/${(idx.gz / MB).toFixed(0)} MB, ${doneChunks.size}/${idx.chunks.length} chunks, ${(rate() / MB).toFixed(1)} MB/s${document.hidden ? ', page hidden' : ''}`), 10000);
  const WAITS = [2, 5, 15, 30, 60];                         // seconds before each retry of a chunk
  try {
    for (const c of idx.chunks) {
      if (doneChunks.has(c.name)) continue;
      let lastErr = null;
      for (let attempt = 0; ; attempt++) {
        const before = got, beforeFresh = fresh;
        let w = null;
        try {
          const r = await fetch(base + c.name);
          if (!r.ok) throw new Error(`${c.name}: HTTP ${r.status}`);
          const counted = r.body.pipeThrough(new TransformStream({ transform(b, ctl) { got += b.length; fresh += b.length; show(); ctl.enqueue(b); } }));
          const rd = counted.pipeThrough(new DecompressionStream('gzip')).getReader();
          let buf = new Uint8Array(0);                          // decoded bytes not yet written
          const pull = async () => { const { done, value } = await rd.read(); if (done) throw new Error(`${c.name}: ended early`); buf = buf.length ? concat(buf, value) : value; };
          for (const [path, size] of c.files) {
            file = path;
            const fh = await (await subdir(path)).getFileHandle(path.split('/').at(-1), { create: true });
            const isIni = path.toLowerCase() === 'nfs4.ini', ini = [];
            w = await openWritable(fh);
            let left = size;
            while (left > 0) {
              if (!buf.length) await pull();
              const n = Math.min(left, buf.length), part = buf.subarray(0, n);
              if (isIni) ini.push(part.slice()); else await w.write(exact(part));
              buf = buf.subarray(n); left -= n;
            }
            if (isIni) await w.write(patchIni(new TextDecoder('latin1').decode(concat(...ini)), settings.movies));
            await w.close(); w = null;
          }
          doneChunks.add(c.name);
          await writeText(dir, '.pack-done', [...doneChunks].join(','));
          break;
        } catch (e) {
          got = before; fresh = beforeFresh; show();
          // let go of the half-written file: an open one blocks the next try ("could not be modified")
          if (w) { try { await (w.abort ? w.abort() : w.close()); } catch {} }
          const away = document.hidden || !navigator.onLine;
          log(`game pack: ${c.name} failed (${e.name}: ${e.message}), attempt ${attempt + 1}${away ? ', page hidden or offline' : ''}, in ${file}`);
          if (/QuotaExceeded/.test(e.name) || attempt >= WAITS.length) { lastErr = e; break; }
          if (away) {                                            // cut off while away: not counted
            attempt--;
            status(`The download paused while this page was in the background. It carries on when the page is back.`);
          } else {
            status(`The download stopped (${e.message}). Trying again in ${WAITS[attempt]} s…`);
            await new Promise((ok) => setTimeout(ok, WAITS[attempt] * 1000));
          }
          await usable();
        }
      }
      if (lastErr) {
        dl.state = 'failed';
        const err = lastErr;
        let free = -1;
        try { const e2 = await navigator.storage.estimate(); free = ((e2.quota || 0) - (e2.usage || 0)) / MB; } catch {}
        // storage refusing the files (Safari words it "unknown transient reason (e.g. out of memory)")
        const full = /QuotaExceeded|UnknownError|NoModificationAllowed|InvalidState/.test(err.name) ? ' The browser would not store the files: free some disk space, leave private browsing, or close other tabs with this page.' : '';
        const out = new Error(`Download failed: ${err.message}.${full} Reload to continue where it stopped.`);
        out.info = { name: err.name, chunk: c.name, file, free_mb: Math.round(free), hidden: document.hidden, pct: Math.floor(got / idx.gz * 100) };
        throw out;
      }
    }
  } finally {
    clearInterval(ticker);
    document.removeEventListener('visibilitychange', wake);
    lock?.release().catch(() => {});
  }
  for (const d of idx.dirs || []) await subdir(d + '/');
  log(`game pack ${idx.id}: ${(fresh / MB).toFixed(0)} MB in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
  await writeText(dir, '.download-complete', 'complete');
  dl.state = 'done'; dl.got = idx.gz;
  $('progress').hidden = true;
  // keep the files: Safari otherwise deletes a site's storage after 7 days without a visit. Not on
  // Firefox, which asks the visitor about it (and keeps them anyway unless the disk runs full).
  if (!/Firefox/.test(navigator.userAgent)) navigator.storage.persist?.().then((p) => log('storage: kept for good:', p)).catch(() => {});
}

// Safari's FileSystemWritableFileStream.write() writes the whole ArrayBuffer behind a typed array,
// ignoring a subarray's offset and length, so only ever hand it arrays that cover their buffer.
const exact = (u) => (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength ? u : u.slice());
// Downloads made by Safari before that fix have files of the wrong size: compare every file with
// the pack index once per pack, and download again if any is off (files the page or the game
// rewrites, nfs4.ini, TEXT.ENG and the saves, are left out).
async function checkPack() {
  try {
    if (!(await hasGame())) return;
    const d = await gameDir(), id = await readText(d, '.pack-id');
    if (!id || (await readText(d, '.pack-checked')) === id) return;
    const base = await packSource();
    if (!base) return;
    const idx = await (await fetch(base + 'index.json')).json();
    if (idx.id !== id) return;
    let bad = 0, first = '';
    for (const c of idx.chunks) for (const [path, size] of c.files) {
      if (/^(nfs4\.ini|data\/text\/text\.eng|savedata\/.*)$/i.test(path)) continue;
      const parts = path.split('/');
      let ok = false;
      try { let h = d; for (const p of parts.slice(0, -1)) h = await h.getDirectoryHandle(p); ok = (await (await h.getFileHandle(parts.at(-1))).getFile()).size === size; } catch {}
      if (!ok) { bad++; first ||= path; }
    }
    if (bad) {
      log(`game files: ${bad} damaged (first: ${first}), downloading them again`);
      track('error', { kind: 'damaged', msg: `${bad} files` });
      for (const f of ['.download-complete', '.pack-done']) await d.removeEntry(f).catch(() => {});
      try { const t = await ciDir(await ciDir(d, 'data'), 'text'); await t.removeEntry(await ciFile(t, 'text.eng.orig')); } catch {}
    } else await writeText(d, '.pack-checked', id);
    return bad;
  } catch (e) { log('game files check failed:', e.message); }
  return 0;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// ------------------------------------------------------------------ names
// One name everywhere: the lobby, the relay (relay.mjs cleanName) and the game. The game keeps
// 10 characters and only has glyphs for plain letters, digits and a few signs.
const NAME_MAX = 10;
const cleanName = (v) => String(v || '').replace(/[^A-Za-z0-9 ._!-]/g, '').replace(/\s+/g, ' ').trimStart().slice(0, NAME_MAX);
// A name for a new browser: a word and 4 digits (up to 10 characters). Player and 4 digits alone
// were 9000 names, 887 of them players' by 2026-12-01, so a new player's laps could be refused as
// another player's (NFS2 Web's Racer and 3 digits were nearly all taken). freeName asks the server
// (players.mjs) for one nobody has.
const NAME_WORDS = ['Player', 'Racer', 'Driver', 'Turbo', 'Nitro', 'Rally', 'Pilot', 'Drift'];
const randomName = () => NAME_WORDS[Math.floor(Math.random() * NAME_WORDS.length)] + Math.floor(1000 + Math.random() * 9000);
async function freeName() {
  let n = randomName();
  for (let i = 0; i < 8; i++, n = randomName()) {
    const r = await fetch('__name?n=' + encodeURIComponent(n), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
    if (!r || r.state === 'free') return n;
  }
  return n;
}
// whether the name in the field is one the page gave (not one the player typed): those can change
// by themselves when they turn out to be another player's. Player and 4 digits: given by pages
// before the mark was kept.
const AUTO_NAME = 'nfs4.nameAuto';
const autoName = (n) => { try { const a = localStorage.getItem(AUTO_NAME); return a ? a === n : /^Player\d{4}$/.test(n); } catch { return false; } };
// Before the game starts, put the name where the game reads it:
//  - data/TEXT/TEXT.ENG: the default "Player1" (a string table: u32 offsets, then NUL-terminated
//    strings) that the game's name dialog offers until it has saved its own settings. Rebuilt each
//    time from the untouched copy TEXT.ENG.orig, so names never pile up.
//  - savedata/config.dat, once the game has saved it: the player name field (16 bytes at 0xF2C).
// OPFS names keep the case of the hosted files, so every lookup here ignores case.
async function ciDir(dir, name) { for await (const [n, h] of dir.entries()) if (h.kind === 'directory' && n.toLowerCase() === name.toLowerCase()) return h; return null; }
async function ciFile(dir, name) { for await (const [n, h] of dir.entries()) if (h.kind === 'file' && n.toLowerCase() === name.toLowerCase()) return n; return name; }
async function writeGameName(name) {
  name = cleanName(name).trim();
  if (!name) return;
  const latin = new TextEncoder();
  try {
    const text = await ciDir(await ciDir(await gameDir(), 'data'), 'text');
    const eng = await ciFile(text, 'text.eng'), bak = eng + '.orig';
    let orig = await fileBytes(text, bak);
    if (!orig) { orig = await fileBytes(text, eng); if (orig) await writeBytes(text, bak, orig); }
    if (orig) {
      const dv = new DataView(orig.buffer, orig.byteOffset, orig.byteLength), n = dv.getUint32(0, true) / 4;
      const strs = [];
      for (let i = 0; i < n; i++) { const o = dv.getUint32(i * 4, true); let e = o; while (e < orig.length && orig[e]) e++; strs.push(orig.subarray(o, e)); }
      const p1 = latin.encode('Player1'), nm = latin.encode(name);
      const eq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
      const out = strs.map((x) => (eq(x, p1) ? nm : x));
      const size = n * 4 + out.reduce((t, x) => t + x.length + 1, 0), buf = new Uint8Array(size), odv = new DataView(buf.buffer);
      let o = n * 4;
      out.forEach((x, i) => { odv.setUint32(i * 4, o, true); buf.set(x, o); o += x.length + 1; });
      await writeBytes(text, eng, buf);
    }
  } catch (e) { log('name: TEXT.ENG not patched:', e.message); }
  try {
    const save = await ciDir(await gameDir(), 'savedata');
    const cfgName = await ciFile(save, 'config.dat'), cfg = await fileBytes(save, cfgName);
    const o = 0xf2c;
    if (cfg && cfg.length >= o + 16) {
      let k = 0, ok = true;
      while (k < 16 && cfg[o + k]) { if (cfg[o + k] < 32 || cfg[o + k] > 126) ok = false; k++; }
      if (ok && k > 0 && k < 16) { cfg.fill(0, o, o + 16); cfg.set(latin.encode(name), o); await writeBytes(save, cfgName, cfg); }
    }
  } catch {}
  log(`name: the game will call you "${name}"`);
}
async function fileBytes(dir, name) { try { return new Uint8Array(await (await (await dir.getFileHandle(name)).getFile()).arrayBuffer()); } catch { return null; } }
async function writeBytes(dir, name, bytes) { await writeFile(dir, name, exact(bytes)); }

// The browser build renders through the Voodoo2 (Glide) driver -> WebGL2, and skips the FMVs
// (intro, menu attract demos): the game's movie streamer races its file reader thread and on
// multi-core machines can wait forever for the first frame (about 1 start in 4 natively, nearly
// every start in Safari). NoMovies is the modern patch's own switch for this.
const iniSet = (t, key, val) => (new RegExp(`^${key}\\s*=.*$`, 'mi').test(t) ? t.replace(new RegExp(`^${key}\\s*=.*$`, 'mi'), `${key}=${val}`) : t);
const patchIni = (t, movies = false) => iniSet(iniSet(iniSet(t, 'ThrashDriver', 'glide3x'), 'NoMovies', movies ? '0' : '1'), 'SingleProcAffinity', '1');

// --------------------------------------------------------------- settings
// Game Settings on the start page, kept in this browser (localStorage nfs4.settings) and used
// when the game starts: intro movies (nfs4.ini NoMovies), fullscreen, the fps counter, the
// resolutions the game offers (RT_SCREEN, glide.c), the render scale (gpu.c), controllers,
// volume and the touch controls (setupTouch: steering, size, side; on phones and tablets only).
const SETTINGS_DEFAULT = { fullscreen: false, fps: false, movies: false, pads: true, screen: 'auto', quality: 'auto', volume: 100,
  touchSteer: 'buttons', touchSize: 'auto', touchSwap: false };
const settings = { ...SETTINGS_DEFAULT };
try { Object.assign(settings, JSON.parse(localStorage.getItem('nfs4.settings') || '{}')); } catch {}
const saveSettings = () => { try { localStorage.setItem('nfs4.settings', JSON.stringify(settings)); } catch {} };
function setupSettings() {
  document.body.classList.toggle('touchdev', touchDevice());
  const els = [...document.querySelectorAll('[data-set]')];
  $('set-screen-auto').textContent = `Up to this screen (${screenPixels().replace('x', '×')})`;
  const draw = () => {
    for (const el of els) { const v = settings[el.dataset.set]; if (el.type === 'checkbox') el.checked = !!v; else el.value = String(v); }
    $('set-volume-out').textContent = `${settings.volume}%`;
    watchPads.show?.();
  };
  for (const el of els) el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
    const k = el.dataset.set;
    settings[k] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value;
    saveSettings(); draw();
  });
  $('set-reset').addEventListener('click', () => { Object.assign(settings, SETTINGS_DEFAULT); saveSettings(); draw(); });
  draw();
}
async function ensureIni() {
  try {
    const d = await gameDir();
    const fh = await d.getFileHandle('nfs4.ini');
    const t = await (await fh.getFile()).text(), u = patchIni(t, settings.movies);
    if (u !== t) { const w = await openWritable(fh); await w.write(u); await w.close(); log(`nfs4.ini: ThrashDriver=glide3x, NoMovies=${settings.movies ? 0 : 1}, SingleProcAffinity=1`); }
  } catch (e) { log('nfs4.ini not patched:', e.message); }
}

async function importFolder(files) {
  // webkitRelativePath = "<picked folder>/sub/file"; drop the first component.
  const list = [...files].filter((f) => {
    const name = f.name;
    return !name.startsWith('._') && name !== '.DS_Store' && f.webkitRelativePath.split('/').length > 1;
  });
  const rel = (f) => f.webkitRelativePath.split('/').slice(1).join('/');
  const exe = list.find((f) => rel(f).toLowerCase() === 'nfs4.exe');
  if (!exe) throw new Error('No nfs4.exe in that folder. Pick the folder that contains nfs4.exe, data and savedata.');
  if (buildInfo?.exe_sha256) {
    status('Checking nfs4.exe…');
    const h = await sha256(exe.blob ? await exe.blob() : exe);
    if (h !== buildInfo.exe_sha256)
      throw new Error(`This build was recompiled from the NFS4 Modern Patch beta nfs4.exe (veg.by/files/nfs4/nfs4_modern_patch_beta.7z); yours is different (expected ${buildInfo.exe_sha256.slice(0, 12)}…, got ${h.slice(0, 12)}…). Install that patch into your game folder and pick it again.`);
  }
  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(GAME_DIR, { recursive: true }); } catch {}
  const dir = await gameDir(true);
  const total = list.reduce((s, f) => s + f.size, 0);
  let done = 0;
  $('progress').hidden = false;
  // folders that differ only in case (a CD's data/MENUS and the patch's data/menus) are one folder
  // to the game, so merge them here; a later file of the same name (the patch's) wins
  const dirs = new Map([['', dir]]);
  for (const f of list) {
    const parts = rel(f).split('/');
    let d = dir, key = '';
    for (const p of parts.slice(0, -1)) {
      key += p.toLowerCase() + '/';
      if (!dirs.has(key)) dirs.set(key, (await ciDir(d, p)) || await d.getDirectoryHandle(p, { create: true }));
      d = dirs.get(key);
    }
    const fh = await d.getFileHandle(await ciFile(d, parts.at(-1)), { create: true });
    const src = f.blob ? await f.blob() : f;
    const w = await openWritable(fh);
    if (parts.length === 1 && parts[0].toLowerCase() === 'nfs4.ini') {
      const ini = patchIni(await src.text(), settings.movies);
      await w.write(ini);
    } else {
      await w.write(src);
    }
    await w.close();
    done += f.size;
    $('progress').value = done / total;
    status(`Copying game files… ${(done / 2 ** 20).toFixed(0)} / ${(total / 2 ** 20).toFixed(0)} MB`);
  }
  const marker = await openWritable(await dir.getFileHandle('.download-complete', { create: true }));
  await marker.write('complete'); await marker.close();
  $('progress').hidden = true;
}

// ------------------------------------------------------------------- video
// The recompiled game renders through Glide -> our GL ES 3 renderer (runtime/gpu.c),
// which draws into this canvas with WebGL2 when we call _rt_gpu_frame each frame.
function fitCanvas(canvas) {
  const dpr = devicePixelRatio || 1;
  const cw = Math.round(canvas.clientWidth * dpr), ch = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
}

// ------------------------------------------------------------------- input
// KeyboardEvent.code -> runtime key names (runtime/display.c key table)
const CODE_TO_KEY = {
  Escape: 'ESCAPE', Enter: 'RETURN', NumpadEnter: 'RETURN', Space: 'SPACE', Tab: 'TAB', Backspace: 'BACKSPACE',
  ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
  ShiftLeft: 'LSHIFT', ShiftRight: 'RSHIFT', ControlLeft: 'LCTRL', ControlRight: 'RCTRL', AltLeft: 'LALT', AltRight: 'RALT',
  Insert: 'INSERT', Delete: 'DELETE', Home: 'HOME', End: 'END', PageUp: 'PAGEUP', PageDown: 'PAGEDOWN',
};
for (let i = 1; i <= 12; i++) CODE_TO_KEY['F' + i] = 'F' + i;
for (let c = 65; c <= 90; c++) CODE_TO_KEY['Key' + String.fromCharCode(c)] = String.fromCharCode(c);
for (let d = 0; d <= 9; d++) CODE_TO_KEY['Digit' + d] = String(d);

// ------------------------------------------------------------- fullscreen
// The whole page goes fullscreen (the game, the fps and online badges stay on top). In Chrome the
// keyboard lock keeps Esc for the game while fullscreen (hold Esc to leave); elsewhere Esc leaves.
const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
const fsSupported = () => !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
async function toggleFullscreen() {
  try {
    if (fsElement()) { await (document.exitFullscreen || document.webkitExitFullscreen).call(document); return; }
    const el = document.documentElement;
    await (el.requestFullscreen ? el.requestFullscreen({ navigationUI: 'hide' }) : el.webkitRequestFullscreen());
  } catch (e) { log('fullscreen:', e.message || e); }
}
// iPhone Safari lets only videos go fullscreen; the page opened from a home-screen icon (a web
// app) has no browser bars at all, so on an iPhone the button and a card say how to do that.
const isIPhone = () => /iPhone|iPod/.test(navigator.userAgent) || new URLSearchParams(location.search).get('iphone') === '1';
const isWebApp = () => navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
const wantHomeScreenTip = () => !fsSupported() && isIPhone() && !isWebApp();
// An app's own browser (Instagram, Facebook, TikTok...), which can't run the game: its name, or ''.
// '; wv)' is Android's WebView, which other apps use for links.
function inAppBrowser() {
  const u = navigator.userAgent;
  return /Instagram/.test(u) ? 'Instagram' : /FBAN|FBAV|FB_IAB|FBIOS/.test(u) ? 'Facebook' : /BytedanceWebview|musical_ly|TikTok/.test(u) ? 'TikTok'
    : /\bLine\//.test(u) ? 'LINE' : /; wv\)/.test(u) ? 'app' : '';
}
// how to get to a real browser: on Android a button that opens Chrome (an intent link; the room
// goes as ?room=, see the top), on iPhone where the app keeps "Open in browser"; a link to copy on both
function showInApp(app) {
  const u = navigator.userAgent, link = location.href;
  $('inapp-app').textContent = app === 'app' ? 'this app' : app;
  $('inapp-link').value = link;
  $('inapp-android').hidden = !/Android/.test(u);
  $('inapp-ios').hidden = !/iPhone|iPad|iPod/.test(u);
  $('inapp-open').addEventListener('click', () => {
    const to = new URL(location.href), room = roomFromHash();
    to.hash = '';
    if (room) to.searchParams.set('room', room);
    log('in-app browser: opening Chrome');
    location.href = `intent://${to.host}${to.pathname}${to.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(to.href)};end`;
  });
  $('inapp-copy').addEventListener('click', async () => {
    const input = $('inapp-link');
    input.select();
    let ok = false;
    try { await navigator.clipboard.writeText(link); ok = true; } catch {}
    if (!ok) try { ok = document.execCommand('copy'); } catch {}
    $('inapp-copy').textContent = ok ? 'Copied' : 'Select and copy it';
  });
  // above the menu (on a phone the menu comes first and the card would be a long scroll down)
  const card = $('inapp'), layout = document.querySelector('.layout');
  layout.parentNode.insertBefore(card, layout);
  card.hidden = false;
  status(`The game can't run in ${app === 'app' ? 'this app' : app}'s own browser: open the page in Chrome or Safari (see above).`, true);
}
function showHomeScreenCard() {               // on the start page, until "Got it"
  if (!wantHomeScreenTip()) return;
  const card = $('ios-app');
  let seen = false;
  try { seen = localStorage.getItem('nfs4.homeScreenTip') === '1'; } catch {}
  card.hidden = seen;
  $('ios-app-ok').addEventListener('click', () => { card.hidden = true; try { localStorage.setItem('nfs4.homeScreenTip', '1'); } catch {} });
}
function setupHomeScreenTip() {               // in the game: the fullscreen button shows how
  const b = $('fullscreen'), tip = $('fstip');
  b.hidden = false;
  b.title = 'Fullscreen'; b.setAttribute('aria-label', 'How to play fullscreen');
  let timer = 0;
  const hide = () => { tip.hidden = true; clearTimeout(timer); };
  b.addEventListener('click', (ev) => {
    ev.stopPropagation(); b.blur();
    if (!tip.hidden) return hide();
    tip.hidden = false; clearTimeout(timer); timer = setTimeout(hide, 9000);
  });
  tip.addEventListener('click', hide);
}
function setupFullscreen() {
  const b = $('fullscreen');
  if (!fsSupported()) {                       // iPhone Safari: only videos can go fullscreen
    if (wantHomeScreenTip()) setupHomeScreenTip();
    return;
  }
  b.hidden = false;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); b.blur(); toggleFullscreen(); });
  const changed = () => {
    const on = !!fsElement();
    b.title = on ? 'Exit fullscreen (Alt+Enter)' : 'Fullscreen (Alt+Enter)';
    b.setAttribute('aria-label', b.title);
    document.body.classList.toggle('fs', on);
    const kb = on && navigator.keyboard?.lock;
    if (kb) navigator.keyboard.lock(['Escape']).catch(() => {}); else navigator.keyboard?.unlock?.();
    $('hint').textContent = 'Click to capture the mouse · ' + (kb ? 'hold Esc to leave fullscreen' : on ? 'Esc releases it and leaves fullscreen' : 'Esc releases it · Alt+Enter fullscreen');
  };
  document.addEventListener('fullscreenchange', changed);
  document.addEventListener('webkitfullscreenchange', changed);
}

function attachInput(mod, canvas) {
  const base = mod._rt_web_input();
  const QN = 1024;
  const heap = () => new Int32Array(mod.HEAPU8.buffer);
  const keyIndex = {};
  for (const [code, name] of Object.entries(CODE_TO_KEY)) keyIndex[code] = mod.ccall('rt_web_key_index', 'number', ['string'], [name]);

  function push(type, a, b) {
    const h32 = heap(), hi = base >> 2;
    const head = Atomics.load(h32, hi), tail = Atomics.load(h32, hi + 1);
    if (((head - tail) >>> 0) >= QN) return;                    // full: drop
    const e = hi + 2 + (head % QN) * 4;
    h32[e] = type; h32[e + 1] = a; h32[e + 2] = b; h32[e + 3] = 0;
    Atomics.store(h32, hi, (head + 1) | 0);
  }
  const held = new Set();
  const onKey = (down) => (ev) => {
    const idx = keyIndex[ev.code];
    if (idx === undefined || idx < 0) return;
    ev.preventDefault();
    if (down && held.has(ev.code) && !ev.repeat) return;
    if (down) held.add(ev.code); else held.delete(ev.code);
    push(1, idx, down ? 1 : 0);
  };
  // Alt+Enter toggles fullscreen; the game never sees that Enter (down or up)
  let fsEnter = false;
  window.addEventListener('keydown', (ev) => {
    if (ev.code === 'Enter' && ev.altKey) { ev.preventDefault(); ev.stopImmediatePropagation(); if (!ev.repeat) { fsEnter = true; toggleFullscreen(); } }
  }, true);
  window.addEventListener('keyup', (ev) => { if (ev.code === 'Enter' && fsEnter) { fsEnter = false; ev.preventDefault(); ev.stopImmediatePropagation(); } }, true);
  window.addEventListener('keydown', onKey(true));
  window.addEventListener('keyup', onKey(false));
  window.addEventListener('blur', () => { for (const c of held) push(1, keyIndex[c], 0); held.clear(); });

  // the game's cursor is relative (DirectInput): pointer lock gives clean deltas
  const acc = { x: 0, y: 0 };
  // (phones and tablets have no pointer lock: Android Chrome rejects the request with NotSupportedError)
  canvas.addEventListener('click', () => {
    if (document.pointerLockElement === canvas || !matchMedia('(any-pointer: fine)').matches) return;
    canvas.requestPointerLock?.()?.catch?.(() => {});
  });
  document.addEventListener('pointerlockchange', () => {
    const locked = document.pointerLockElement === canvas;
    $('hint').hidden = locked; document.body.classList.toggle('locked', locked);
  });
  canvas.addEventListener('mousemove', (ev) => {
    if (document.pointerLockElement !== canvas) return;
    // send deltas in 640x480 game coordinates (the runtime applies the game's sensitivity correction)
    const s = 640 / canvas.clientWidth;
    acc.x += ev.movementX * s; acc.y += ev.movementY * s;
    const dx = Math.trunc(acc.x), dy = Math.trunc(acc.y);
    acc.x -= dx; acc.y -= dy;
    if (dx || dy) push(2, dx, dy);
  });
  canvas.addEventListener('mousedown', (ev) => { if (document.pointerLockElement === canvas) push(3, ev.button === 2 ? 3 : 1, 1); });
  canvas.addEventListener('mouseup', (ev) => { if (document.pointerLockElement === canvas) push(3, ev.button === 2 ? 3 : 1, 0); });
  canvas.addEventListener('wheel', (ev) => { push(4, ev.deltaY < 0 ? 120 : -120, 0); ev.preventDefault(); }, { passive: false });
  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
  if (touchWanted()) setupTouch(mod, canvas, push, keyIndex);
  return (code, down) => { const idx = keyIndex[code]; if (idx !== undefined && idx >= 0) push(1, idx, down ? 1 : 0); };
}

// ------------------------------------------------------------------- touch
// Phones and tablets: controls over the game, held down like keys. NFS4 drives from the keyboard
// unless a controller is chosen in Options › Controllers (it doesn't switch by itself), so every
// control is a key: the arrows steer, gas and brake (and move through the menus), Space is the
// handbrake, OK = Enter, ESC = Esc, C changes the camera and B (held) looks behind. Steering by
// thumb stick or by tilting the phone presses the arrow keys once they're past a third of the way.
// A finger on the picture itself is the mouse: the cursor jumps to it, follows it, and lifting it
// clicks. ?touch=1 shows the controls anywhere, ?touch=0 hides them.
function touchDevice() {
  const q = new URLSearchParams(location.search).get('touch');
  if (q != null) return q !== '0';
  return navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches;
}
const touchWanted = () => touchDevice() && settings.touchSteer !== 'off';
const STEER_MODES = ['buttons', 'stick', 'tilt'];
const STEER_NAME = { buttons: 'buttons', stick: 'thumb stick', tilt: 'tilt' };
// keys: sent as keys; group: a finger slides between these
const CTL = {
  left: { keys: ['ArrowLeft'], group: 'steer' }, right: { keys: ['ArrowRight'], group: 'steer' },
  gas: { keys: ['ArrowUp'], group: 'pedal' }, brake: { keys: ['ArrowDown'], group: 'pedal' }, hb: { keys: ['Space'], group: 'pedal' },
  ok: { keys: ['Enter'] }, esc: { keys: ['Escape'] }, cam: { keys: ['KeyC'] }, look: { keys: ['KeyB'] },
  mode: { tap: true }, center: { tap: true },
};
const MIN_HOLD = 90;          // ms: a quick tap still lasts a few of the game's frames
const STICK = 64;             // px (at size 1) from where the thumb landed to full lock
const STEER_KEY = 0.35;       // stick or tilt past this: the arrow key is down
const TILT_FULL = 28;         // degrees of turning the phone to full lock (after a 2 degree dead zone)
const STEER_ICON = {
  buttons: '<path d="M10 7l-5 5 5 5M14 7l5 5-5 5"/>',
  stick: '<circle cx="12" cy="12" r="8"/><circle class="fill" cx="12" cy="12" r="3"/>',
  tilt: '<rect x="4" y="8" width="16" height="9" rx="2" transform="rotate(-18 12 12)"/>',
};
// iPhone asks once before a page may read the motion sensor, and only from a tap (Start, or the
// steering button): a refusal that came from outside a tap is asked again next time
let tiltAsk = null;
function askTilt() {
  const D = typeof DeviceOrientationEvent === 'undefined' ? null : DeviceOrientationEvent;
  if (typeof D?.requestPermission !== 'function') return Promise.resolve(true);
  if (!tiltAsk) tiltAsk = D.requestPermission().then((r) => r === 'granted', () => { tiltAsk = null; return false; });
  return tiltAsk;
}
function setupTouch(mod, canvas, push, keyIndex) {
  const box = $('touch');
  document.body.classList.add('touch');
  box.hidden = false;
  let steer = STEER_MODES.includes(settings.touchSteer) ? settings.touchSteer : 'buttons';
  log(`touch controls on, steering with ${STEER_NAME[steer]}`);

  // size: the setting (Auto: by the screen), never more than fits beside and above each other
  const size = () => {
    const auto = Math.max(0.8, Math.min(1.25, Math.min(innerWidth, innerHeight) / 390));
    const want = settings.touchSize === 'auto' ? auto : Number(settings.touchSize) || 1;
    const fit = Math.min((innerWidth - 64) / 344, (innerHeight - 40) / 252);
    box.style.setProperty('--ts', Math.max(0.6, Math.min(want, fit)).toFixed(3));
  };
  size(); addEventListener('resize', size);
  box.toggleAttribute('data-swap', !!settings.touchSwap);
  const toastEl = box.querySelector('.ttoast'); let toastT = 0;
  const toast = (t, ms = 3000) => { toastEl.textContent = t; toastEl.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { toastEl.hidden = true; }, ms); };

  // What is pressed is worked out again from the fingers at every event, never counted up and
  // down: a lost touchend (iOS drops them when its long-press text selection or callout takes
  // over a touch) can then not leave anything stuck.
  const fingers = new Map();          // 't'+touch id or 'm'+pointer id -> { ctl, x0 (the stick: where it landed) }
  const held = new Map();             // ctl -> when it went down (what the game has now)
  let releaseT = 0;
  const stickEl = box.querySelector('.tstick'), knob = stickEl.querySelector('i');
  const stick = { x: 0 };
  const tilt = { x: 0, phi: null, center: null, heard: false, check: 0 };
  const unit = () => STICK * (parseFloat(box.style.getPropertyValue('--ts')) || 1);
  const send = (c, down) => {
    const k = CTL[c]; if (!k) return;
    for (const code of k.keys || []) { const i = keyIndex[code]; if (i >= 0) push(1, i, down ? 1 : 0); }
    for (const b of box.querySelectorAll(`[data-ctl="${c}"]`)) b.classList.toggle('on', down);
    if (!down) return;
    try { navigator.vibrate?.(8); } catch {}
    if (c === 'mode') queueMicrotask(nextSteer);              // after this sync is done
    if (c === 'center') { tilt.center = tilt.phi; toast('Straight ahead is how the phone is held now.', 2000); }
  };
  const sync = () => {
    const now = performance.now(), want = new Set();
    for (const f of fingers.values()) if (f.ctl && f.ctl !== 'stick') want.add(f.ctl);
    const x = steer === 'stick' ? stick.x : steer === 'tilt' ? tilt.x : 0;
    if (x < -STEER_KEY) want.add('left');
    if (x > STEER_KEY) want.add('right');
    for (const [c, t] of held) {
      if (want.has(c)) continue;
      if (now - t < MIN_HOLD) { clearTimeout(releaseT); releaseT = setTimeout(sync, MIN_HOLD - (now - t) + 1); continue; }
      held.delete(c); send(c, false);
    }
    for (const c of want) if (!held.has(c)) { held.set(c, now); send(c, true); }
  };
  const stickTo = (dx) => {
    const u = unit();
    stick.x = dx == null ? 0 : Math.max(-1, Math.min(1, dx / u));
    knob.style.setProperty('--dx', `${(stick.x * u).toFixed(1)}px`);
    stickEl.classList.toggle('on', dx != null);
  };
  const ctlOf = (el) => (el instanceof Element ? el.closest('#touch [data-ctl]') : null);
  const ctlAt = (x, y) => ctlOf(document.elementFromPoint(x, y))?.dataset.ctl || null;
  // a finger keeps its control when it drifts off it, and slides to its neighbour (left and
  // right, gas, brake and handbrake)
  const slide = (cur, over) => (over && over !== cur && CTL[cur]?.group && CTL[over]?.group === CTL[cur].group ? over : cur);
  const land = (id, el, x) => {
    const c = el.dataset.ctl;
    if (c !== 'stick') { fingers.set(id, { ctl: c }); return; }
    if (![...fingers.values()].some((f) => f.ctl === 'stick')) fingers.set(id, { ctl: 'stick', x0: x });
  };
  const moved = (f, x, y) => { if (f.ctl === 'stick') stickTo(x - f.x0); else f.ctl = slide(f.ctl, ctlAt(x, y)); };
  const refresh = () => { if (![...fingers.values()].some((f) => f.ctl === 'stick')) stickTo(null); sync(); };

  // fingers: touch events, on window so every touch anywhere re-reads the whole list.
  // preventDefault on touchstart is what stops iOS's long press (text selection, the callout,
  // the magnifier); on pointerdown it doesn't.
  const touches = (ev) => {
    if (ev.type === 'touchstart') {
      for (const t of ev.changedTouches) { const el = ctlOf(t.target); if (el) land('t' + t.identifier, el, t.clientX); }
      if (ctlOf(ev.target)) { ev.preventDefault(); try { getSelection()?.removeAllRanges(); } catch {} }
    }
    const live = new Map([...ev.touches].map((t) => ['t' + t.identifier, t]));
    for (const [id, f] of fingers) {
      if (id[0] !== 't') continue;
      const t = live.get(id);
      if (t) moved(f, t.clientX, t.clientY); else fingers.delete(id);
    }
    refresh();
    if (ev.type === 'touchend' && steer === 'tilt' && !tilt.heard) askTilt().then((ok) => { if (ok) tiltOn(); });   // a tap: iPhone may ask now
  };
  for (const type of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) window.addEventListener(type, touches, { capture: true, passive: false });
  // a mouse (?touch=1 on a computer): pointer events
  box.addEventListener('pointerdown', (ev) => {
    const el = ctlOf(ev.target);
    if (!el) return;
    ev.preventDefault();
    if (ev.pointerType !== 'mouse') return;            // fingers: the touch events above
    try { el.releasePointerCapture(ev.pointerId); } catch {}   // so it can slide to another button
    land('m' + ev.pointerId, el, ev.clientX); refresh();
  });
  window.addEventListener('pointermove', (ev) => { const f = fingers.get('m' + ev.pointerId); if (f) { moved(f, ev.clientX, ev.clientY); refresh(); } });
  const lift = (ev) => { if (fingers.delete('m' + ev.pointerId)) refresh(); };
  window.addEventListener('pointerup', lift);
  window.addEventListener('pointercancel', lift);
  const releaseAll = () => { fingers.clear(); refresh(); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });
  window.addEventListener('blur', releaseAll);
  window.addEventListener('pagehide', releaseAll);
  box.addEventListener('contextmenu', (ev) => ev.preventDefault());
  // no text selection anywhere while playing (the start page's fields are hidden then)
  document.addEventListener('selectstart', (ev) => { if (!ev.target?.closest?.('input, textarea')) ev.preventDefault(); });

  // tilt: steering is how far the phone is turned (like a wheel, about the screen's axis) from
  // where it was held when tilt began or Straight ahead was pressed. The up direction, seen from
  // the phone (W3C deviceorientation beta and gamma), turns the other way to the phone; the
  // screen's own rotation only adds a constant, so portrait and either landscape read the same.
  const onOrient = (e) => {
    if (e.beta == null || e.gamma == null) return;
    tilt.heard = true;
    const b = e.beta * Math.PI / 180, g = e.gamma * Math.PI / 180;
    const ux = -Math.cos(b) * Math.sin(g), uy = Math.sin(b);
    if (Math.hypot(ux, uy) < 0.3) return;                   // lying nearly flat: no wheel to read
    const phi = Math.atan2(ux, uy);
    tilt.phi = phi;
    if (tilt.center == null) tilt.center = phi;
    let d = (tilt.center - phi) * 180 / Math.PI;
    if (d > 180) d -= 360; else if (d < -180) d += 360;
    const v = Math.abs(d) < 2 ? 0 : Math.sign(d) * Math.min(1, (Math.abs(d) - 2) / TILT_FULL);
    tilt.x = tilt.x * 0.4 + v * 0.6;
    if (steer === 'tilt') sync();
  };
  const tiltOn = () => {
    removeEventListener('deviceorientation', onOrient); addEventListener('deviceorientation', onOrient);
    clearTimeout(tilt.check);
    tilt.check = setTimeout(() => { if (!tilt.heard && steer === 'tilt') toast("Tilt can't read the motion sensor in this browser. The round button at the top right switches to buttons.", 6000); }, 2500);
  };
  const tiltOff = () => { removeEventListener('deviceorientation', onOrient); clearTimeout(tilt.check); tilt.x = 0; };
  const apply = () => {
    box.dataset.steer = steer;
    box.querySelector('.c-mode').innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${STEER_ICON[steer]}</svg>`;
    for (const [id, f] of fingers) if (f.ctl === 'stick' || CTL[f.ctl]?.group === 'steer') fingers.delete(id);
    stickTo(null);
    if (steer === 'tilt') { tilt.center = null; tiltOn(); } else tiltOff();
    sync();
  };
  const nextSteer = () => {
    steer = STEER_MODES[(STEER_MODES.indexOf(steer) + 1) % STEER_MODES.length];
    settings.touchSteer = steer; saveSettings();
    log(`touch controls: steering with ${STEER_NAME[steer]}`);
    toast(steer === 'tilt' ? 'Steering: tilt. Hold the phone like a wheel; the button beside this one sets straight ahead.'
      : steer === 'stick' ? 'Steering: thumb stick. Put your thumb down anywhere on it and slide.' : 'Steering: buttons.', steer === 'tilt' ? 5000 : 3000);
    apply();
  };
  apply();

  // the mouse: where the game's 640x480 picture is in the canvas (letterboxed like runtime/gpu.c).
  // The runtime multiplies mouse moves by 2.2 (runtime/dinput.c, mouse_scale) and the game's cursor
  // then moves that many pixels (at the default mouse sensitivity): divide it back out.
  const BOOST = 2.2;
  const picture = () => {
    const r = canvas.getBoundingClientRect(), p = mod._rt_gpu_stats() >> 3;
    const fw = mod.HEAPF64[p + 4], fh = mod.HEAPF64[p + 5], a = fw > 0 && fh > 0 ? fw / fh : 4 / 3;
    let w = r.width, h = r.height;
    if (w / h > a) w = h * a; else h = w / a;
    return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - h) / 2, sx: 640 / w / BOOST, sy: 480 / h / BOOST };
  };
  let cur = null;                                      // { id, x, y, down } the finger driving the cursor
  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' || cur) return;
    ev.preventDefault();
    const p = picture();
    cur = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, p, down: false, fx: 0, fy: 0 };
    // the game's cursor is relative (DirectInput): push it into the top-left corner, then to the finger
    push(2, -4000, -4000);
    push(2, Math.round((ev.clientX - p.x) * p.sx), Math.round((ev.clientY - p.y) * p.sy));
    const c = cur;
    setTimeout(() => { if (cur === c) { c.down = true; push(3, 1, 1); } }, 60);   // after the game has seen the cursor arrive
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!cur || ev.pointerId !== cur.id) return;
    cur.fx += (ev.clientX - cur.x) * cur.p.sx; cur.fy += (ev.clientY - cur.y) * cur.p.sy;
    cur.x = ev.clientX; cur.y = ev.clientY;
    const dx = Math.trunc(cur.fx), dy = Math.trunc(cur.fy);
    cur.fx -= dx; cur.fy -= dy;
    if (dx || dy) push(2, dx, dy);
  });
  const up = (ev) => {
    if (!cur || ev.pointerId !== cur.id) return;
    const c = cur; cur = null;
    if (c.down) push(3, 1, 0);
    else { push(3, 1, 1); setTimeout(() => push(3, 1, 0), 60); }   // a quick tap: still a whole click
  };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
  // the same safety net for the cursor finger: no fingers left on the screen, so its button is up
  const settle = (ev) => { if (cur && !ev.touches.length) up({ pointerId: cur.id }); };
  window.addEventListener('touchend', settle, true);
  window.addEventListener('touchcancel', settle, true);
}

// ------------------------------------------------------------------- controllers
// Gamepads and wheels reach the game as DirectInput joysticks (runtime/dinput.c): every frame
// each one's state goes into the runtime, 8 axes in DIJOYSTATE order (X Y Z Rx Ry Rz slider
// slider, -1..1), 32 buttons and the hat. So the game's default joystick setup (steer on X, gas
// and brake on Y) drives at once:
//   standard pads: X = left stick, Y = brake - gas (the triggers; else the stick), Z = gas,
//     Rz = brake (to map them apart), Rx/Ry = right stick; buttons A B X Y LB RB Back Start LS RS
//     LT RT (the d-pad is the hat and the arrow keys, not buttons); Start pauses
//   wheels: X = the wheel; pedals (axes resting at an end) go 0..1 from rest, the first two also
//     as Y (brake - gas) and alone as Z / Rz; the rest pass through.
// The game only takes the controllers it found at start, and the browser only shows one after a
// button press: the start page asks for a press and says what it found.
const PAD_BYTES = 116;
const padRest = new Map();          // gamepad id -> axis values when first seen (pedal detection)
function padList() {
  if (!settings.pads) return [];
  let all = [];
  try { all = [...(navigator.getGamepads?.() || [])].filter((p) => p && p.connected); } catch {}
  return all.sort((a, b) => isWheel(b) - isWheel(a));      // a wheel is controller 1
}
const isWheel = (p) => /wheel|racing|driving force|g2[579]\b|g9[02]\b|g923|t150|t248|t300|tmx|t-gt|fanatec|thrustmaster|momo/i.test(p.id);
const padName = (p) => p.id.replace(/\(.*?\)/g, '').replace(/standard gamepad/i, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Controller';
const clamp1 = (v) => (v < -1 ? -1 : v > 1 ? 1 : v);
function padState(p) {
  const ax = (i) => p.axes[i] || 0;
  const bv = (i) => (p.buttons[i] ? (typeof p.buttons[i].value === 'number' ? p.buttons[i].value : p.buttons[i].pressed ? 1 : 0) : 0);
  const axes = new Float32Array(8);
  let buttons = 0, pov = -1;
  const hat = (u, r, d, l) => { const x = r - l, y = d - u; if (!x && !y) return -1; return Math.round(((Math.atan2(x, -y) * 18000 / Math.PI) + 36000) % 36000); };
  if (p.mapping === 'standard') {
    const gas = bv(7), brake = bv(6);
    axes[0] = ax(0); axes[1] = clamp1(ax(1) + brake - gas); axes[2] = gas; axes[3] = ax(2); axes[4] = ax(3); axes[5] = brake;
    // not the d-pad (12-15) or Guide (16): the d-pad reaches the game as the arrow keys (writePads),
    // which move its menus, and as the hat, which a control can be set to (Pov); as buttons it would
    // also be taken as a button when setting a control up with it.
    [0, 1, 2, 3, 4, 5, 8, 9, 10, 11, 6, 7].forEach((src, i) => { if (bv(src) > 0.5) buttons |= 1 << i; });
    pov = hat(bv(12) > 0.5, bv(15) > 0.5, bv(13) > 0.5, bv(14) > 0.5);
    return { wheel: false, axes, buttons, pov };
  }
  if (!padRest.has(p.id)) padRest.set(p.id, Array.from(p.axes));
  const rest = padRest.get(p.id), pedals = [], other = [];
  for (let i = 1; i < p.axes.length && i < 16; i++) {
    if (i === 9 && p.axes.length > 9) continue;                   // the hat, on most wheels (below)
    (Math.abs(rest[i] || 0) > 0.9 ? pedals : other).push(i);
  }
  const pedal = (i) => (i === undefined ? 0 : Math.max(0, Math.min(1, (rest[i] - ax(i)) * Math.sign(rest[i]) / 2)));
  axes[0] = ax(0);
  axes[1] = clamp1(pedal(pedals[1]) - pedal(pedals[0]));
  axes[2] = pedal(pedals[0]); axes[5] = pedal(pedals[1]);
  axes[3] = other[0] !== undefined ? ax(other[0]) : 0; axes[4] = other[1] !== undefined ? ax(other[1]) : 0;
  axes[6] = pedal(pedals[2]); axes[7] = other[2] !== undefined ? ax(other[2]) : 0;
  for (let i = 0; i < 32 && i < p.buttons.length; i++) if (bv(i) > 0.5) buttons |= 1 << i;
  if (p.axes.length > 9 && ax(9) >= -1.01 && ax(9) <= 1.01) pov = Math.round((ax(9) + 1) / 2 * 7) * 4500;   // -1 up .. 1 up-left, ~1.29 centred
  return { wheel: isWheel(p), axes, buttons, pov };
}
let padSeq = 0;
const padPrev = { start: false, arrows: [false, false, false, false] };
function writePads(mod, key) {
  const base = mod._rt_web_pads?.(); if (!base) return;
  const dv = new DataView(mod.HEAPU8.buffer), pads = padList();
  padSeq++;
  for (let k = 0; k < 2; k++) {
    const o = base + k * PAD_BYTES, p = pads[k];
    dv.setUint32(o, padSeq, true);
    if (!p) { dv.setUint32(o + 4, 0, true); continue; }
    const s = padState(p);
    dv.setUint32(o + 4, 1, true); dv.setUint32(o + 8, s.wheel ? 1 : 0, true);
    for (let i = 0; i < 8; i++) dv.setFloat32(o + 12 + 4 * i, s.axes[i], true);
    dv.setUint32(o + 44, s.buttons >>> 0, true); dv.setInt32(o + 48, s.pov, true);
    const name = new TextEncoder().encode(padName(p).replace(/[^\x20-\x7e]/g, '')).slice(0, 63);
    mod.HEAPU8.set(name, o + 52); mod.HEAPU8[o + 52 + name.length] = 0;
    if (k === 0 && key && p.mapping === 'standard') {              // Start pauses; the d-pad works the menus
      const start = !!p.buttons[9]?.pressed;
      if (start !== padPrev.start) { key('Escape', start); padPrev.start = start; }
      ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].forEach((c, i) => {
        const d = !!p.buttons[12 + i]?.pressed;
        if (d !== padPrev.arrows[i]) { key(c, d); padPrev.arrows[i] = d; }
      });
    }
  }
}
// start page: say which controller the game will get (or how to make it show up)
function watchPads() {
  const el = $('pad'); if (!el || !navigator.getGamepads) return;
  const show = () => {
    const pads = padList();
    if (gameStarted && pads.length && !padsAtStart) { el.textContent = `${padName(pads[0])} connected: reload the page to drive with it.`; return; }
    if (gameStarted) return;
    el.textContent = !settings.pads ? ''
      : pads.length ? `Controller: ${pads.map(padName).join(', ')}. It drives right away (change it in the game's Options › Controllers).`
      : padSeen() ? 'Controller or wheel? Start Game asks for a press on it.' : 'Controller or wheel? Press any button on it before Start.';
  };
  watchPads.show = show;
  window.addEventListener('gamepadconnected', (e) => { log(`controller connected: ${e.gamepad.id} (${e.gamepad.mapping || 'raw'} mapping, ${e.gamepad.axes.length} axes, ${e.gamepad.buttons.length} buttons)`); show(); padSeen(true);
    if (gameStarted && !padsAtStart) { $('hint').textContent = 'Controller connected: reload the page to drive with it (the game looks for controllers at start)'; $('hint').hidden = false; } });
  window.addEventListener('gamepaddisconnected', show);
  show();
}
let padsAtStart = 0;
// a controller has been seen in this browser before (localStorage nfs4.padSeen)
function padSeen(set) {
  try { if (set) localStorage.setItem('nfs4.padSeen', '1'); return localStorage.getItem('nfs4.padSeen') === '1'; } catch { return false; }
}
// Start with Gamepads and wheels on but no controller seen yet: the browser only shows one after a
// press, and the game only takes the ones there at its start. So Start waits, over the whole page,
// for a press on one (or "Start without it", Enter or Esc), before anything loads. Only in a browser
// that has had a controller before: Gamepads and wheels is on by default here (NFS2 Web: off), and
// keyboard and phone players shouldn't get the question at every Start.
function waitForPad() {
  const box = $('padask');
  return new Promise((done) => {
    let timer = 0;
    const end = (why) => {
      clearInterval(timer); removeEventListener('gamepadconnected', check); removeEventListener('keydown', key, true);
      box.hidden = true; log(`controller prompt: ${why}`); done();
    };
    const check = () => { const p = padList(); if (p.length) end(`${padName(p[0])} pressed`); };
    const key = (e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); end('started without one'); } };
    $('padask-skip').onclick = () => end('started without one');
    addEventListener('gamepadconnected', check); addEventListener('keydown', key, true);
    timer = setInterval(check, 100);                       // some browsers only fill getGamepads() a moment later
    box.hidden = false; $('padask-skip').focus();
    check();
  });
}

// ------------------------------------------------------------------- audio
// The AudioContext is made inside the Start click (Safari only lets audio start during the
// click itself, not after the awaits in start()); startAudio() then plugs the game into it.
// The context runs at 44.1 kHz, the game's mix rate, and the browser converts it to the sound
// device's rate. ?audiorate=native (remembered; ?audiorate=44100 goes back) runs it at the
// device's own rate instead, and the worklet converts (audio-worklet.js): a test for Safari,
// where NFS3 Web's sound turned distorted and off pitch after a while.
let earlyAudio = null;
function audioRate() {
  try {
    const q = new URLSearchParams(location.search).get('audiorate');
    if (q) localStorage.setItem('nfs4.audioRate', q === 'native' ? 'native' : '44100');
    return localStorage.getItem('nfs4.audioRate') === 'native' ? 'native' : 44100;
  } catch { return 44100; }
}
function makeAudioContext() {
  // iPhone: Web Audio counts as ringer sound, muted by the silent switch, unless the page says it
  // plays media (Safari 17+, navigator.audioSession); set before the context is made
  try { if (navigator.audioSession && navigator.audioSession.type !== 'playback') navigator.audioSession.type = 'playback'; } catch {}
  try {
    const rate = audioRate();
    const ctx = new AudioContext(rate === 'native' ? { latencyHint: 'interactive' } : { sampleRate: 44100, latencyHint: 'interactive' });
    ctx.resume().catch(() => {});
    return { ctx, worklet: ctx.audioWorklet.addModule('audio-worklet.js') };
  } catch (e) { log('audio context failed:', e.message); return null; }
}
async function startAudio(mod) {
  const a = earlyAudio || makeAudioContext();
  if (!a) return null;
  const ctx = a.ctx;
  await a.worklet;
  const node = new AudioWorkletNode(ctx, 'ring-player', { outputChannelCount: [2] });
  node.port.postMessage({ buffer: mod.HEAPU8.buffer, ptr: mod._rt_web_audio(), beat: mod._rt_web_heartbeat() });
  node.port.onmessage = (e) => { const { under, secs } = e.data; if (under > 0.05 * 44100 * secs) log(`audio: ${(under / 441 / secs).toFixed(0)}% silence over ${secs.toFixed(0)} s (game mixed too little)`); };
  const gain = new GainNode(ctx, { gain: Math.max(0, Math.min(100, Number(settings.volume) || 0)) / 100 });
  node.connect(gain).connect(ctx.destination);
  const lat = () => `${ctx.sampleRate} Hz, latency ${Math.round((ctx.baseLatency || 0) * 1000)}+${Math.round((ctx.outputLatency || 0) * 1000)} ms`;
  log('audio context:', ctx.state, lat(), settings.volume !== 100 ? `(volume ${settings.volume}%)` : '', navigator.audioSession ? `(session ${navigator.audioSession.type})` : '');
  // the sound device changing under the page (headphones, a call taking the device) shows as
  // other latencies: log it, with the time, to line it up with what players hear. Chrome on
  // Windows flips between two of them (32 and 40 ms) all the time: one already logged isn't
  // logged again, and 10 lines at most.
  const latMs = () => ((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000;
  const latSeen = [latMs()];
  const latTimer = setInterval(() => {
    const ms = latMs();
    if (latSeen.some((s) => Math.abs(ms - s) < 5)) return;
    latSeen.push(ms);
    log(`audio context: now ${lat()} (before: ${latSeen.slice(0, -1).map(Math.round).join(', ')} ms)`);
    if (latSeen.length > 10) clearInterval(latTimer);
  }, 5000);
  // browsers keep audio suspended until a user gesture, and iOS stops it ("interrupted") for a
  // call, Siri or switching apps: then the next touch, click or key press starts it again.
  // Never wait for it here. Touches count as gestures on touchend, not on pointerdown.
  const GESTURES = ['pointerdown', 'touchend', 'click', 'keydown'];
  let armed = false;
  const resume = () => ctx.resume().then(() => {
    if (ctx.state !== 'running') return;
    armed = false; for (const e of GESTURES) window.removeEventListener(e, resume, true);
  }).catch(() => {});
  const arm = () => {
    if (armed || ctx.state === 'running' || ctx.state === 'closed') return;
    armed = true; log('audio waits for a touch, click or key press');
    for (const e of GESTURES) window.addEventListener(e, resume, true);
  };
  ctx.onstatechange = () => { log('audio context:', ctx.state); arm(); };
  document.addEventListener('visibilitychange', () => { if (!document.hidden && ctx.state !== 'running') { resume(); arm(); } });
  arm();
  return ctx;
}

function screenPixels() {
  const dpr = devicePixelRatio || 1, a = Math.round(screen.width * dpr), b = Math.round(screen.height * dpr);
  return `${Math.max(a, b)}x${Math.min(a, b)}`;
}
// Exit Game in the menu: the game can't start again in this page (its threads are done),
// so leave fullscreen and reload: the start page, with the game files already in place
async function backToPage() {
  gameDead = true;
  try { document.exitPointerLock?.(); } catch {}
  try { if (fsElement()) await (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch {}
  location.reload();
}
// what a stop of the game means for the player, in words they can act on
function abortText(what) {
  if (/fetching of the wasm failed|Load failed|Failed to fetch|NetworkError|network error/i.test(what)) return 'The game couldn\'t load: the connection dropped while it was downloading. Reload the page to try again.';
  if (/is not an object or function|LinkError|CompileError/i.test(what)) return 'This page and the game on the server don\'t match: a new version came out while it loaded. Reload the page.';
  return 'The game stopped: ' + what;
}
// The game stops itself (its own message box, then it quits and the page reloads) when it can't
// open a file: a game file missing or damaged, or storage too full to save. NFS4 says "STREAM -
// unable to open file '<file>'" or "Need For Speed files are corrupted". The reason is kept over
// the reload (sessionStorage) for init(): it checks the game files again and says what happened,
// instead of a start page that looks as if nothing did. (From NFS3 Web.)
function noteCrash(msg) {
  if (!/unable to open file|files are corrupted/i.test(msg)) return;
  const file = (/['`]\.?\\?([^'`]+)['`]/.exec(msg)?.[1] || '').replace(/\\/g, '/');
  try { sessionStorage.setItem('nfs4.crash', JSON.stringify({ msg, file })); } catch {}
}
function takeCrash() {
  try { const c = JSON.parse(sessionStorage.getItem('nfs4.crash') || 'null'); sessionStorage.removeItem('nfs4.crash'); return c; } catch { return null; }
}
// the game ended (crash or exit): say so over the game instead of leaving a frozen picture
let gameDead = false;
function gameStopped(msg) {
  gameDead = true;
  status(msg, true);
  const el = $('log'); el.hidden = false; el.classList.add('overlay');
  log(msg); flushLog();
}

// -------------------------------------------------------------------- boot
// load phases (seconds since the page opened), sent with the 'load' event and shown on /__stats:
// files = game files ready, click = Start pressed, wasm = runtime running, first = first frame,
// shown = the loading cover lifted (the game is really drawing)
const phase = {};
const mark = (k) => { if (phase[k] == null) phase[k] = Math.round(performance.now() / 100) / 10; };

async function start() {
  $('start').disabled = true;
  if (settings.pads && padSeen() && !padList().length && !new URLSearchParams(location.search).has('autostart')) await waitForPad();
  mark('click');                                                     // after the controller prompt: the load phases stay the game's
  padsAtStart = padList().length;
  if (touchWanted() && settings.touchSteer === 'tilt') askTilt();      // still inside the Start tap
  if (padsAtStart) log(`controllers for the game: ${padList().map((p) => `${padName(p)} (${p.mapping || 'raw'}${isWheel(p) ? ', wheel' : ''})`).join(', ')}`);
  status('Loading the recompiled game…');
  log('settings:', Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(' '));
  await ensureIni();
  await writeGameName($('pname')?.value);
  const startT = performance.now();
  const dev = await deviceInfo();
  log('device:', Object.entries(dev).map(([k, v]) => `${k}=${v}`).join(' '));
  if (dev.software) log('WARNING: the browser renders without the GPU (hardware acceleration is off or blocked); expect low frame rates');
  track('start', { online: !!net.id, gpu: String(dev.gpu || ''), dpr: dev.dpr, cores: dev.cores, software: !!dev.software });
  if (net.id) track('online_start', { players: net.peers.size + 1 });
  if (net.id) log(`online: room ${net.room} "${net.info?.name}", ${net.peers.size + 1} player(s), node ${net.id}`);
  log('loading dist/nfs4.js');
  const { default: NFS4 } = await import('./dist/nfs4.js');
  log('instantiating wasm + starting worker pool (cores:', navigator.hardwareConcurrency + ')');
  const mod = await NFS4({
    setStatus: (t) => t && log('[emscripten]', t),
    monitorRunDependencies: (n) => log('[emscripten] pending dependencies:', n),
    onAbort: (what) => { log('ABORT', what); track('error', { kind: 'abort', msg: String(what) }); gameStopped(abortText(String(what))); },
    onGameMessage: (t) => { log('ERROR game message:', t); track('error', { kind: 'message', msg: t }); noteCrash(t); },
    onLap: reportLap,                                                // each lap the player finishes (game.c)
    onGameExit: (code) => {
      if (code === 0) { log('game quit: back to the start page'); backToPage(); return; }
      log('ERROR game exited, code', code); track('error', { kind: 'exit', msg: 'code ' + code }); gameStopped('The game closed itself (see the log). Reload the page to start again.');
    },
    // the screen in pixels, landscape: the game offers the resolutions that fit (glide.c)
    arguments: ['/opfs/nfs4', `RT_SCREEN=${settings.screen === 'auto' ? screenPixels() : settings.screen}`],
    // controllers before the game looks for them (it does once, right at start)
    preRun: [(m) => { try { writePads(m); } catch {} }],
    print: (t) => console.log(t),
    printErr: (t) => console.log(t),
  });
  log('runtime ready, game thread running');
  mark('wasm');
  if (net.id) { mod.ccall('rt_net_set_node', null, ['string'], [net.id]); net.attach(mod); net.setState('game'); showNetBadge(); }
  startPerfLog(mod);
  // replays of races with laps on the lap records go there too (replay-watch.js)
  gameDir().then((dir) => watchReplay({ dir, race: () => races.current, key: () => me.k, log })).catch(() => {});
  // keep the log over the game until frames arrive (always with ?log)
  const keepLog = logWanted();
  $('log').classList.add('overlay'); document.body.appendChild($('log'));
  $('log').hidden = !keepLog;
  gameStarted = true;
  $('setup-wrap').hidden = true; $('bg').hidden = true;
  $('screen').style.display = 'block';
  $('hint').hidden = false;
  setupFullscreen();
  // Loading cover: up until the game has really drawn a few frames (the first ones are an
  // empty screen), then a small "Loading…" badge whenever no new frame comes for 1.5 s
  // (the game loading a track, or stuck). This is the page's own text, never the game's.
  const cover = $('loading'), badge = $('loadbadge');
  cover.hidden = false;
  const canvas = $('canvas');
  const key = attachInput(mod, canvas);
  setInterval(() => writePads(mod, key), 8);                      // ~120 Hz, also with the tab in the background
  startAudio(mod).catch((e) => log('audio unavailable:', e.message || e));

  let fpsN = 0, fpsT = performance.now(), first = true, stalled = false, lastFresh = performance.now();
  $('fps').hidden = !settings.fps;
  function frame() {
    if (gameDead) return;
    fitCanvas(canvas);
    const m0 = performance.now();
    const fresh = mod._rt_gpu_frame(canvas.width, canvas.height);
    const mt = performance.now() - m0; hitch.mainMs += mt; hitch.mainMax = Math.max(hitch.mainMax, mt);
    if (fresh < 0) { status('WebGL2 is not available in this browser.', true); return; }
    if (fresh) {
      if (stalled) log(`stall over after ${((performance.now() - lastFresh) / 1000).toFixed(1)} s`);
      stalled = false; lastFresh = performance.now();
      fpsN++;
      if (first) { first = false; mark('first'); log('first frame'); track('first_frame', { secs: (performance.now() - startT) / 1000 }); playStats.played = true; }
      playStats.frames++;
      if (!cover.hidden && playStats.frames >= 8) {
        cover.hidden = true; mark('shown');
        track('load', { ...phase, cached: !phase.download });
        log('load phases:', Object.entries(phase).map(([k, v]) => `${k}=${v}s`).join(' '));
      }
      badge.hidden = true;
    }
    if (cover.hidden && document.visibilityState === 'visible' && performance.now() - lastFresh > 1500) badge.hidden = false;
    if (!cover.hidden && performance.now() - startT > 30000) $('loading-text').textContent = 'Still loading… if this stays black, reload the page.';
    const now = performance.now();
    if (first && !stalled && now - lastFresh > 30000) { stalled = true; log('stall: no first frame 30 s after start'); }
    if (!first && !stalled && now - lastFresh > 5000 && document.visibilityState === 'visible') {
      stalled = true; log('stall: no new frame from the game for 5 s'); track('error', { kind: 'stall', msg: 'no frame for 5 s' });
    }
    if (!first) playStats.ms += now - (frame.last ?? now);
    if (frame.last) { hitch.raf = Math.max(hitch.raf, now - frame.last); hitch.intervals.push(now - frame.last); }
    if (fresh && hitch.lastFresh) hitch.game = Math.max(hitch.game, now - hitch.lastFresh);
    if (fresh) { hitch.lastFresh = now; hitch.frames++; }
    frame.last = now;
    if (now - fpsT >= 1000) { $('fps').textContent = `${Math.round(fpsN * 1000 / (now - fpsT))} fps`; fpsN = 0; fpsT = now; }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

// This browser's graphics and device, logged once at start (and sent with the start event),
// so a slow machine can be told apart from slow code: software rendering, a weak GPU,
// a high-DPI screen, battery saving...
async function deviceInfo() {
  const d = { cores: navigator.hardwareConcurrency || 0, mem: navigator.deviceMemory || 0, dpr: devicePixelRatio || 1,
    screen: `${screen.width}x${screen.height}`, window: `${innerWidth}x${innerHeight}`, isolated: crossOriginIsolated };
  try {
    const gl = document.createElement('canvas').getContext('webgl2', { powerPreference: 'high-performance' });
    if (!gl) d.gpu = 'no WebGL2';
    else {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      d.gpu = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      d.vendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
      d.maxtex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      d.software = /SwiftShader|llvmpipe|softpipe|Basic Render|Software/i.test(d.gpu);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch (e) { d.gpu = 'error ' + e.message; }
  try { const b = await navigator.getBattery?.(); if (b) d.battery = `${Math.round(b.level * 100)}%${b.charging ? ' charging' : ' on battery'}`; } catch {}
  try { const ua = await navigator.userAgentData?.getHighEntropyValues?.(['platformVersion', 'architecture', 'fullVersionList']);
    if (ua) d.platform = `${ua.platform} ${ua.platformVersion || ''} ${ua.architecture || ''}`.trim(); } catch {}
  return d;
}

// Perf log: every 2 s while the game runs, this browser's frame pacing (frames shown, frames
// the game made, time the game waited for the screen, render scale) and, online, one part per
// peer (link, round trip, packets, losses, longest gap between packets). It goes to the server
// with the rest of the log (build/clientlogs/), so lag can be looked at afterwards.
//
// It also lowers the render scale when the GPU can't keep up: the game draws 640x480 and we
// scale that by a whole number to fill the screen, which on a big or high-DPI screen means
// rendering up to 2560x1920. If frames are ready but the screen doesn't take them in time,
// the next lower scale is used (and remembered in this browser). ?scale=N forces one.
const hitch = { raf: 0, game: 0, frames: 0, lastFresh: 0, mainMs: 0, mainMax: 0, intervals: [] };
const fixedScale = () => { try { return Number(new URLSearchParams(location.search).get('scale')) || Number(settings.quality) || 0; } catch { return 0; } };
const savedScale = () => { try { return fixedScale() || Number(localStorage.getItem('nfs4.maxScale')) || 3; } catch { return 3; } };
function startPerfLog(mod) {
  if (net.id) log(`net: room ${net.room} (${net.info?.name || ''}) as "${$('pname')?.value || ''}" id ${net.id}`);
  const forced = !!fixedScale();
  let maxScale = savedScale(), slow = 0;
  mod._rt_gpu_set_max_scale(maxScale);
  log(`perf: render scale limit ${maxScale}${forced ? ' (fixed: Sharpness setting or ?scale)' : ''}`);
  const stats = () => { const p = mod._rt_gpu_stats() >> 3; return Array.from(mod.HEAPF64.subarray(p, p + 6)); };
  let t = performance.now(), prev = stats();
  setInterval(() => {
    const now = performance.now(), secs = (now - t) / 1000; t = now;
    const cur = stats(), [pub, rep, wait] = cur.map((v, i) => v - prev[i]); prev = cur;
    const [, , , scale, fw, fh] = cur;
    const shown = hitch.frames / secs, made = pub / secs, waitShare = wait / (secs * 1000);
    const iv = hitch.intervals.sort((a, b) => a - b), hz = iv.length > 10 ? 1000 / iv[Math.floor(iv.length * 0.1)] : 60;
    const visible = document.visibilityState === 'visible';
    if (visible && shown > 5) { net.myFps = Math.round(shown); try { localStorage.setItem('nfs4.lastFps', String(net.myFps)); } catch {} }
    log(`perf ${visible ? '' : '[tab hidden] '}fps=${Math.round(shown)} made=${Math.round(made)} replaced=${rep} wait=${Math.round(waitShare * 100)}% hz=${Math.round(hz)}`
      + ` maxframe=${Math.round(hitch.game)}ms raf=${Math.round(hitch.raf)}ms main=${(hitch.mainMs / Math.max(1, iv.length)).toFixed(1)}/${Math.round(hitch.mainMax)}ms scale=${scale} (${fw}x${fh})`
      + (net.id ? ' | ' + (net.netStats().join(' | ') || 'no peers') : ''));
    // frames are waiting for the screen, but the screen runs well below its refresh rate: GPU-bound
    const gpuBound = visible && hitch.lastFresh && shown < hz * 0.9 && (waitShare > 0.2 || rep > secs * 3);
    slow = gpuBound ? slow + 1 : 0;
    if (!forced && slow >= 2 && scale > 1) {
      maxScale = scale - 1; slow = 0;
      mod._rt_gpu_set_max_scale(maxScale);
      try { localStorage.setItem('nfs4.maxScale', String(maxScale)); } catch {}
      log(`perf: GPU can't keep up (${Math.round(shown)} fps at ${fw}x${fh}), render scale lowered to ${maxScale}`);
    }
    Object.assign(hitch, { raf: 0, game: 0, frames: 0, mainMs: 0, mainMax: 0, intervals: [] });
  }, 2000);
  document.addEventListener('visibilitychange', () => log(`perf: tab ${document.visibilityState}`));
}

function showNetBadge() {
  const b = $('netbadge');
  const draw = () => {
    const s = net.summary();
    b.textContent = `${s.name || 'Room ' + s.room} · ${s.players} player${s.players === 1 ? '' : 's'}` + (s.peers.length ? ' · ' + s.peers.join(' · ') : ' · waiting for friends')
      + (s.best ? ` · best host: ${s.best.name}${s.best.me ? ' (create the game)' : ''}` : '');
  };
  b.hidden = false; draw();
  net.addEventListener('status', draw);
  b.onclick = () => navigator.clipboard?.writeText(roomLink(net.room)).then(() => { b.textContent = 'Room link copied'; setTimeout(draw, 1200); });
}

// ------------------------------------------------------------------ lobby
// Room browser and room page. Rooms live on the relay (relay.mjs); we join
// before Start so everyone sees each other (and WebRTC links come up) early.
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
// a player's country (two letters, from the server: Cloudflare's guess by address) as its flag,
// the country's name on hover; null when unknown
const regionName = (() => { try { const d = new Intl.DisplayNames(['en'], { type: 'region' }); return (c) => { try { return d.of(c) || c; } catch { return c; } }; } catch { return (c) => c; } })();
function flag(cc) {
  if (!/^[A-Z]{2}$/.test(cc || '')) return null;
  const name = regionName(cc);
  return el('span', { className: 'flag', role: 'img', ariaLabel: name, title: name, textContent: String.fromCodePoint(...[...cc].map((ch) => 0x1f1a5 + ch.charCodeAt(0))) });
}
// a name with its flag in front
const flagged = (name, cc, props = {}) => el('span', props, ...[flag(cc), name].filter(Boolean));
const pingClass = (ms) => (ms < 60 ? 'ping-good' : ms < 130 ? 'ping-ok' : 'ping-bad');
const savedPass = (code) => { try { return sessionStorage.getItem('nfs4.pass.' + code) || ''; } catch { return ''; } };
const savePass = (code, pw) => { try { pw ? sessionStorage.setItem('nfs4.pass.' + code, pw) : sessionStorage.removeItem('nfs4.pass.' + code); } catch {} };
let gameStarted = false;
let fixName = async () => false;     // setupOnline

// ------------------------------------------------------------------ the player's name
// "Your name" is the name of this browser's player (players.mjs). While it is typed the server
// says whose a name is; a change is taken on Enter or when the field is left, and the lap
// records follow it. A server without players (older) answers nothing: the name then works as
// before, and no hint shows.
let playersOn = false;
const NAME_HINTS = {
  yours: ['ok', 'Yours, with your lap records.'],
  free: ['', 'Free: it becomes yours with your first lap or room.'],
  old: ['ok', 'Has lap records from before: they become yours with it.'],
  taken: ['bad', "Another player's name. Pick another, or if it's yours, enter your passphrase:"],
  bad: ['bad', 'Please pick another name.'],
  limit: ['bad', 'Three name changes a day: try again tomorrow.'],
  busy: ['bad', 'The server is busy. Try again in a minute.'],
};
function nameHint(state, pre = '') {
  const h = $('name-hint'); if (!h) return;
  if (!playersOn || !NAME_HINTS[state]) { h.hidden = true; return; }
  const [cls, text] = NAME_HINTS[state];
  h.className = 'namehint ' + cls; h.hidden = false;
  h.replaceChildren(document.createTextNode(`${pre ? pre + ' ' : ''}${text} `), Object.assign(document.createElement('a'), { href: '#player', textContent: 'Use on another device' }));
}
// the server's word on our player ({p, n}): the name field follows it
function playerIs(r, why = '') {
  if (!r?.p) return;
  const changed = me.p !== r.p || me.n !== r.n;
  me.p = r.p; me.n = r.n;
  const f = $('pname');
  if (r.n && f && f.value.trim() !== r.n) { f.value = r.n; try { localStorage.setItem('nfs4.name', r.n); } catch {} }
  if (changed) { log(`player ${r.p} ${r.n}${why ? ` (${why})` : ''}`); document.dispatchEvent(new Event('nfs4-player')); }
  nameHint('yours');
}

function setupOnline() {
  const name = $('pname');
  // a name from the start: the saved one, else a random Player1234 (everyone being "Player"
  // makes the in-game lists useless)
  try { name.value = cleanName(localStorage.getItem('nfs4.name')).trim(); } catch {}
  if (!name.value) { name.value = randomName(); try { localStorage.setItem('nfs4.name', name.value); localStorage.setItem(AUTO_NAME, name.value); } catch {} }
  name.addEventListener('input', () => {
    const c = cleanName(name.value); if (c !== name.value) name.value = c;
    try { localStorage.setItem('nfs4.name', name.value.trim()); localStorage.removeItem(AUTO_NAME); } catch {}
  });
  const myName = () => cleanName(name.value).trim();
  // the page's name turned out to be another player's (st: its state): a free one instead, and
  // the player's own when it has a player without a name yet
  fixName = async (st, hasPlayer) => {
    const old = myName();
    if (st !== 'taken' || !old || !autoName(old) || (me.p && me.n)) return false;
    const n = await freeName();
    if (myName() !== old) return false;
    name.value = n;
    try { localStorage.setItem('nfs4.name', n); localStorage.setItem(AUTO_NAME, n); } catch {}
    log(`name: ${old} is another player's, now ${n}`);
    if (hasPlayer && me.k) {
      const r = await playerApi('__name', { k: me.k, n, s: logSession });
      if (r?.p && !r.error) { playerIs(r, 'new name'); return true; }
    }
    nameHint('free', `${old} was another player's name, so you're ${n} now.`);
    return true;
  };
  // whose our name is: asked once at start, then while typing; changed on Enter or leaving the field
  me.ready.then(async () => {
    if (!me.k) return;
    const r = await playerApi('__me', { k: me.k, n: myName(), s: logSession });
    if (!r) return;
    playersOn = true;
    if (r.p) playerIs(r);
    else nameHint(r.state);
    // a player with no name yet, or none: is the page's name free?
    if (r.p && !r.n) {
      const s = await fetch('__name?n=' + encodeURIComponent(myName()), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
      if (s && s.owner !== me.p) await fixName(s.state, true);
    } else if (!r.p) await fixName(r.state, false);
  });
  let checkTimer = 0;
  name.addEventListener('input', () => {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(async () => {
      const n = myName();
      if (!playersOn || !n) return;
      if (me.p && n === me.n) { nameHint('yours'); return; }
      const r = await fetch('__name?n=' + encodeURIComponent(n), { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
      if (r && myName() === n) nameHint(r.owner && r.owner === me.p ? 'yours' : r.state);
    }, 350);
  });
  name.addEventListener('change', async () => {
    const n = myName();
    if (!playersOn || !me.k || !n || n === me.n) return;
    clearTimeout(checkTimer);
    const r = await playerApi('__name', { k: me.k, n, s: logSession });
    if (!r) return;
    if (r.error) {
      log(`name: ${n} not taken (${r.error})`);
      if (r.p) playerIs(r);          // back to the name the player has (no player yet: the field keeps what was typed)
      nameHint(r.error, `${n}:`); return;
    }
    playerIs(r, 'new name');
  });
  // rooms: the relay gets the key too, and plays us under our player's name
  net.player = () => me.ready.then(() => (me.k ? { k: me.k, s: logSession } : null));
  const needName = () => {
    if (myName()) return false;
    message('Enter your name first.'); name.focus(); return true;
  };
  const message = (t) => { $('lobby-msg').textContent = t || ''; $('lobby-msg').hidden = !t; };
  const server = (t, cls = '') => { $('server-state').textContent = t; $('server-state').className = 'pill ' + cls; };
  let joining = null;          // room code waiting for a password

  // ---- room list
  function drawRooms() {
    const tb = $('rooms').tBodies[0]; tb.textContent = '';
    const racers = String(Math.min(999, net.rooms.reduce((n, r) => n + r.players.length, 0))).padStart(3, '0');
    $('online-count').replaceChildren(...[...racers].map((d) => el('i', { textContent: d })));
    const rooms = [...net.rooms].sort((a, b) => (a.racing - b.racing) || (b.players.length - a.players.length) || (b.created - a.created));
    $('rooms-empty').hidden = rooms.length > 0; $('rooms').hidden = !rooms.length;
    for (const r of rooms) {
      const full = r.players.length >= r.max;
      const rtts = r.players.map((p) => p.rtt).filter((x) => x != null);
      const ping = net.relayRtt != null && rtts.length ? Math.round(net.relayRtt + rtts.reduce((a, b) => a + b, 0) / rtts.length) : null;
      const title = el('div', { className: 'rname', textContent: r.name });
      if (r.locked) title.append(el('span', { className: 'tag', textContent: 'password', title: 'Needs a password' }));
      if (r.racing) title.append(el('span', { className: 'tag race', textContent: 'racing', title: 'Someone in this room is in the game' }));
      const who = el('div', { className: 'sub' }, ...r.players.flatMap((p, i) => [...(i ? [', '] : []), flagged(p.name, p.cc)]));
      const join = el('button', { className: 'small', textContent: full ? 'Full' : 'Join', disabled: full || !!net.id });
      join.onclick = () => joinRoom(r.code, r.locked ? null : '', r.name);
      tb.append(el('tr', {},
        el('td', {}, title, who),
        el('td', { textContent: `${r.players.length}/${r.max}` }),
        el('td', { className: ping != null ? pingClass(ping) : '', textContent: ping != null ? `${ping} ms` : '–' }),
        el('td', {}, join)));
    }
  }

  // ---- in a room
  function drawRoom() {
    const inRoom = !!net.id;
    $('lobby').hidden = inRoom || gameStarted; $('inroom').hidden = !inRoom || gameStarted;
    if (!inRoom) return;
    $('room-title').textContent = net.info?.name || net.room;
    if (net.info?.locked) $('room-title').append(el('span', { className: 'tag', textContent: 'password' }));
    const ul = $('members'); ul.textContent = '';
    ul.append(el('li', {}, flagged(`${myName() || 'Player'} (you)`, net.cc), el('span', { className: 'muted', textContent: net.relayRtt != null ? `server ${Math.round(net.relayRtt)} ms` : '' })));
    for (const p of net.peers.values()) {
      const r = net.rttTo(p);
      const right = el('span', {},
        el('span', { className: r != null ? pingClass(r) : 'muted', textContent: r != null ? `${Math.round(r)} ms` : '…' }),
        el('span', { className: 'muted', textContent: ` · ${p.direct ? (p.turn ? 'via TURN' : 'direct') : 'via server'}${p.state === 'game' ? ' · in game' : ''}` }));
      ul.append(el('li', {}, flagged(p.name, p.cc), right));
    }
    if (!net.peers.size) ul.append(el('li', {}, el('span', { className: 'muted', textContent: 'Waiting for friends… send them the invite link.' })));
    const best = net.bestHost();
    $('best-host').textContent = best ? `Best host: ${best.me ? 'you' : best.name} (slowest link ${best.worst} ms, counting ping and frame rate). The host has no input lag; everyone else has one round trip to the host.` : '';
    $('share-link').textContent = roomLink(net.room);
  }
  const redraw = () => { drawRooms(); drawRoom(); };

  async function joinRoom(code, password, label) {
    if (needName()) return;
    if (password == null) { askPassword(code, label); return; }
    message('');
    try {
      await net.join(code, myName(), password);
      savePass(code, password);
      track('room_join', { locked: !!password });
      history.replaceState(null, '', '#room=' + code);
      $('pass-form').hidden = true; joining = null;
    } catch (e) {
      if (e.code === 'password') { askPassword(code, label, e.message); return; }
      message(e.message);
      if (e.code === 'gone') history.replaceState(null, '', location.pathname + location.search);
    }
    redraw();
  }
  function askPassword(code, label, err) {
    joining = code;
    $('pass-label').textContent = `Password for ${label || code}`;
    $('pass-form').hidden = false; $('create-form').hidden = true;
    if (err) message(err);
    $('j-pass').value = ''; $('j-pass').focus();
  }
  $('pass-form').addEventListener('submit', (e) => { e.preventDefault(); if (joining) joinRoom(joining, $('j-pass').value); });
  $('j-cancel').onclick = () => { $('pass-form').hidden = true; joining = null; message(''); };

  $('show-create').onclick = () => {
    if (needName()) return;
    $('create-form').hidden = false; $('pass-form').hidden = true;
    if (!$('c-name').value) $('c-name').value = `${myName()}'s room`;
    $('c-name').focus();
  };
  $('c-cancel').onclick = () => { $('create-form').hidden = true; };
  $('create-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (needName()) return;
    message('');
    const pw = $('c-pass').value;
    try {
      const w = await net.create({ name: $('c-name').value.trim(), password: pw, max: Number($('c-max').value), listed: $('c-listed').checked }, myName());
      savePass(w.room, pw);
      track('room_create', { max: Number($('c-max').value), locked: !!pw, listed: $('c-listed').checked });
      history.replaceState(null, '', '#room=' + w.room);
      $('create-form').hidden = true;
    } catch (err) { message(err.message); }
    redraw();
  });
  $('leave-room').onclick = () => { net.leave(); history.replaceState(null, '', location.pathname + location.search); redraw(); };
  $('copy-link').onclick = () => navigator.clipboard?.writeText(roomLink(net.room)).then(() => {
    $('copy-link').textContent = 'Copied'; setTimeout(() => { $('copy-link').textContent = 'Copy invite link'; }, 1200);
  });

  net.addEventListener('rooms', redraw);
  net.addEventListener('status', drawRoom);
  net.addEventListener('log', (e) => log('online:', e.detail));
  // ?icetest: try each STUN and TURN server on its own and log what each gives (for players
  // whose links never come up)
  if (new URLSearchParams(location.search).has('icetest')) { net.fetchIce(); net.iceWait().then(() => net.probeIce()); }
  net.addEventListener('disconnected', () => { server('offline', 'bad'); redraw(); if (!gameStarted) setTimeout(connect, 3000); });

  // invite links (#room=code) join straight away (asking for the password if needed)
  async function connect() {
    server('connecting…');
    try { await net.connect(); } catch (e) { server('offline', 'bad'); setTimeout(connect, 3000); return; }
    server('online', 'ok');
    const code = roomFromHash();
    if (code && !net.id) {
      if (myName()) joinRoom(code, savedPass(code), code);
      else { message('Enter your name, then join the room from the invite link.'); name.focus();
        name.addEventListener('change', () => { if (!net.id && roomFromHash() === code) joinRoom(code, savedPass(code), code); }, { once: true }); }
    }
    redraw();
  }
  window.addEventListener('hashchange', () => { const c = roomFromHash(); if (c && c !== net.room && !net.id) joinRoom(c, savedPass(c), c); });
  redraw();
  connect();
}

// ---------------------------------------------------------------- lap records
// The runtime reports each lap the player finishes (Module.onLap, runtime/game.c): the track
// number, flags (FLAG in laps.mjs: backward, mirrored, night, weather), the car's code, the lap,
// the race's laps and the time in the game's 1/64 s ticks. They go to /__lap (laps.mjs); the
// start page shows the boards from /__laps.
// the game's track numbers: its track folders in the order of its table at 0x5ba21c, named as
// in data/text/text.eng
const TRACKS = ['Celtic Ruins', 'Landstrasse', 'Dolphin Cove', 'Kindiak Park', 'Route Adonf', 'Durham Road', 'Snowy Ridge', 'Raceway', 'Raceway 2', 'Raceway 3',
  'Hometown', 'Redrock Ridge', 'Atlantica', 'Rocky Pass', 'Country Woods', 'Lost Canyons', 'Aquatica', 'Summit', 'Empire City'];
// car folders (data/cars) and their names (fedata.eng in each car.viv)
const CARS = {
  b911: 'Bonus Porsche 911 Turbo', bcam: 'Bonus Chevrolet Camaro', bmw5: 'BMW M5', bz3r: 'BMW Z3', ccam: 'Chevrolet Camaro', ccor: 'Chevrolet Corvette',
  elni: 'La Niña', ff50: 'Ferrari F50', fm50: 'Ferrari 550 Maranello', jxkr: 'Jaguar XKR', knoc: 'Knockout', ldia: 'Lamborghini Diablo SV',
  mcf1: 'McLaren F1 GTR', mclk: 'Mercedes CLK-GTR', mslk: 'Mercedes SLK 230', p911: 'Porsche 911 Turbo', pbmw: 'Pursuit BMW M5', pcam: 'Pursuit Camaro',
  pcor: 'Pursuit Corvette', pdia: 'Pursuit Diablo SV', peln: 'Pursuit La Niña', pfir: 'Pontiac Firebird', pp91: 'Pursuit Porsche 911 Turbo',
};
const LAP_TAGS = [[2, 'MIR', 'mirrored'], [4, 'NGT', 'night'], [8, 'WTH', 'weather']];
const DEFAULT_TRACK = '0';
const trackName = (t) => TRACKS[t] || `Track ${t + 1}`;
const carName = (c) => CARS[c] || String(c).toUpperCase();
const lapTime = (t) => `${Math.floor(t / 3840)}:${String(Math.floor(t / 64) % 60).padStart(2, '0')}.${String(Math.floor((t % 64) * 100 / 64)).padStart(2, '0')}`;
let gameHere = false;          // the game files are in this browser (refresh() in init)
const races = raceTracker();      // each lap's race, for its replay (replay-watch.js)
function reportLap(track, flags, code, lap, laps, ticks) {
  const car = String.fromCharCode(code & 255, (code >>> 8) & 255, (code >>> 16) & 255, code >>> 24).replace(/\0[^]*$/, '').toLowerCase();
  log(`lap ${lap}/${laps}: ${lapTime(ticks)} on ${trackName(track)}${flags & 1 ? ' backward' : ''} in the ${carName(car)}`);
  const n = cleanName($('pname')?.value).trim();
  if (!n) return;
  const race = races.forLap(track, flags, lap, laps);
  // with the player key: the lap is the player's, under its name on the server (players.mjs)
  fetch('__lap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
    body: JSON.stringify({ n, k: me.k || undefined, s: logSession, race: race.id, track, f: flags & 15, car, lap, laps, ticks, b: buildInfo?.built || '' }) })
    .then(async (r) => {
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        log(`lap records: not sent (${d?.error === 'taken' ? `${n} is another player's name` : d?.error || r.status})`);
        if (d?.error === 'taken') fixName('taken', !!me.k);     // (the lap made our player, without a name)
        return;
      }
      if (d?.p) { playerIs(d); race.sent++; try { localStorage.setItem('nfs4.lapAt', String(Date.now())); } catch {} }
      if (d?.best) log('lap records: a new best lap for', d?.n || n);
    }).catch(() => {});
}
function setupLaps() {
  const sel = $('laps-track');
  let data = null, dir = 'f', want = DEFAULT_TRACK;
  try { want = localStorage.getItem('nfs4.lapsTrack') || want; dir = localStorage.getItem('nfs4.lapsDir') === 'b' ? 'b' : 'f'; } catch {}
  for (const b of $('laps-dir').children) b.classList.toggle('on', b.dataset.d === dir);
  const board = (t, d) => data?.boards?.[`${t}:${d}`] || [];
  function options() {
    const ids = new Set(TRACKS.map((_, i) => i));
    for (const k of Object.keys(data?.boards || {})) ids.add(Number(k.split(':')[0]));
    sel.replaceChildren(...[...ids].sort((a, b) => a - b).map((i) => {
      const n = board(i, 'f').length + board(i, 'b').length;
      return el('option', { value: String(i), textContent: trackName(i) + (n ? `  (${n})` : '') });
    }));
    sel.value = ids.has(Number(want)) ? want : DEFAULT_TRACK;
  }
  function draw() {
    // our row: by player id (players.mjs), or by name for a server without players
    const myName = cleanName($('pname')?.value).trim(), rows = board(sel.value, dir);
    const mine = (r) => (me.p ? r.p === me.p : r.n === myName);
    const age = (t) => { const d = Math.floor((Date.now() - t) / 864e5); return d < 1 ? 'today' : d === 1 ? 'yesterday' : d < 60 ? `${d} days ago` : new Date(t).toLocaleDateString(); };
    $('laps-list').replaceChildren(...(rows.length ? rows.map((r, i) => el('li', { className: mine(r) ? 'me' : '' },
      el('span', { className: 'r', textContent: i + 1 }), el('span', { className: 'n', textContent: r.n }),
      el('span', { className: 'tm', textContent: lapTime(r.ticks) }),
      el('span', { className: 'c', textContent: carName(r.car), title: age(r.t) }, ...LAP_TAGS.filter(([b]) => r.f & b).map(([, t, title]) => el('span', { className: 'ltag', textContent: t, title })),
        ...(r.rp ? [el('a', { className: 'rpl', href: `__replay/${r.rp}.rp4`, textContent: '▶ replay', title: `The game's replay of ${r.n}'s race: this was lap ${r.lap}${r.laps ? ` of ${r.laps}` : ''}`, onclick: (e) => takeReplay(e, r) })] : []))))
      : [el('li', { className: 'muted', textContent: `No laps on ${trackName(Number(sel.value))} ${dir === 'b' ? 'backward' : 'forward'} yet. Finish one and it shows here.` })]));
    const names = new Set(); for (const b of Object.values(data?.boards || {})) for (const r of b) names.add(r.p || 'n:' + r.n.toLowerCase());
    $('laps-count').textContent = names.size ? `${names.size} racer${names.size === 1 ? '' : 's'}` : 'no laps yet';
  }
  // a replay into the game (savedata/Saves, where its Load > Replays list looks), or a download
  // when the game isn't in this browser yet
  async function takeReplay(e, r) {
    if (!gameHere) return;                                          // no game in this browser: the link downloads it
    e.preventDefault();
    const note = $('laps-note');
    const name = `${r.n.replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 10).trim() || 'Racer'} ${(TRACKS[Number(sel.value)] || 'Track').replace(/\W/g, '').slice(0, 3).toUpperCase()}${dir === 'b' ? ' R' : ''}`;
    try {
      const res = await fetch(`__replay/${r.rp}.rp4`);
      if (!res.ok) throw new Error(res.status);
      const game = await gameDir(), savedata = (await ciDir(game, 'savedata')) || await game.getDirectoryHandle('savedata', { create: true });
      const saves = (await ciDir(savedata, 'saves')) || await savedata.getDirectoryHandle('Saves', { create: true });
      await writeFile(saves, name + '.rp4', await res.arrayBuffer());
      note.replaceChildren(`${r.n}'s race is in your game as "${name}": Start Game, then Load › Replays. Their best lap was lap ${r.lap}${r.laps ? ` of ${r.laps}` : ''}. `,
        el('a', { href: `__replay/${r.rp}.rp4`, download: name + '.rp4', textContent: 'Download the file' }), ' for the PC game (its SaveData\\Saves folder).');
      log(`replay: race ${r.rp} saved to the game as savedata/Saves/${name}.rp4`);
    } catch (err) { note.textContent = `The replay couldn't be loaded (${err.message}). Try again in a moment.`; }
    note.hidden = false;
  }
  sel.onchange = () => { want = sel.value; try { localStorage.setItem('nfs4.lapsTrack', want); } catch {} draw(); };
  $('laps-dir').onclick = (e) => {
    const d = e.target.dataset?.d; if (!d) return;
    dir = d; try { localStorage.setItem('nfs4.lapsDir', dir); } catch {}
    for (const b of $('laps-dir').children) b.classList.toggle('on', b === e.target);
    draw();
  };
  $('pname')?.addEventListener('input', () => data && draw());
  document.addEventListener('nfs4-player', () => poll());       // a new name or another player: fresh boards
  const poll = () => fetch('__laps', { cache: 'no-store' }).then((r) => r.ok && r.json()).then((d) => { if (d) { data = d; options(); draw(); } }).catch(() => {});
  options(); draw(); poll();
  setInterval(() => { if (!gameStarted) poll(); }, 60000);
}

// ---------------------------------------------------------------- activity
// Start page: who is around (/__live on serve.mjs), the most active racers, the daily race,
// push notifications, and a note when the server has a newer build than this page.
// A newer build: a page left open on the start page reloads by itself the next time it's out of
// sight (or at once if it is), so old pages don't keep old behaviour around. Never in a game, in
// a room, while downloading, or with a dialog open or something being typed; in a game the page
// reloads after it anyway (backToPage).
let newerBuild = null, updateArmed = false;
function reloadForUpdate() {
  const safe = () => !gameStarted && !net.id && !['downloading', 'asked'].includes(dl.state)
    && !document.querySelector('dialog[open]') && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '');
  const go = () => {
    if (!document.hidden) return;
    if (!safe()) return;
    try {                                                    // once per build, whatever happens
      if (sessionStorage.getItem('nfs4.updateReload') === newerBuild) return;
      sessionStorage.setItem('nfs4.updateReload', newerBuild);
    } catch { return; }
    log('reloading for the newer build (the page was out of sight)'); flushLog(true);
    location.reload();
  };
  if (!updateArmed) { updateArmed = true; document.addEventListener('visibilitychange', go); }
  go();
}
function setupActivity() {
  let topWin = '7d', last = null;
  const fmtIn = (ms) => { const m = Math.round(ms / 60e3); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
  function draw(d) {
    last = d;
    $('live-line').textContent = d.racing + d.lobby === 0 ? 'Nobody online right now. Open a room and share the link!'
      : `${d.racing} racing · ${d.lobby} in the lobby · ${d.rooms} open room${d.rooms === 1 ? '' : 's'}`;
    $('live-line').classList.toggle('on', d.racing + d.lobby > 0);
    $('live-names').replaceChildren(...d.names.map((p) => el('span', { className: 'ntag' + (p.racing ? ' racing' : ''), textContent: p.n, title: p.racing ? 'racing' : 'in the lobby' })));
    const rows = d.top?.[topWin] || [];
    $('top').hidden = !['24h', '7d', 'all'].some((k) => d.top?.[k]?.length);
    $('top-list').replaceChildren(...(rows.length ? rows.map((r, i) => el('li', {}, el('span', { className: 'r', textContent: i + 1 }), el('span', { className: 'n', textContent: r.n }), el('span', { className: 'f', textContent: r.min >= 60 ? `${Math.floor(r.min / 60)} h ${r.min % 60} min` : `${r.min} min` })))
      : [el('li', { className: 'muted', textContent: 'No races in this time yet.' })]));
    if (d.daily) {
      const until = d.daily.next - Date.now();
      $('daily').hidden = false;
      $('daily').replaceChildren(el('b', { textContent: 'Daily race' }), ` every day at ${new Date(d.daily.next).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} · `,
        el('span', { className: until <= 0 ? 'live' : '', textContent: until <= 0 ? 'on now, join a room!' : `starts in ${fmtIn(until)}` }));
    } else $('daily').hidden = true;
    if (d.build && buildInfo?.built && d.build !== buildInfo.built) {
      if (newerBuild !== d.build) { newerBuild = d.build; log(`a newer build is on the server (${d.build}, this page has ${buildInfo.built})`); reloadForUpdate(); }
      $('update').hidden = gameStarted;
    }
  }
  $('top-tabs').onclick = (e) => {
    const w = e.target.dataset?.w; if (!w) return;
    topWin = w; for (const b of $('top-tabs').children) b.classList.toggle('on', b === e.target);
    if (last) draw(last);
  };
  $('update-reload').onclick = () => location.reload();
  const poll = () => fetch('__live', { cache: 'no-store' }).then((r) => r.ok && r.json()).then((d) => d && draw(d)).catch(() => {});
  poll(); setInterval(() => { if (!gameStarted || Math.random() < 0.25) poll(); }, 15000);
  setupNotify();
}

// "Notify me": a push when someone opens a room, and for the daily race (web/push.mjs, sw.js)
function setupNotify() {
  const b = $('notify');
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) { b.hidden = true; return; }
  let sub = null;
  const draw = () => {
    b.hidden = false;
    b.disabled = Notification.permission === 'denied';
    b.textContent = Notification.permission === 'denied' ? 'Notifications are blocked in this browser' : sub ? '🔔 Notifications on (click to turn off)' : '🔔 Notify me when people race';
    b.classList.toggle('on', !!sub);
  };
  const reg = navigator.serviceWorker.register('sw.js').catch(() => null);
  reg.then((r) => r?.pushManager.getSubscription()).then((s) => { sub = s || null; draw(); });
  b.onclick = async () => {
    const r = await reg; if (!r) return;
    try {
      if (sub) {
        await fetch('__push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) });
        await sub.unsubscribe(); sub = null; track('push', { on: false });
      } else {
        const { key } = await (await fetch('__push/key')).json();
        const raw = Uint8Array.from(atob(key.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
        sub = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
        const res = await fetch('__push/subscribe', { method: 'POST', body: JSON.stringify(sub.toJSON()) });
        if (!res.ok) throw new Error('the server did not take it');
        track('push', { on: true });
      }
    } catch (e) { log('notifications:', e.message); }
    draw();
  };
}

const TIPS = [
  'Cars take damage in High Stakes. Keep it clean, or the repairs eat your winnings.',
  'In Hot Pursuit you can drive the police car. Call in roadblocks and spike strips.',
  'High Stakes race: the loser hands over the pink slip. Online, too.',
  'Manual transmission is faster once you get the hang of it.',
  'Online: whoever has the lowest ping should create the game. The host never lags.',
  'Two racers? Pick Peer-to-Peer in the host dialog so both get the same responsiveness.',
  'Click the picture to capture the mouse. Esc gives it back.',
  'Career mode: win tournaments for cash, then buy upgrades in the garage.',
];
function setupLogToggle() {
  const t = $('log-toggle');
  const draw = () => { $('log').hidden = !logWanted(); t.textContent = logWanted() ? 'Hide technical log' : 'Show technical log'; };
  t.onclick = (e) => { e.preventDefault(); try { localStorage.setItem('nfs4.log', logWanted() ? '0' : '1'); } catch {} draw(); };
  draw();
}
// ------------------------------------------------------------------- what's new
// The changelog (web/changelog.json: the changes, day by day, written for players; nfs3-webgl's
// tools/discord/changelog.mjs posts the same days to Discord) in a dialog, opened from the
// menu's What's New… or with #changelog in the address. The button says NEW until the newest
// day has been looked at; days the visitor hasn't seen yet are marked too.
function setupChangelog(prefix) {
  const dlg = $('changelog'), btn = $('changelog-open'), list = $('changelog-list');
  if (!dlg || !btn || !list) return;
  const KIND = { new: 'New', improved: 'Better', fixed: 'Fixed' };
  let data = null, seen = '';
  try { seen = localStorage.getItem(prefix + 'changelogSeen') || ''; } catch {}
  const load = () => data ? Promise.resolve(data)
    : fetch('changelog.json?t=' + Date.now(), { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }).then((j) => (data = j));
  const dateText = (d) => { try { return new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }); } catch { return d; } };
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  function draw(before) {
    list.replaceChildren(...data.days.map((day) => {
      const sec = el('section', before && day.date > before ? 'unseen' : '');
      const h = el('h3', null, dateText(day.date));
      if (before && day.date > before) h.append(el('i', null, 'new'));
      const ul = el('ul');
      for (const [kind, text] of day.items) { const li = el('li'); li.append(el('span', 'ck ' + kind, KIND[kind] || kind), el('span', null, text)); ul.append(li); }
      sec.append(h, ul);
      return sec;
    }));
    list.scrollTop = 0;
  }
  async function open() {
    const before = seen;
    if (!dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); } }
    list.textContent = 'Loading…';
    try { await load(); draw(before); } catch { list.textContent = 'The list of changes couldn\'t be loaded. Try again in a moment.'; return; }
    const newest = data.days[0]?.date || '';
    if (newest > seen) { seen = newest; try { localStorage.setItem(prefix + 'changelogSeen', seen); } catch {} }
    btn.classList.remove('fresh');
  }
  btn.addEventListener('click', (e) => { e.preventDefault(); open(); });
  $('changelog-close')?.addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });     // a click on the backdrop
  dlg.addEventListener('close', () => { if (location.hash === '#changelog') history.replaceState(null, '', location.pathname + location.search); });
  const fromHash = () => { if (location.hash === '#changelog') open(); };
  window.addEventListener('hashchange', fromHash);
  fromHash();
  load().then((d) => { if ((d.days[0]?.date || '') > seen) btn.classList.add('fresh'); }).catch(() => {});
}

// One tab at a time: a second tab can't write game files the first one has open (its download
// fails), and two games would share one set of files and saves. The lock is held until the tab
// closes or reloads.
function oneTab() {
  if (!navigator.locks?.request) return Promise.resolve(true);
  return new Promise((ok) => {
    navigator.locks.request('nfs4-game', { ifAvailable: true }, (lock) => { ok(!!lock); return lock ? new Promise(() => {}) : undefined; })
      .catch(() => ok(true));
  });
}
// The tab with the game gives it up when another one asks ("Play here instead"), unless it is in
// a game: then it says so and keeps it. It gives it up by reloading (that lets go of the lock and
// of any game file it has open); the other tab is already waiting for the lock and gets it first.
const tabs = typeof BroadcastChannel === 'function' ? new BroadcastChannel('nfs4-tabs') : null;
function holdTab() {
  if (!tabs) return;
  tabs.onmessage = (e) => {
    if (e.data?.take == null) return;
    if (gameStarted) { tabs.postMessage({ busy: e.data.take }); log('another tab asked for the game: in a game here, kept it'); return; }
    log('another tab asked for the game: handing it over'); flushLog(true);
    location.reload();
  };
}
// this tab hasn't got it: wait until the other one closes or hands it over
function waitTab() {
  const me = Math.random().toString(36).slice(2);
  const got = new Promise((ok) => navigator.locks.request('nfs4-game', () => { ok(); return new Promise(() => {}); }).catch(() => ok()));
  const b = $('tab-here');
  if (tabs) {
    b.hidden = false;
    b.onclick = () => { b.disabled = true; tabs.postMessage({ take: me }); log('asked the other tab for the game'); };
    tabs.onmessage = (e) => {
      if (e.data?.busy !== me) return;
      b.disabled = false;
      status('The other tab is in a game. Finish it there and choose Exit Game: this page carries on by itself then.', true);
    };
  }
  return got.then(() => { b.hidden = true; tabs && (tabs.onmessage = null); log('the game is in this tab now'); });
}

// Your Passphrase (#player): this browser's 8 words, to copy, download or keep in the browser's
// passwords, and the words of another device to race as that player here (players.mjs).
function setupPlayer() {
  const dlg = $('player');
  if (!dlg) return;
  const msg = (t, ok = false) => { $('pl-msg').textContent = t || ''; $('pl-msg').hidden = !t; $('pl-msg').className = 'msg' + (ok ? ' ok' : ''); };
  const note = (t) => { $('pl-note').textContent = t || ''; $('pl-note').hidden = !t; };
  const name = () => me.n || cleanName($('pname')?.value).trim() || 'Player';
  function draw() {
    $('pl-words').textContent = me.words || '(this browser can\'t keep a passphrase: it needs https and site storage)';
    $('pl-name').textContent = name();
    $('pl-bring-l').hidden = !me.p;
    $('pl-bring-t').textContent = `Bring this browser's lap records along (as ${name()})`;
    $('pl-save').hidden = !window.PasswordCredential;
  }
  async function open() {
    msg(''); note(''); $('pl-in').value = ''; $('pl-read').textContent = '';
    if (!dlg.open) { try { dlg.showModal(); } catch { dlg.setAttribute('open', ''); } }
    await me.ready; draw();
    // the words only work on another device once the player is on the server
    if (!me.p && me.k) {
      const r = await playerApi('__name', { k: me.k, n: cleanName($('pname')?.value).trim(), s: logSession });
      if (r?.p) { playerIs(r); draw(); }
      else if (r?.error === 'taken') msg(`${cleanName($('pname')?.value).trim()} is another player's name: pick your own under Your name first, or enter the passphrase of the player it is.`);
    }
  }
  const text = () => `nfs4.xyz passphrase of ${name()}\n\n${me.words}\n\nOn another phone or computer: nfs4.xyz > Online Play > Your name > Use on another device, then enter these words to race there as ${name()}, with your lap records.\nKeep them to yourself: anyone who has them can race as you.\n`;
  $('pl-copy').onclick = () => navigator.clipboard?.writeText(me.words).then(() => note('Copied.'), () => note('Copying didn\'t work here: select the words and copy them.'));
  $('pl-download').onclick = () => {
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text()], { type: 'text/plain' })), download: 'nfs4-passphrase.txt' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  // Chrome, Edge: into the browser's own passwords, which sync to the player's other devices
  $('pl-save').onclick = async () => {
    try { await navigator.credentials.store(new window.PasswordCredential({ id: name(), name: name(), password: me.words })); note('Saved in the browser\'s passwords (if it asked, and you said yes).'); }
    catch (e) { note(`The browser didn't save it (${e.name}). Copy the words instead.`); }
  };
  $('pl-in').addEventListener('input', () => {
    const r = readWords($('pl-in').value);
    $('pl-read').className = 'muted' + (r.bad ? ' bad' : '');
    $('pl-read').textContent = r.bad ? `"${r.bad}" is not one of the passphrase words.` : r.words.length ? `${r.words.length} of 8: ${r.words.join(' ')}` : '';
  });
  $('pl-use').addEventListener('submit', async (e) => {
    e.preventDefault();
    const r = readWords($('pl-in').value);
    if (r.bad || r.words.length !== 8) { msg(r.bad ? `"${r.bad}" is not one of the passphrase words.` : `That's ${r.words.length} words: a passphrase has 8.`); return; }
    const words = r.words.join(' ');
    if (words === me.words) { msg('That is this browser\'s own passphrase.'); return; }
    const k = await tokenOf(words);
    const who = await playerApi('__me', { k, s: logSession });
    if (!who) { msg('The server didn\'t answer. Try again in a moment.'); return; }
    if (!who.p) { msg('No player has this passphrase. Check the words.'); return; }
    const bring = me.p && me.p !== who.p && $('pl-bring').checked, was = name();
    if (bring) {
      const m = await playerApi('__merge', { k, from: me.k, s: logSession });
      if (!m?.p) { msg('Bringing the lap records along didn\'t work. Try again in a moment.'); return; }
    }
    await setKey(words);
    playerIs(who, `passphrase from another device${bring ? `, with the lap records of ${was}` : ''}`);
    draw(); $('pl-in').value = ''; $('pl-read').textContent = '';
    msg(`This browser now races as ${who.n}${bring ? `, with ${was}'s lap records` : ''}.`, true);
  });
  $('pl-forget').addEventListener('click', async (e) => {
    e.preventDefault();
    if (!me.k || !confirm(`Delete ${name()}? Its name and lap records go from the server, here and on every device with this passphrase. This can't be undone.`)) return;
    const r = await playerApi('__forget', { k: me.k });
    if (!r?.ok) { msg('The server didn\'t answer. Try again in a moment.'); return; }
    log(`player ${me.p || '-'} deleted`);
    await setKey(newWords());
    document.dispatchEvent(new Event('nfs4-player'));
    nameHint('free'); draw(); msg('Deleted. This browser has a new passphrase.', true);
  });
  $('player-close').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => { if (location.hash === '#player') history.replaceState(null, '', location.pathname + location.search); });
  document.addEventListener('click', (e) => { const a = e.target.closest?.('a[href="#player"]'); if (a) { e.preventDefault(); open(); } });
  const fromHash = () => { if (location.hash === '#player') open(); };
  window.addEventListener('hashchange', fromHash);
  fromHash();
}

async function init() {
  setupLogToggle();
  $('tip').textContent = TIPS[Math.floor(Math.random() * TIPS.length)];
  setupOnline();
  setupActivity();
  setupLaps();
  setupChangelog('nfs4.');
  setupPlayer();
  setupSettings();
  watchPads();
  showHomeScreenCard();
  if (isWebApp()) log('started from the home screen (web app)');
  log('page loaded; crossOriginIsolated =', crossOriginIsolated, '; SharedArrayBuffer =', typeof SharedArrayBuffer);
  if (!crossOriginIsolated) {
    // an app's own browser (Instagram, Facebook...) can't run it: say how to get to a real one
    const app = inAppBrowser();
    if (app) { showInApp(app); dl.notice = 'inapp'; log('in-app browser:', app); track('error', { kind: 'inapp', msg: app }); return; }
    if (location.protocol === 'http:' && !/^(localhost|127\.)/.test(location.hostname)) {
      status(`The game needs a secure (https) page: open https://${location.host}${location.pathname}`, true);
      dl.notice = 'http'; track('error', { kind: 'browser', msg: 'http' }); return;
    }
    // the server sends COOP/COEP (serve.mjs); a browser that still isn't isolated is too old or locked down
    status('This browser can\'t run the game: it is too old or a setting or extension blocks what the game needs (SharedArrayBuffer). Try an up-to-date Chrome, Edge, Firefox or Safari.', true);
    dl.notice = 'not_isolated'; track('error', { kind: 'browser', msg: 'not cross-origin isolated' });
    return;
  }
  // no WebGL2 (hardware acceleration off, GPU blocklisted): the game would run behind a black screen
  let gl2 = null;
  try { gl2 = document.createElement('canvas').getContext('webgl2'); gl2?.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
  if (!gl2) {
    status('This browser can\'t draw the game: WebGL2 is off or blocked. Turn on hardware (graphics) acceleration in the browser settings, restart the browser, then reload this page.', true);
    log('no WebGL2'); track('error', { kind: 'browser', msg: 'no WebGL2' });
    return;
  }
  if (!navigator.storage?.getDirectory) { status('This browser has no Origin Private File System support.', true); return; }
  // Firefox private windows (and some privacy settings) refuse the storage the game files go in
  try { await navigator.storage.getDirectory(); } catch (e) {
    status(/Firefox/.test(navigator.userAgent)
      ? 'Firefox private windows can\'t keep the game files (about 500 MB). Open this page in a normal Firefox window.'
      : 'This browser won\'t let the page keep the game files (about 500 MB): a private window or a privacy setting blocks it. Open this page in a normal window.', true);
    dl.notice = 'nostorage'; log('storage: not available:', e.name, e.message); track('error', { kind: 'nostorage', msg: `${e.name}: ${e.message}` });
    return;
  }
  if (!(await oneTab())) {
    status(`NFS4 is already open in another tab or window. Close that one${tabs ? ', or play here instead' : ''}: this page carries on by itself then.`, true);
    log('another tab has the game open');
    await waitTab();
    status('');
  }
  holdTab();
  try { buildInfo = await (await fetch('dist/build-info.json', { cache: 'no-cache' })).json(); } catch {
    status('No recompiled build found in web/dist. Run ./build-web.sh first.', true); return;
  }
  // rooms only take players of the same build (different builds desync in a race)
  net.build = `${buildInfo.built || ''}:${(buildInfo.exe_sha256 || '').slice(0, 8)}`;
  // network worker (net-worker.js): relayed packets bypass the main thread. Off by default until
  // it has been tried in real races: ?networker=1 turns it on (remembered), ?networker=0 off.
  try {
    const q = new URLSearchParams(location.search).get('networker');
    if (q != null) localStorage.setItem('nfs4.networker', q === '1' ? '1' : '0');
    net.useWorker = localStorage.getItem('nfs4.networker') === '1';
  } catch {}
  log('build', buildInfo.built || '?');
  const refresh = async () => {
    const ok = await hasGame();
    gameHere = ok;
    $('pick-label').hidden = ok; $('start').hidden = !ok; $('forget').hidden = !ok;
    status(ok ? 'Game files are stored in this browser. Ready.' : 'Choose your NFS4 folder: NFS: High Stakes with the Modern Patch (beta) installed, the one with nfs4.exe, data and savedata.');
  };
  $('pick').addEventListener('change', async (e) => {
    try { await importFolder(e.target.files); } catch (err) { status(err.message, true); $('progress').hidden = true; return; }
    track('import', { files: e.target.files.length });
    await refresh();
  });
  $('forget').addEventListener('click', async () => {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(GAME_DIR, { recursive: true }).catch(() => {});
    await refresh();
  });
  // a server started with --game offers its game folder: import it automatically
  // ?devimport also forces the attempt and reports errors
  const forced = new URLSearchParams(location.search).has('devimport');
  // the game stopped last time because it couldn't open a file (noteCrash): check the files again
  const crash = takeCrash();
  if (crash) {
    log(`the game stopped last time: ${crash.msg}; checking the game files again`);
    await gameDir().then((d) => d.removeEntry('.pack-checked')).catch(() => {});
  }
  const repaired = (await checkPack()) || 0;
  if (await hasGame()) mark('files');
  const pack = await hasGame() ? null : await packSource();
  if (pack) {
    const d0 = performance.now();
    try { await importPack(pack); track('import', { from: 'pack', secs: (performance.now() - d0) / 1000 }); } catch (err) {
      status(err.message, true); $('progress').hidden = true; $('dl-go').hidden = true; log('game pack:', err.message);
      if (dl.state === 'downloading') dl.state = 'failed';
      $('pick-label').hidden = false;                       // their own folder still works
      track('error', { kind: err.blocked ? dl.notice : 'download', msg: err.message, ...(err.info || {}) });
      return;
    }
    phase.download = Math.round((performance.now() - d0) / 100) / 10; mark('files');
  } else if (!(await hasGame()) && (forced || await serverHasGame())) {
    status('Downloading the game files into this browser…');
    const d0 = performance.now();
    try { await importFolder(await serverFiles()); track('import', { from: 'server', secs: (performance.now() - d0) / 1000 }); } catch (err) { status(err.message, true); return; }
    phase.download = Math.round((performance.now() - d0) / 100) / 10; mark('files');
  }
  if (new URLSearchParams(location.search).has('autostart') && (await hasGame())) { start().catch((e) => { console.error('Failed to start:', e.stack || e); status('Failed to start: ' + e.message, true); $('setup-wrap').hidden = false; }); }
  $('start').addEventListener('click', () => {
    if (!earlyAudio) earlyAudio = makeAudioContext();
    if (settings.fullscreen && fsSupported() && !fsElement()) toggleFullscreen();   // only allowed inside the click
    start().catch((e) => { console.error(e); status('Failed to start: ' + e.message, true); $('start').disabled = false; }); });
  await refresh();
  if (crash && gameHere) {
    let free = Infinity;
    try { const e = await navigator.storage.estimate(); if (e.quota) free = (e.quota - (e.usage || 0)) / MB; } catch {}
    const file = crash.file || 'a file';
    status(free < 100 ? `The game stopped: it couldn't save ${file}, because this browser's storage is full. Free some disk space, then start again.`
      : repaired ? `The game stopped because some game files were missing or damaged (${file}). They have been downloaded again: start again.`
      : `The game stopped: it couldn't open ${file}. Start again. If it happens again, choose Remove Game Files and let the page download them once more.`, true);
    log(`after the stop: ${repaired} damaged file(s) downloaded again, ${Math.round(free)} MB free`);
    track('error', { kind: 'crash_after', msg: file, repaired, free_mb: Number.isFinite(free) ? Math.round(free) : -1 });
  }
  // the last race's replay, if it never went with its laps (replay-watch.js)
  const lapAt = () => { try { return Number(localStorage.getItem('nfs4.lapAt')) || 0; } catch { return 0; } };
  if (gameHere) me.ready.then(async () => sendLateReplay({ dir: await gameDir(), key: () => me.k, lapAt, log })).catch(() => {});
}
init();
