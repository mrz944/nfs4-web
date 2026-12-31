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
// so it comes as ?room=…: back into the hash before anything reads it. It also carries ?from=app,
// so the view event can count who made it out of the app (see showInApp); that goes too.
const fromApp = new URLSearchParams(location.search).get('from') === 'app';
{
  const q = new URLSearchParams(location.search), r = q.get('room'), moveRoom = !!r && !location.hash;
  if (moveRoom || fromApp) {
    q.delete('from'); if (moveRoom) q.delete('room');
    const s = q.toString();
    history.replaceState(null, '', location.pathname + (s ? '?' + s : '') + (moveRoom ? '#room=' + encodeURIComponent(r) : location.hash));
  }
}
// the game download, for the end-of-visit event: how far it got, and what the page told the visitor
const dl = { state: 'none', got: 0, total: 0, notice: '' };
track('view', { w: innerWidth, h: innerHeight, lang: navigator.language, room_link: !!location.hash.match(/room=/), ...(fromApp ? { from_app: true } : {}) });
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
import { setupRoom } from './room.js';

const GAME_DIR = 'nfs4';
const net = new Net();
// network worker (net-worker.js): the game's packets, direct and relayed, bypass the main thread.
// Off by default until it has been tried in real races: ?networker=1 turns it on (remembered),
// ?networker=0 off. Read before anything joins a room: a link made before it stays on the page.
try {
  const q = new URLSearchParams(location.search).get('networker');
  if (q != null) localStorage.setItem('nfs4.networker', q === '1' ? '1' : '0');
  net.useWorker = localStorage.getItem('nfs4.networker') === '1';
} catch {}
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
// the tab's title while the page is in a background tab: how far the download got, then that the
// game is ready (people switch tabs during the download and forget it). Back on the page: as before.
const pageTitle = document.title;
const tabTitle = (what) => { const t = document.hidden ? `${what} · ${pageTitle}` : pageTitle; if (document.title !== t) document.title = t; };
document.addEventListener('visibilitychange', () => { if (!document.hidden) document.title = pageTitle; });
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
    const secs = (performance.now() - t0) / 1000, left = secs > 5 && rate() > 0 ? (idx.gz - got) / rate() : 0;
    status(`Downloading the game files… ${(got / MB).toFixed(0)} / ${(idx.gz / MB).toFixed(0)} MB` + (secs > 2 && rate() > 0 ? ` · ${(rate() / MB).toFixed(1)} MB/s` : '')
      + (left ? ` · ${left < 60 ? 'less than a minute' : `about ${Math.round(left / 60)} min`} left` : '')
      + (onPhone() ? ' · Keep this page open: it carries on where it stopped.' : ''));
    tabTitle(`${Math.floor(got / idx.gz * 100)}%`);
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
        // the disk full: Chrome's estimate() still says 10 GB free then, so the check before the
        // download can't see it. What's left to unpack, with a margin.
        const needMb = Math.ceil(sizeOf(idx.chunks.filter((x) => !doneChunks.has(x.name))) / MB) + 50;
        // storage refusing the files (Safari words it "unknown transient reason (e.g. out of memory)")
        const out = /QuotaExceeded/.test(err.name)
          ? new Error(`Download stopped: the disk is full. Free about ${needMb} MB of disk space (on Windows usually on drive C:), then reload: the download carries on where it stopped.`)
          : new Error(`Download failed: ${err.message}.${/UnknownError|NoModificationAllowed|InvalidState/.test(err.name) ? ' The browser would not store the files: free some disk space, leave private browsing, or close other tabs with this page.' : ''} Reload to continue where it stopped.`);
        out.info = { name: err.name, chunk: c.name, file, free_mb: Math.round(free), need_mb: needMb, hidden: document.hidden, pct: Math.floor(got / idx.gz * 100) };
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
  tabTitle('✓ Ready to start');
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
// volume, the touch controls (setupTouch: steering, size, side; on phones and tablets only), and
// everything unlocked (game.c; RT_LOCKED=1 when off).
const SETTINGS_DEFAULT = { fullscreen: false, fps: false, movies: false, unlock: true, pads: false, screen: 'auto', quality: 'auto', volume: 100,
  touchSteer: 'buttons', touchSize: 'auto', touchSwap: false, touchCop: false };
const settings = { ...SETTINGS_DEFAULT };
try { Object.assign(settings, JSON.parse(localStorage.getItem('nfs4.settings') || '{}')); } catch {}
const saveSettings = () => { try { localStorage.setItem('nfs4.settings', JSON.stringify(settings)); } catch {} settingsChanged(); };
let settingsChanged = () => {};         // the online room hears of them (setupOnline: the game options it shows)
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
    if (k === 'quality') { try { localStorage.removeItem(SCALE_KEY); } catch {} }   // a fresh limit: the page lowers it again if it must
    saveSettings(); draw();
  });
  $('set-reset').addEventListener('click', () => { Object.assign(settings, SETTINGS_DEFAULT); saveSettings(); draw(); });
  draw();
}
async function ensureIni() {
  const movies = settings.movies && !autoPlan;                         // not when a room starts the race: everyone in it would wait for the intro
  try {
    const d = await gameDir();
    const fh = await d.getFileHandle('nfs4.ini');
    const t = await (await fh.getFile()).text(), u = patchIni(t, movies);
    if (u !== t) { const w = await openWritable(fh); await w.write(u); await w.close(); log(`nfs4.ini: ThrashDriver=glide3x, NoMovies=${movies ? 0 : 1}, SingleProcAffinity=1`); }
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
// The canvas is the page's size in device pixels, but never bigger than it takes to show the game's
// picture pixel for pixel (canvasCap: the picture's size at the render scale limit, from the perf
// log). The browser scales it the rest of the way, smoothly. On a high-DPI laptop this saves a lot:
// a 1920x1080 picture on a 2.5x screen filled and composited a 3840x1980 canvas every frame.
let canvasCap = null;                   // { w, h }: the picture at the render scale limit, once known
function fitCanvas(canvas) {
  const dpr = devicePixelRatio || 1;
  let cw = Math.round(canvas.clientWidth * dpr), ch = Math.round(canvas.clientHeight * dpr);
  const over = canvasCap ? Math.min(cw / canvasCap.w, ch / canvasCap.h) : 1;   // how much bigger the picture would be drawn
  if (over > 1) { cw = Math.round(cw / over); ch = Math.round(ch / over); }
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
    to.searchParams.set('from', 'app');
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
    if (parked) { if (!down && held.delete(ev.code)) push(1, idx, 0); return; }   // the room is in front: its keys aren't the game's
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
  releaseKeys = () => { for (const c of held) push(1, keyIndex[c], 0); held.clear(); };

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
// handbrake, OK = Enter, ESC = Esc, C changes the camera and B (held) looks behind. The police
// light shows a row of the cop's calls in Hot Pursuit (players asked, 2026-12-19): H siren (the
// horn), S spike strip, K roadblock, W wingman, N next cop, J change cop car. Steering by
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
  // the police calls (the police light shows them): the game's own keys for them (Options › Controllers)
  siren: { keys: ['KeyH'] }, spikes: { keys: ['KeyS'] }, block: { keys: ['KeyK'] }, wing: { keys: ['KeyW'] },
  nextcop: { keys: ['KeyN'] }, copcar: { keys: ['KeyJ'] },
  mode: { tap: true }, center: { tap: true }, cop: { tap: true },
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
  box.toggleAttribute('data-cop', !!settings.touchCop);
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
    if (c === 'cop') {
      settings.touchCop = !settings.touchCop; saveSettings(); box.toggleAttribute('data-cop', settings.touchCop);
      toast(settings.touchCop ? 'Police calls on: siren, spikes, roadblock, wingman, next cop, cop car.' : 'Police calls hidden.', 2000);
    }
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
//   standard pads: X = left stick, Y = the triggers (pedalY; else the stick), Z = gas,
//     Rz = brake (to map them apart), Rx/Ry = right stick; buttons A B X Y LB RB Back Start LS RS
//     LT RT (the d-pad is the hat and the arrow keys, not buttons); Start pauses
//   wheels: X = the wheel; pedals (axes resting at an end) go 0..1 from rest, the first two also
//     as Y (pedalY) and alone as Z / Rz; the rest pass through.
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
// Y (gas up, brake down): the pedals while either is pressed, the brake over the gas (so braking
// works with the gas held), else the stick, whose up/down a steering thumb moves too and which
// mustn't take gas away then
const pedalY = (gas, brake, stick = 0) => (brake > 0.05 ? brake : gas > 0.05 ? -gas : stick);
function padState(p) {
  const ax = (i) => p.axes[i] || 0;
  const bv = (i) => (p.buttons[i] ? (typeof p.buttons[i].value === 'number' ? p.buttons[i].value : p.buttons[i].pressed ? 1 : 0) : 0);
  const axes = new Float32Array(8);
  let buttons = 0, pov = -1;
  const hat = (u, r, d, l) => { const x = r - l, y = d - u; if (!x && !y) return -1; return Math.round(((Math.atan2(x, -y) * 18000 / Math.PI) + 36000) % 36000); };
  if (p.mapping === 'standard') {
    const gas = bv(7), brake = bv(6);
    axes[0] = ax(0); axes[1] = pedalY(gas, brake, ax(1)); axes[2] = gas; axes[3] = ax(2); axes[4] = ax(3); axes[5] = brake;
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
  axes[1] = pedalY(pedal(pedals[0]), pedal(pedals[1]));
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
      : pads.length ? `Controller: ${pads.map(padName).join(', ')}. It drives right away (change it in the game's Options › Controllers).` : 'Controller or wheel? Start Game asks for a press on it.';
  };
  watchPads.show = show;
  window.addEventListener('gamepadconnected', (e) => { log(`controller connected: ${e.gamepad.id} (${e.gamepad.mapping || 'raw'} mapping, ${e.gamepad.axes.length} axes, ${e.gamepad.buttons.length} buttons)`); show();
    if (gameStarted && !padsAtStart) { $('hint').textContent = 'Controller connected: reload the page to drive with it (the game looks for controllers at start)'; $('hint').hidden = false; } });
  window.addEventListener('gamepaddisconnected', show);
  show();
}
let padsAtStart = 0;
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
  const gain = new GainNode(ctx, { gain: parked ? 0 : Math.max(0, Math.min(100, Number(settings.volume) || 0)) / 100 });
  node.connect(gain).connect(ctx.destination);
  gameGain = gain;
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

// The game looks for controllers once, a moment after Start, and the browser only shows one after
// a button press. With Gamepads and wheels on and no controller seen yet, Start waits over the
// whole page for a press on one (or "Start without it", Enter or Esc) before anything loads. Not on
// phones: there the touch controls are the controller, and tilt steering has to be asked for
// inside the Start tap.
function waitForPad() {
  const box = $('padask'), t0 = performance.now();
  return new Promise((done) => {
    let timer = 0;
    const end = (why) => {
      clearInterval(timer); removeEventListener('gamepadconnected', check); removeEventListener('keydown', key, true);
      box.hidden = true; log(`controller prompt: ${why} after ${((performance.now() - t0) / 1000).toFixed(1)} s`); done();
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

// ------------------------------------------------------------- autopilot
// When the room's countdown ends, the game walks its own menus (runtime/autopilot.c): Connect
// Players, Network IPX, create or join the host's game, the room's race settings, Ready, Start.
// The loading cover stays over it, saying what's happening, until the race is on.
let autoPlan = null, autoHold = false, autoState = 0, autoGoAt = 0, autoGoPlayers = 0, gameMod = null;
let autoRuns = 0;                           // each start's own number (autoPlan.run): the game's reports carry it
let parkOnStart = false;                    // the room called the race off while the game was loading
let chatOverlayOn = () => {};               // the room's chat over the game (room.js), from the start
const AUTO = { OFF: 0, MENUS: 1, CREATED: 2, JOINED: 3, READY: 4, RACING: 5, LOBBY: 6, RESULTS: 7, FAILED: 9 };

// After an online race the game stays loaded, behind the room (docs/web-lobby-plan.md, section 5):
// its results screen holds it (the autopilot leaves that for the next race), the room comes back
// in front with the results, the game gets no keys, controller or sound, and the relay hears that
// this player is back in the room. The next race starts in the same game, without a reload.
let parked = false, gameGain = null, releaseKeys = null, parkTimer = 0, onParked = () => {};
// Out of the room (removed by its owner, or the place in it lost for good) with a game that was
// starting for it or waiting behind it: that game had the room's network address, so it goes, as
// on Leave Room, and what happened is said after the reload. One racing goes once its race is over.
let dropLater = null;
function dropGame(why, keepHash) {
  try { sessionStorage.setItem('nfs4.notice', why); } catch {}
  if (!keepHash) history.replaceState(null, '', location.pathname + location.search + '#online');
  log('online: out of the room, its game goes too:', why); backToPage();
}
function park(on) {
  clearTimeout(parkTimer); parkTimer = 0;
  if (on && dropLater && !gameDead) { dropGame(...dropLater); return; }
  if (parked === on || !gameStarted || gameDead) return;
  parked = on;
  log(on ? 'online: the race is over, the game waits behind the room' : 'online: the game is in front again');
  document.body.classList.toggle('parked', on);
  if (gameGain) gameGain.gain.value = on ? 0 : Math.max(0, Math.min(100, Number(settings.volume) || 0)) / 100;
  if (on) { releaseKeys?.(); try { document.exitPointerLock?.(); } catch {} }
  $('setup-wrap').hidden = !on; $('bg').hidden = !on;            // the page's backdrop again (the game hid it)
  $('hint').hidden = true; drawBadge();
  if (on) { $('loading').hidden = true; showScreen('online'); scrollTo({ top: 0 }); }
  if (net.id) net.setState(on ? 'lobby' : 'game');
  if (!on) chatOverlayOn();
  onParked();
}
function autoBegin(mod) {
  if (!autoPlan || !mod?._rt_auto_start) { if (autoPlan) log('auto: this game build has no autopilot'); autoPlan = null; drawBadge(); return; }
  autoHold = true; autoGoAt = 0; autoGoPlayers = 0; autoState = AUTO.OFF;            // (not the last race's results any more)
  mod.ccall('rt_auto_start', null, ['number', 'number', 'string', 'number'], [autoPlan.role, autoPlan.seats, autoPlan.race, autoPlan.run]);
  log(`auto: ${autoPlan.role === 1 ? 'hosting' : 'joining'} the room's race (${autoPlan.seats} players, ${autoPlan.race})`);
  drawBadge();
}
function autoText(s) {
  const host = autoPlan?.role === 1 ? null : net.peers.get(autoPlan?.host)?.name || 'the host';
  return s === AUTO.MENUS ? (host ? `Joining ${host}'s race…` : 'Creating the race…')
    : s === AUTO.CREATED ? 'Waiting for the others to join…'
    : s === AUTO.JOINED ? `In ${host}'s race, getting ready…`
    : s === AUTO.READY ? `Ready. Waiting for ${host} to start…` : '';
}
function autoChanged(s) {
  const was = autoState;
  autoState = s; drawBadge();
  log('auto: state', s);
  net.setAuto(s, autoPlan?.launch);
  // the race is over for this player (its results screen, or the game's menus after it): a
  // moment to see the finish, then the room
  if (s === AUTO.RESULTS || (s === AUTO.LOBBY && was === AUTO.RACING)) { clearTimeout(parkTimer); parkTimer = setTimeout(() => { parkTimer = 0; park(true); }, 2500); }
  const t = autoText(s);
  if (t) $('loading-text').textContent = t;
  if (s === AUTO.RACING || s === AUTO.FAILED || s === AUTO.OFF || s === AUTO.LOBBY) autoHold = false;
  if (s === AUTO.FAILED) { $('hint').textContent = 'The automatic start got stuck: carry on in the game\'s menus (Connect Players › Network IPX).'; $('hint').hidden = false; }
  if (s === AUTO.CREATED) autoGoAt = performance.now() + 45000;   // without everyone ready in 45 s, start with who is
  autoCheckGo();
}
// The page knows which players are ready. The host's game checks its own slot count
// and ready flags every lobby tick, including when a guest's IPX packets arrive later.
function autoCheckGo() {
  const l = net.lobby;
  if (autoPlan?.role !== 1 || autoState !== AUTO.CREATED || !gameMod || l?.launch?.id !== autoPlan.launch) return;
  const others = l.launch.seats.filter((id) => id !== net.id && net.peers.has(id));   // (a player who left: not waited for)
  const allReady = others.length > 0 && others.every((id) => l.members[id]?.auto === AUTO.READY);
  const timedOut = autoGoAt && performance.now() >= autoGoAt;
  const players = timedOut ? 2 : allReady ? others.length + 1 : 0;
  if (players && players !== autoGoPlayers) {
    autoGoPlayers = players;
    gameMod.ccall('rt_auto_go', null, ['number'], [players]);
    log('auto: go', players);
  }
}
setInterval(autoCheckGo, 2000);

async function start() {
  $('start').disabled = true;
  if (settings.pads && !padList().length && !touchWanted() && !new URLSearchParams(location.search).has('autostart')) await waitForPad();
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
  gameAids = { instant: false, gears: false, tuning: false };   // this game's, for the room (NFS4 has none of NFS3's)
  const mod = await NFS4({
    setStatus: (t) => t && log('[emscripten]', t),
    monitorRunDependencies: (n) => log('[emscripten] pending dependencies:', n),
    onAbort: (what) => { log('ABORT', what); track('error', { kind: 'abort', msg: String(what) }); gameStopped(abortText(String(what))); },
    onGameMessage: (t) => { log('ERROR game message:', t); track('error', { kind: 'message', msg: t }); noteCrash(t); },
    onLap: reportLap,                                                // each lap the player finishes (game.c)
    // the autopilot's progress (autopilot.c), with the start it was about: a late one from a
    // start the room has called off since doesn't count for the next
    onAuto: (s, run) => { if (run === autoPlan?.run) autoChanged(s); else log(`auto: state ${s} from an earlier start, not this one's`); },
    onRaceResults: (json, run) => {                                  // the race's results (autopilot.c), for the room
      if (run !== autoPlan?.run) { log('online: results from an earlier start, not sent'); return; }
      try {
        const r = JSON.parse(json);
        log('online: results', (r.players || []).map((p) => `${p.place}. ${p.name} ${p.done === 1 ? (p.time / 64).toFixed(2) + ' s' : p.done < 0 ? 'out' : `${p.laps} laps`}`).join(' · '));
        if (autoPlan?.launch) net.sendResults(autoPlan.launch, r.players || []);
      } catch (e) { log('online: results unreadable', e.message); }
    },
    onGameExit: (code) => {
      // (the game has just saved config.dat: keep the controller's setup as it is now)
      if (code === 0) { log('game quit: back to the start page'); backToPage(); return; }
      log('ERROR game exited, code', code); track('error', { kind: 'exit', msg: 'code ' + code }); gameStopped('The game closed itself (see the log). Reload the page to start again.');
    },
    // the screen in pixels, landscape: the game offers the resolutions that fit (glide.c)
    arguments: ['/opfs/nfs4', `RT_SCREEN=${settings.screen === 'auto' ? screenPixels() : settings.screen}`, ...(settings.unlock ? [] : ['RT_LOCKED=1'])],
    // controllers before the game looks for them (it does once, right at start)
    preRun: [(m) => { try { writePads(m); } catch {} }],
    print: (t) => console.log(t),
    printErr: (t) => console.log(t),
  });
  log('runtime ready, game thread running');
  mark('wasm');
  if (net.id) { mod.ccall('rt_net_set_node', null, ['string'], [net.id]); net.attach(mod); net.setState('game'); showNetBadge(); chatOverlayOn(); }
  gameMod = mod;
  if (autoPlan) autoBegin(mod);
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
  setInterval(() => { if (!parked) writePads(mod, key); }, 8);    // ~120 Hz, also with the tab in the background; none while parked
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
      if (!cover.hidden && playStats.frames >= 8 && !autoHold) {
        cover.hidden = true; mark('shown');
        track('load', { ...phase, cached: !phase.download });
        log('load phases:', Object.entries(phase).map(([k, v]) => `${k}=${v}s`).join(' '));
      }
      badge.hidden = true;
    }
    if (cover.hidden && document.visibilityState === 'visible' && performance.now() - lastFresh > 1500) badge.hidden = false;
    if (!cover.hidden && !autoHold && performance.now() - startT > 30000) $('loading-text').textContent = 'Still loading… if this stays black, reload the page.';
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
  // the room called the race off while the game loaded: it waits behind the room, which is usable
  if (parkOnStart) { parkOnStart = false; park(true); }
}

// This browser's graphics and device, logged once at start (and sent with the start event),
// so a slow machine can be told apart from slow code: software rendering, a weak GPU,
// a high-DPI screen, battery saving...
async function deviceInfo() {
  const d = { cores: navigator.hardwareConcurrency || 0, mem: navigator.deviceMemory || 0, dpr: devicePixelRatio || 1,
    screen: `${screen.width}x${screen.height}`, window: `${innerWidth}x${innerHeight}`, isolated: !!self.crossOriginIsolated };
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
// the game made, time the game waited for the screen, the time each frame took to draw on the
// page (main=), the page's long tasks (long=), render scale) and, online, the page's own packet
// work, then one part per peer (link, round trip, packets, losses, longest gap between packets). It goes to the server
// with the rest of the log (build/clientlogs/), so lag can be looked at afterwards.
//
// It also lowers the render scale when the GPU can't keep up: the game's picture (its resolution,
// Options) is drawn a whole number of times over to fill the screen, up to the Sharpness setting
// (Auto: 3x), and at 1x it can still be drawn smaller (0.75x, 0.5x) and scaled up: a weak GPU on a
// big screen keeps its frame rate in dust and city streets. If, in a race, the screen shows well
// under 60 frames a second for 6 s running, with frames ready but not taken in time and no
// loading stall among them, the next lower step is used and remembered in this browser until a
// Sharpness is chosen again. Menus (640x480) are never drawn below 1x. ?scale=N forces one.
// (Until 8 December the test was looser and lowered fast machines in menus and loading screens:
// what it stored under nfs4.maxScale is dropped.)
const hitch = { raf: 0, game: 0, frames: 0, lastFresh: 0, mainMs: 0, mainMax: 0, intervals: [] };
const SCALE_STEPS = [4, 3, 2, 1, 0.75];
const SCALE_KEY = 'nfs4.renderLimit';
try { localStorage.removeItem('nfs4.maxScale'); } catch {}
const forcedScale = () => { try { return Number(new URLSearchParams(location.search).get('scale')) || 0; } catch { return 0; } };
const savedScale = () => {
  if (forcedScale()) return forcedScale();
  const top = Number(settings.quality) || 3;
  let low = 0; try { low = Number(localStorage.getItem(SCALE_KEY)) || 0; } catch {}
  return low ? Math.min(top, low) : top;
};
function startPerfLog(mod) {
  if (net.id) log(`net: room ${net.room} (${net.info?.name || ''}) as "${$('pname')?.value || ''}" id ${net.id}`);
  const forced = !!forcedScale();
  let maxScale = savedScale(), slow = 0, applied = maxScale, at30 = 0;
  mod._rt_gpu_set_max_scale(maxScale);
  log(`perf: render scale limit ${maxScale}${forced ? ' (fixed: ?scale)' : ` (Sharpness ${settings.quality})`}`);
  const stats = () => { const p = mod._rt_gpu_stats() >> 3; return Array.from(mod.HEAPF64.subarray(p, p + 6)); };
  // the page's main thread held up for 50 ms or more at a time (Chromium reports these; others: not shown)
  const busy = { n: 0, ms: 0, max: 0, on: false };
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) { busy.n++; busy.ms += e.duration; busy.max = Math.max(busy.max, e.duration); } }).observe({ type: 'longtask', buffered: false });
    busy.on = true;
  } catch {}
  let t = performance.now(), prev = stats();
  // a limit under 1x is for races: the menus' 640x480 picture stays at 1x (looked at 4 times a second)
  const small = () => { const [, , , sc, , fh] = stats(); return sc > 0 && fh / sc <= 480; };
  setInterval(() => {
    const want = maxScale < 1 && small() ? 1 : maxScale;
    if (want !== applied) { applied = want; mod._rt_gpu_set_max_scale(want); }
  }, 250);
  setInterval(() => {
    const now = performance.now(), secs = (now - t) / 1000; t = now;
    const cur = stats(), [pub, rep, wait] = cur.map((v, i) => v - prev[i]); prev = cur;
    const [, , , scale, fw, fh] = cur;
    if (scale > 0 && fw && fh) {      // for the touch buttons' row (index.html): the picture's shape, and whether it is the menus'
      // (640x480; a race can be that small too, which only an online one tells)
      const s = $('touch').style; s.setProperty('--ar', (fh / fw).toFixed(4));
      if (fw / scale <= 640 && autoState !== AUTO.RACING) s.setProperty('--hud', '0'); else s.removeProperty('--hud');
    }
    if (scale > 0 && fw && fh) canvasCap = { w: Math.round(fw / scale * applied), h: Math.round(fh / scale * applied) };
    const shown = hitch.frames / secs, made = pub / secs, waitShare = wait / (secs * 1000);
    const iv = hitch.intervals.sort((a, b) => a - b), hz = iv.length > 10 ? 1000 / iv[Math.floor(iv.length * 0.1)] : 60;
    const visible = document.visibilityState === 'visible';
    if (visible && shown > 5) { net.myFps = Math.round(shown); try { localStorage.setItem('nfs4.lastFps', String(net.myFps)); } catch {} }
    log(`perf ${visible ? '' : '[tab hidden] '}fps=${Math.round(shown)} made=${Math.round(made)} replaced=${rep} wait=${Math.round(waitShare * 100)}% hz=${Math.round(hz)}`
      + ` maxframe=${Math.round(hitch.game)}ms raf=${Math.round(hitch.raf)}ms main=${(hitch.mainMs / Math.max(1, iv.length)).toFixed(1)}/${Math.round(hitch.mainMax)}ms scale=${scale} (${fw}x${fh})`
      + (busy.on ? ` long=${busy.n}/${Math.round(busy.ms)}ms/max${Math.round(busy.max)}` : '')
      + (net.id ? ' | ' + net.pageLoad() + ' | ' + (net.netStats().join(' | ') || 'no peers') : ''));
    Object.assign(busy, { n: 0, ms: 0, max: 0 });
    // frames are waiting for the screen, but the screen runs well below its refresh rate: GPU-bound
    // (not in menus, not across a loading stall, and well under 60 fps whatever the refresh rate
    // measures: its estimate jitters, a 60 Hz screen can read 70)
    const race = scale > 0 && fh / scale > 480, stall = hitch.game > 250;
    const gpuBound = visible && race && !stall && hitch.lastFresh && shown > 5 && shown < 50 && shown < hz * 0.85 && (waitShare > 0.2 || rep > secs * 3);
    slow = gpuBound ? slow + 1 : 0;
    // a steady 30 frames per second with a game that could do more: the browser or the system saves
    // battery. The page can't lift that, so after 10 s it says so, once a launch.
    if (at30 >= 0) {
      const capped = visible && race && !stall && hz >= 26 && hz <= 36 && shown >= 26 && shown <= 33 && waitShare > 0.5;
      at30 = capped ? at30 + 1 : 0;
      if (at30 === 5) { at30 = -1; tellCapped(Math.round(hz), Math.round(made)); }
    }
    const lower = SCALE_STEPS.find((v) => v < scale);
    if (!forced && slow >= 3 && lower && lower < maxScale) {          // (an older game build stays at 1x: once)
      maxScale = lower; slow = 0;
      try { localStorage.setItem(SCALE_KEY, String(maxScale)); } catch {}
      log(`perf: GPU can't keep up (${Math.round(shown)} fps at ${fw}x${fh}), render scale lowered to ${maxScale}`);
    }
    Object.assign(hitch, { raf: 0, game: 0, frames: 0, mainMs: 0, mainMax: 0, intervals: [] });
  }, 2000);
  document.addEventListener('visibilitychange', () => log(`perf: tab ${document.visibilityState}`));
}

// The line over the race when the browser draws only 30 frames per second (startPerfLog), for 15 s.
async function tellCapped(hz, made) {
  let b = null; try { b = await navigator.getBattery?.(); } catch {}
  log(`perf: the browser draws at ${hz} Hz, the game makes ${made}: ${b ? `battery ${Math.round(b.level * 100)}%${b.charging ? ' charging' : ' on battery'}` : 'battery unknown'}`);
  const line = $('fps30');
  line.textContent = b && !b.charging ? 'Your browser shows only 30 frames per second to save battery. Plug in, or turn off Energy Saver or Low Power Mode.'
    : 'Your browser shows only 30 frames per second. Look for Energy Saver in the browser, or Low Power Mode in the system.';
  line.hidden = false; setTimeout(() => { line.hidden = true; }, 15000);
}

// The line over an online game's top left. The room starts its races by itself: nothing to say
// then, and the game's lap time is under it. It is for the game's own menus: the room's players, or,
// when the automatic start got stuck, whose game to join there.
let drawBadge = () => {};
function showNetBadge() {
  const b = $('netbadge');
  const draw = drawBadge = () => {
    b.hidden = parked || (!!autoPlan && autoState !== AUTO.FAILED);
    if (b.hidden) return;
    const s = net.summary();
    const l = net.lobby?.launch;
    if (l) {
      // the room started this race, but not its game: who creates that in the game's menus
      const host = l.host === net.id ? null : net.peers.get(l.host)?.name || 'the host';
      b.textContent = host ? `${host} hosts: in the game, Connect Players › Network IPX, pick ${host}'s game and Join Game`
        : 'You host: in the game, Connect Players › Network IPX › Create Game, then Start Race when everyone is in';
      return;
    }
    b.textContent = `${s.name || 'Room ' + s.room} · ${s.players} player${s.players === 1 ? '' : 's'}` + (s.peers.length ? ' · ' + s.peers.join(' · ') : ' · waiting for friends')
      + (s.best ? ` · best host: ${s.best.name}${s.best.me ? ' (create the game)' : ''}` : '');
  };
  draw();
  net.addEventListener('status', draw);
  net.addEventListener('lobby', draw);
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
let gameAids = null;                   // the game options the running game started with (the room shows them)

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
  showNameHint(cls, `${pre ? pre + ' ' : ''}${text}`, 'Use on another device');
}
function showNameHint(cls, text, link) {
  const h = $('name-hint'); if (!h) return;
  h.className = 'namehint ' + cls; h.hidden = false;
  h.replaceChildren(document.createTextNode(text + ' '), Object.assign(document.createElement('a'), { href: '#player', textContent: link }));
}
// The name field never keeps another player's name: the game would show it and the lap records
// wouldn't (laps.mjs counts the laps under the player's own name). A player with a name goes back
// to it; one without gets a new PlayerNNNN (or the one the server gave it). The hint says so,
// until the name changes again.
let stand_in = '';                // the PlayerNNNN a browser without a player was given (kept)
function nameTaken(asked, own = '') {
  const f = $('pname');
  const n = own || me.n || (stand_in ||= randomName());
  if (f && f.value.trim() !== n) { f.value = n; try { localStorage.setItem('nfs4.name', n); } catch {} }
  log(`name: ${asked} is another player's name, racing as ${n}`);
  showNameHint('bad', `${asked} is already taken by another player, so your laps count as ${n}. Pick another name, or if ${asked} is yours, enter its passphrase:`, 'Use on another device');
}
// the server's word on our player ({p, n}): the name field follows it
function playerIs(r, why = '') {
  if (!r?.p) return;
  const changed = me.p !== r.p || me.n !== r.n;
  me.p = r.p; me.n = r.n;
  const f = $('pname');
  if (r.n && f && f.value.trim() !== r.n) { f.value = r.n; try { localStorage.setItem('nfs4.name', r.n); } catch {} }
  if (changed) { log(`player ${r.p} ${r.n}${why ? ` (${why})` : ''}`); document.dispatchEvent(new Event('nfs4-player')); }
  if (r.n) nameHint('yours');
  keepHint();
}
// Keep the passphrase: a browser that loses its site data (cleared, or a browser that doesn't keep
// it for good) loses its player, and only the 8 words bring it back. Shown under the name until
// the words were copied, downloaded or saved once (setupPlayer).
const PP_KEPT = 'nfs4.ppKept';
async function keepHint() {
  const h = $('pp-hint'); if (!h) return;
  let kept = false; try { kept = !!localStorage.getItem(PP_KEPT); } catch {}
  if (kept || !me.p || !me.n || !me.words) { h.hidden = true; return; }
  const lasting = await navigator.storage?.persisted?.().catch(() => true) ?? true;
  h.className = 'namehint' + (lasting ? '' : ' bad'); h.hidden = false;
  h.replaceChildren(document.createTextNode(`Keep your passphrase somewhere safe: it's the only way back to ${me.n} and its lap records if this browser loses its data${lasting ? '' : " (this browser hasn't promised to keep this site's data)"}. `),
    Object.assign(document.createElement('a'), { href: '#player', textContent: 'Show my passphrase' }));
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
    if (r.p && r.n) { playerIs(r, r.claimed ? 'took the lap records from before under this name' : ''); return; }
    if (r.p) playerIs(r);              // a player without a name yet: r.state is about the field's name
    if (r.state === 'taken') nameTaken(myName());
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
    // in a room, the others see the new name (the relay takes a key's name from the key's player)
    if (!playersOn || !me.k || !n || n === me.n) { if (n) net.rename(n); return; }
    clearTimeout(checkTimer);
    const r = await playerApi('__name', { k: me.k, n, s: logSession });
    if (!r) return;
    if (r.error) {
      log(`name: ${n} not taken (${r.error})`);
      if (r.p) playerIs(r);          // back to the name the player has
      if (r.error === 'taken') nameTaken(n, r.n);
      else nameHint(r.error, `${n}:`);
      return;
    }
    playerIs(r, r.claimed ? 'took the lap records from before under this name' : 'new name');
    net.rename(r.n);
  });
  // rooms: the relay gets the key too, and plays us under our player's name
  net.player = () => me.ready.then(() => (me.k ? { k: me.k, s: logSession } : null));
  // the name lives in its dialog, opened from the chip in the header
  const nameDlg = $('name-dlg');
  const openName = () => { if (!nameDlg.open) nameDlg.showModal(); name.focus(); name.select(); };
  $('me-chip').onclick = openName;
  $('name-dlg-close').onclick = () => { name.dispatchEvent(new Event('change')); nameDlg.close(); };
  name.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('name-dlg-close').click(); } });
  const drawChip = () => {
    $('me-name').textContent = myName() || 'Player';
    $('me-flag').replaceChildren(...[flag(net.cc)].filter(Boolean));
  };
  name.addEventListener('input', drawChip);
  document.addEventListener('nfs4-player', drawChip);
  net.addEventListener('status', drawChip); net.addEventListener('rooms', drawChip);
  drawChip();
  const needName = () => {
    if (myName()) return false;
    message('Enter your name first.'); openName(); return true;
  };
  const message = (t) => { $('lobby-msg').textContent = t || ''; $('lobby-msg').hidden = !t; };
  const server = (t, cls = '') => { $('server-state').textContent = t; $('server-state').className = 'pill ' + cls; $('quick-go').disabled = cls !== 'ok'; $('quick-go').title = cls === 'ok' ? '' : 'Connecting to the online server…'; };
  let joining = null;          // room code waiting for a password

  // ---- room list
  function drawRooms() {
    const tb = $('rooms').tBodies[0]; tb.textContent = '';
    const online = String(Math.min(999, net.rooms.reduce((n, r) => n + r.players.length, 0))).padStart(3, '0');
    $('online-count').replaceChildren(...[...online].map((d) => el('i', { textContent: d })));
    const rooms = [...net.rooms].sort((a, b) => (a.racing - b.racing) || (b.players.length - a.players.length) || (b.created - a.created));
    $('rooms-empty').hidden = rooms.length > 0; $('rooms').hidden = !rooms.length;
    for (const r of rooms) {
      const full = r.players.length >= r.max;
      const rtts = r.players.map((p) => p.rtt).filter((x) => x != null);
      const ping = net.relayRtt != null && rtts.length ? Math.round(net.relayRtt + rtts.reduce((a, b) => a + b, 0) / rtts.length) : null;
      const title = el('div', { className: 'rname', textContent: r.name });
      title.append(el('span', { className: 'tag cnt', textContent: `${r.players.length}/${r.max}` }));
      if (r.locked) title.append(el('span', { className: 'tag', textContent: 'password', title: 'Needs a password' }));
      if (r.racing) title.append(el('span', { className: 'tag race', textContent: 'racing', title: 'A race is on in this room' }));
      if (r.alone) title.append(el('span', { className: 'tag', textContent: 'driving alone', title: 'A player here drives alone until somebody joins' }));
      const who = el('div', { className: 'sub' }, ...r.players.flatMap((p, i) => [...(i ? [', '] : []), flagged(p.name, p.cc)]));
      const join = el('button', { className: 'small', textContent: full ? 'Full' : 'Join', disabled: full || !!net.id });
      join.onclick = () => joinRoom(r.code, r.locked ? null : '', r.name);
      // the race the room is set up for, and what it's doing (lobby.mjs roomRace)
      const g = r.race, race = el('td', { className: 'race' });
      if (g) {
        race.append(...(g.type === 'pursuit' ? [el('span', { className: 'tag race', textContent: 'Hot Pursuit' }), ' '] : []),
          el('b', { textContent: trackName(g.track) }), ` · ${g.laps} laps`,
          el('br'), [g.dir === 'back' && 'Backward', g.mirror && 'Mirrored', g.night && 'Night', g.weather && 'Weather', g.cls && g.cls !== 'any' && `Class ${g.cls}`].filter(Boolean).join(' · '));
        if (!r.racing && g.ready) race.append(el('div', { className: 'ready', textContent: `■ ${g.ready} ready${g.phase === 'countdown' ? ', starting soon' : ''}` }));
      }
      tb.append(el('tr', {},
        el('td', {}, title, who), race,
        el('td', { textContent: `${r.players.length}/${r.max}` }),
        el('td', { className: ping != null ? pingClass(ping) : '', textContent: ping != null ? `${ping} ms` : '–' }),
        el('td', {}, join)));
    }
  }

  // ---- in a room
  function drawRoom() {
    const inRoom = !!net.id;
    const playing = gameStarted && !parked;
    $('lobby').hidden = inRoom || playing; $('inroom').hidden = !inRoom || playing;
    $('more-rooms').hidden = inRoom || playing;
    if (!inRoom) return;
    $('room-title').textContent = net.info?.name || net.room;
    if (net.info?.locked) $('room-title').append(el('span', { className: 'tag', textContent: 'password' }));
    $('share-link').textContent = roomLink(net.room);
    room.draw();
  }
  const redraw = () => { drawRooms(); drawRoom(); };
  onParked = redraw;
  // the room as the race's lobby: race settings, cars, Ready, countdown, chat (room.js)
  const room = setupRoom({
    net, $, el, flagged, pingClass, myName, gameDir, message, log,
    gameReady: () => gameHere, optionTags,
    modsOn: async () => false,                                     // (NFS4 Web has no Mods option)
    // the game options a game takes when it starts: the running game's, else the page's
    aids: () => gameAids || { instant: !!settings.instant, gears: !!settings.gears, tuning: !!settings.tuning },
    gameRunning: () => gameStarted && !parked,
    // in the game on their own while the room waits: opened with Start Game, not by the room's race
    drivingAlone: () => gameStarted && !gameDead && !parked && !autoPlan,
    // back to the room from there: that game can't be taken out of its race, so the page loads
    // again and joins the room by its address, and the room's race starts the game anew
    backToRoom: () => {
      if (gameDead) return;
      try { sessionStorage.setItem('nfs4.notice', 'Back in the room: press Ready to race.'); } catch {}
      log('online: back to the room from driving alone'); flushLog(true); backToPage();
    },
  });
  settingsChanged = () => { if (!gameStarted) room.aidsChanged(); };   // a game has the options it started with
  // the countdown ran out and this player is in the race: start the game (the game's own menus
  // still connect it, with the badge saying who hosts, until the automatic start is in)
  net.addEventListener('launch', async (e) => {
    const l = e.detail, r = l.race || {};
    log(`online: the room starts the race, host ${l.host === net.id ? 'me' : net.peers.get(l.host)?.name}`);
    // the game's autopilot walks its menus with this (runtime/autopilot.c), in the game's list
    // positions: race type Single Race 0, Hot Pursuit 1; laps as a count (2, 4, 8); class limit
    // AAA, AA, A, B, unlimited; opponents 0..7 (7 a full grid); skill Amateur, Pro, Champion;
    // on/off lists Off 0, On 1; damage On, Visual Only, Physics Only, Off; gearbox Manual 0, Automatic 1
    const pos = (v, list) => Math.max(0, list.indexOf(v));
    const my = net.lobby?.members?.[net.id] || {};
    const race = [`type=${r.type === 'pursuit' ? 1 : 0}`, `track=${r.track | 0}`, `laps=${r.laps | 0}`, `back=${r.dir === 'back' ? 1 : 0}`, `mirror=${r.mirror ? 1 : 0}`, `night=${r.night ? 1 : 0}`, `weather=${r.weather ? 1 : 0}`,
      `cls=${pos(r.cls, ['AAA', 'AA', 'A', 'B', 'any'])}`, `opp=${r.type === 'pursuit' ? 0 : r.opp | 0}`, `skill=${pos(r.oppSkill, ['amateur', 'pro', 'champion'])}`, `traffic=${r.traffic === 'on' ? 1 : 0}`,
      `abrake=${r.aBrake ? 1 : 0}`, `acoll=${r.aCollision ? 1 : 0}`, `atrac=${r.aTraction ? 1 : 0}`, `acop=${r.aPursuit ? 1 : 0}`, `damage=${pos(r.damage, ['on', 'visual', 'physics', 'off'])}`];
    const me = [...(my.car ? [`car=${my.car}`] : []), `trans=${my.trans === 'manual' ? 0 : 1}`, `color=${my.color | 0}`, `name=${(myName() || '').replace(/[^A-Za-z0-9 _.-]/g, '').slice(0, 10)}`];
    parkOnStart = false;                                            // a new race while the game loads: it's for this one
    autoPlan = {
      role: l.host === net.id ? 1 : 2, seats: l.seats.length, host: l.host, launch: l.id, run: ++autoRuns,
      // game=: the host's game is named after this race, and the others join only that one
      race: [`game=${String(l.id).replace(/[^a-z0-9]/gi, '')}`, ...(l.host === net.id ? [...race, ...me] : me)].join(','),
    };
    // (the Ready click earlier counts for the sound; fullscreen needs a click of its own: Alt+Enter)
    if (!gameStarted && gameHere && !$('start').disabled && !$('start').hidden) $('start').click();
    else if (gameStarted && gameMod) {
      // the game from the race before, waiting behind the room: in front again, and the autopilot
      // takes it out of its results screen into the new race
      park(false);
      $('loading-text').textContent = autoText(AUTO.MENUS); $('loading').hidden = false;
      autoBegin(gameMod);
    }
  });
  // a race this player isn't in, while its game waits from the race before: out of that race's
  // game, so it isn't in the list the others join from
  net.addEventListener('launch-other', () => { if (parked && gameMod?._rt_auto_leave) { gameMod.ccall('rt_auto_leave', null, [], []); log('auto: not in this race, leaving the last one\'s game'); } });
  net.addEventListener('lobby', autoCheckGo);
  chatOverlayOn = room.overlayOn;
  // The room called this player's race off before it got going (lobby.mjs gameState: its host
  // left, too few players, or no race in 2 minutes): the game goes back behind the room (still
  // loading: once it has loaded). A guest whose game is in the race already, in a race the host's
  // game never got to, can't be taken out of it: that game goes, and the page comes back to the
  // room. A player whose automatic start got stuck, carrying on in the game's own menus, is left
  // alone.
  const preRace = () => autoState !== AUTO.RACING && autoState !== AUTO.RESULTS && autoState !== AUTO.LOBBY && autoState !== AUTO.FAILED;
  net.addEventListener('lobby', () => {
    if (!autoPlan || net.lobby?.launch?.id === autoPlan.launch) return;
    if (autoState === AUTO.RACING && net.id) { dropGame('The race was called off: back in the room.', true); return; }
    if (!preRace()) return;
    log('online: the race is off, back to the room');
    autoPlan = null; autoHold = false; autoState = AUTO.OFF; autoGoAt = 0;
    if (gameMod?._rt_auto_stop) gameMod.ccall('rt_auto_stop', null, [], []);
    if (gameStarted) park(true); else parkOnStart = true;
  });
  // Out of the room (removed by the owner, or the place in it gone for good: a short drop resumes)
  // while the game loads for the room's race, starts it, or waits behind the room: the game goes
  // (dropGame). One in the race goes once it's over, as does one just over (its results, before it
  // goes behind the room: park drops it then); one the player started from the game's own menus stays.
  const outOfRoom = (why, keepHash) => {
    if (gameDead) return;
    if (parked || (autoPlan && preRace())) dropGame(why, keepHash);
    else if (parkTimer || (autoPlan && autoState === AUTO.RACING)) { dropLater = [why, keepHash]; log('online: out of the room; the game goes after this race'); }
  };
  net.addEventListener('kicked', () => outOfRoom('The room\'s owner removed you from the room.'));
  net.addEventListener('disconnected', () => outOfRoom('The connection to the room was lost.', true));
  try { const n = sessionStorage.getItem('nfs4.notice'); if (n) { sessionStorage.removeItem('nfs4.notice'); message(n); } } catch {}

  const modsHere = async () => false;                              // (NFS4 Web has no Mods option)
  async function joinRoom(code, password, label) {
    if (needName()) return;
    if (password == null) { askPassword(code, label); return; }
    message('');
    try {
      await net.join(code, myName(), password, await modsHere());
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

  // Quick Race (relay.mjs 'quick'): the server picks the fullest room that's waiting for players,
  // or makes one with this player's last race settings
  const quickRace = async () => {
    if (needName()) return;
    message('');
    $('quick-go').disabled = true;
    try {
      let race = null; try { race = JSON.parse(localStorage.getItem('nfs4.race') || 'null'); } catch {}
      const w = await net.quick(myName(), race, await modsHere());
      track('room_join', { quick: true });
      history.replaceState(null, '', '#room=' + w.room);
      log(`online: Quick Race put us in ${w.room} "${w.info?.name}" (${w.peers.length} other player${w.peers.length === 1 ? '' : 's'})`);
    } catch (e) { message(e.message); }
    $('quick-go').disabled = false;
    redraw();
  };
  $('quick-go').onclick = quickRace;
  // #race (the daily race's push and its Join button): Quick Race by itself, so everyone who comes
  // ends up in the same room. The address goes back to #online, so a reload doesn't do it again.
  const raceFromHash = () => {
    if (location.hash !== '#race' || $('quick-go').disabled) return;       // not connected yet: connect() asks again
    history.replaceState(null, '', location.pathname + location.search + '#online');
    if (net.id || gameStarted) return;
    if (myName()) { quickRace(); return; }
    message('Enter your name, then you join the race.'); name.focus();
    name.addEventListener('change', () => { if (!net.id && myName()) quickRace(); }, { once: true });
  };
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
      const w = await net.create({ name: $('c-name').value.trim(), password: pw, max: Number($('c-max').value), listed: $('c-listed').checked }, myName(), await modsHere());
      savePass(w.room, pw);
      track('room_create', { max: Number($('c-max').value), locked: !!pw, listed: $('c-listed').checked });
      history.replaceState(null, '', '#room=' + w.room);
      $('create-form').hidden = true;
    } catch (err) { message(err.message); }
    redraw();
  });
  $('leave-room').onclick = () => {
    net.leave(); history.replaceState(null, '', location.pathname + location.search + '#online');
    if (parked) { log('online: left the room, the waiting game goes too'); backToPage(); return; }   // it's an online race's game: no use alone
    redraw();
  };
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
    raceFromHash();
    redraw();
  }
  window.addEventListener('hashchange', raceFromHash);
  window.addEventListener('hashchange', () => { const c = roomFromHash(); if (c && c !== net.room && !net.id) joinRoom(c, savedPass(c), c); });
  redraw();
  connect();
}

// ---------------------------------------------------------------- lap records
// The runtime reports each lap the player finishes (Module.onLap, runtime/game.c): the track
// number, flags (FLAG in laps.mjs: backward, mirrored, night, weather, the car's gearbox: manual
// or automatic), the car's code, the lap, the race's laps and the time in the game's 1/64 s
// ticks; the driving assists on add 2048 and their bits (as). They go to /__lap (laps.mjs); the start page shows the boards
// from /__laps: Stock, Open (/__laps?hide=bits without some kinds of laps) and, apart, cheats.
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
// (NFS4 Web's laps carry the gearbox, assists, mirrored, night and weather; the others are NFS3
// Web's, kept so the boards read the same)
const LAP_TAGS = [[128, 'CHT', 'driven with a cheat code on', 'cht'], [64, 'MOD', 'driven with mods on'], [512, 'MT', 'manual gearbox'], [1024, 'AT', 'automatic gearbox'], [32, 'AT+', 'smarter automatic gearbox'], [16, 'IS', 'instant steering'], [256, 'TUN', "tuned car (the game's Car Tuning)"], [2048, 'AID', 'driving assists on'], [2, 'MIR', 'mirrored'], [4, 'NGT', 'night'], [8, 'WTH', 'weather']];
const lapTag = ([, t, title, c]) => el('span', { className: c ? 'ltag ' + c : 'ltag', textContent: t, title });
// a tuned lap's sliders (laps.mjs tu: -100..100 %), for its tag's tooltip
const TUNE_NAMES = ['Engine', 'Brake balance', 'Steering speed', 'Gear ratios', 'Suspension', 'Aerodynamics', 'Tyres'];
const tuningText = (tu) => 'Car Tuning:\n' + TUNE_NAMES.map((n, i) => `${n} ${tu[i] > 0 ? '+' : ''}${tu[i]}%${i === 1 && tu[i] ? (tu[i] < 0 ? ' (front)' : ' (rear)') : ''}`).join('\n');
// a lap's driving assists (laps.mjs as: a bit each), for its tag's tooltip
const ASSIST_NAMES = ['Braking assist', 'Collision recovery', 'Traction assist'];   // the game's Driving Assists (runtime/game.c)
const assistsText = (as) => 'Driving assists:\n' + ASSIST_NAMES.filter((_, i) => as & (1 << i)).join('\n');
const tagTitle = (b, title, tu, as) => b === 256 && Array.isArray(tu) ? tuningText(tu) : b === 2048 && as > 0 ? assistsText(as) : title;
const lapTags = (f, tu, as) => LAP_TAGS.filter(([b]) => f & b).map(([b, t, title, c]) => lapTag([b, t, tagTitle(b, title, tu, as), c]));
// a room member's game options as the boards tag them
const optionTags = (a, manual) => lapTags((manual ? 512 : a.gears ? 32 : 1024) | (a.instant ? 16 : 0) | (a.tuning ? 256 : 0));
const DEFAULT_TRACK = '0';
const trackName = (t) => TRACKS[t] || `Track ${t + 1}`;
const carName = (c) => CARS[c] || String(c).toUpperCase();
const lapTime = (t) => `${Math.floor(t / 3840)}:${String(Math.floor(t / 64) % 60).padStart(2, '0')}.${String(Math.floor((t % 64) * 100 / 64)).padStart(2, '0')}`;
let gameHere = false;          // the game files are in this browser (refresh() in init)
const races = raceTracker();      // each lap's race, for its replay (replay-watch.js)
function reportLap(track, flags, code, lap, laps, ticks, tu, as) {
  const car = String.fromCharCode(code & 255, (code >>> 8) & 255, (code >>> 16) & 255, code >>> 24).replace(/\0[^]*$/, '').toLowerCase();
  const f = flags;
  log(`lap ${lap}/${laps}: ${lapTime(ticks)} on ${trackName(track)}${flags & 1 ? ' backward' : ''} in the ${carName(car)}${f & 128 ? ' (cheat code on: for the cheats & mods boards)' : ''}`);
  const n = cleanName($('pname')?.value).trim();
  if (!n) return;
  const race = races.forLap(track, flags, lap, laps);
  // with the player key: the lap is the player's, under its name on the server (players.mjs)
  fetch('__lap', { method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
    body: JSON.stringify({ n, k: me.k || undefined, s: logSession, race: race.id, track, f, car, lap, laps, ticks, ...(f & 256 && Array.isArray(tu) ? { tu } : {}), ...(f & 2048 && as > 0 ? { as } : {}), b: buildInfo?.built || '' }) })
    .then(async (r) => {
      const d = await r.json().catch(() => null);
      if (!r.ok) {
        log(`lap records: not sent (${d?.error === 'taken' ? `${n} is another player's name` : d?.error || r.status})`);
        if (d?.error === 'taken') fixName('taken', !!me.k);     // (the lap made our player, without a name)
        return;
      }
      if (d?.p) { playerIs(d); race.sent++; try { localStorage.setItem('nfs4.lapAt', String(Date.now())); } catch {} }
      // the name was another player's: the lap counts under this player's own name (laps.mjs)
      if (d?.taken && d?.n) { log(`lap records: sent as ${d.n} (${d.taken} is another player's name)`); nameTaken(d.taken, d.n); }
      if (d?.best || d?.stock) log(`lap records: a new best lap for ${d?.n || n}${d.apart ? ' on the cheats & mods boards' : d.best && d.stock ? ' (Open and Stock)' : d.stock ? ' on the Stock board' : ''}`);
    }).catch(() => {});
}
// Lap Records' two tabs: the boards and the most active players
function setupRecordTabs() {
  const tabs = $('rec-tabs'); if (!tabs) return;
  const pick = (t) => {
    for (const b of tabs.children) { const on = b.dataset.t === t; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); }
    $('rec-laps').hidden = t !== 'laps'; $('rec-active').hidden = t !== 'active';
  };
  tabs.onclick = (e) => { const t = e.target.closest('button')?.dataset.t; if (t) pick(t); };
  pick('laps');
}
function setupLaps() {
  setupRecordTabs();
  const sel = $('laps-track');
  // kind: '' Open, ':s' Stock, ':x' cheats & mods (laps.mjs); hides: what Open and Stock leave out
  // (laps.mjs HIDE bits: 1 assists, 2 tuning, 4 the smarter automatic, 8 instant steering,
  // 16 weather, 32 mirrored; Stock is Open without the first three, and can hide the others);
  // onlys: weather and mirrored can be the only laps shown instead (a click: hidden, a second:
  // only those, a third: all). The board then from /__laps?hide=&only= (open)
  const STOCK = 1 | 2 | 4, STOCK_CAN = 8 | 16 | 32, ONLY_CAN = 16 | 32;
  let data = null, open = null, dir = 'f', want = DEFAULT_TRACK, kind = '';
  const hides = { '': 0, ':s': 0 }, onlys = { '': 0, ':s': 0 };
  try {
    want = localStorage.getItem('nfs4.lapsTrack') || want; dir = localStorage.getItem('nfs4.lapsDir') === 'b' ? 'b' : 'f';
    kind = [':s', ':x'].find((k) => k === localStorage.getItem('nfs4.lapsKind')) || '';
    hides[''] = (Number(localStorage.getItem('nfs4.lapsHide')) | 0) & 63;
    hides[':s'] = (Number(localStorage.getItem('nfs4.lapsHideStock')) | 0) & STOCK_CAN;
    onlys[''] = (Number(localStorage.getItem('nfs4.lapsOnly')) | 0) & ONLY_CAN & ~hides[''];
    onlys[':s'] = (Number(localStorage.getItem('nfs4.lapsOnlyStock')) | 0) & ONLY_CAN & ~hides[':s'];
  } catch {}
  for (const b of $('laps-dir').children) b.classList.toggle('on', b.dataset.d === dir);
  const showKind = () => {
    for (const b of $('laps-kind').children) b.classList.toggle('on', b.dataset.k === kind);
    $('laps-hide').hidden = kind === ':x';
    for (const b of $('laps-hide').querySelectorAll('button')) {
      const h = Number(b.dataset.h), off = !!(hides[kind] & h), only = !!(onlys[kind] & h);
      b.dataset.t ||= b.textContent; b.dataset.title ||= b.title;
      b.hidden = kind === ':s' && !(STOCK_CAN & h);
      b.textContent = (only ? 'only ' : '') + b.dataset.t;
      b.title = `${b.dataset.title}: ${off ? 'hidden' : only ? 'only these laps' : 'shown'}. Click to ${off && ONLY_CAN & h ? 'show only these laps' : off || only ? 'show all' : 'hide them'}.`;
      b.classList.toggle('on', off); b.classList.toggle('only', only); b.setAttribute('aria-pressed', String(off || only));
    }
  };
  showKind();
  // the query for the board on show ('': the board as /__laps has it)
  const query = () => !(kind in hides) || !(hides[kind] || onlys[kind]) ? '' : `hide=${(kind === ':s' ? STOCK : 0) | hides[kind]}&only=${onlys[kind]}`;
  const board = (t, d) => (query() ? open?.q === query() && open.boards[`${t}:${d}`] : data?.boards?.[`${t}:${d}${kind}`]) || [];
  const named = (bits, and) => ['assists', 'tuning', 'the smarter automatic', 'instant steering', 'weather', 'a mirrored track'].filter((_, i) => bits & (1 << i)).join(and ? ' and ' : ', ');
  const filterText = () => `${hides[kind] ? ` without ${named(hides[kind])}` : ''}${onlys[kind] ? ` with ${named(onlys[kind], true)}` : ''}`;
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
      el('span', { className: 'c', textContent: carName(r.car), title: age(r.t) }, ...lapTags(r.f, r.tu, r.as),
        ...(r.rp ? [el('a', { className: 'rpl', href: `__replay/${r.rp}.rp4`, textContent: '▶ replay', title: `The game's replay of ${r.n}'s race: this was lap ${r.lap}${r.laps ? ` of ${r.laps}` : ''}`, onclick: (e) => takeReplay(e, r) })] : []))))
      : [el('li', { className: 'muted', textContent: query() && open?.q !== query() ? 'Loading…'
        : `No${kind === ':x' ? ' cheat code or mods' : kind === ':s' ? ' stock' : ''} laps on ${trackName(Number(sel.value))} ${dir === 'b' ? 'backward' : 'forward'}${kind in hides ? filterText() : ''} yet.${kind === ':x' ? '' : ' Finish one and it shows here.'}` })]));
    const names = new Set(); for (const b of Object.values(data?.boards || {})) for (const r of b) names.add(r.p || 'n:' + r.n.toLowerCase());
    $('laps-count').textContent = names.size ? `${names.size} player${names.size === 1 ? '' : 's'}` : 'no laps yet';
    teaser(mine);
  }
  // the Play screen's few records: the player's own best laps once they have some, else the
  // records set this week (else the latest ones), Stock boards' included; a click opens that board
  function teaser(mine) {
    const all = Object.entries(data?.boards || {}), own = [];
    for (const [k, rows] of all) rows.forEach((r, i) => { if (mine(r)) own.push({ k, r, rank: i + 1 }); });
    // a lap on both Open and Stock (a stock lap counts on each) shows once: where it ranks best,
    // Open on a tie
    const stock = (k) => k.endsWith(':s');
    const once = (list) => { const had = new Set(); return list.filter(({ k, r }) => {
      const id = `${k.split(':', 2).join(':')} ${r.p || r.n} ${r.ticks} ${r.t}`; return !had.has(id) && had.add(id); }); };
    const firsts = once(all.filter(([, rows]) => rows[0]).map(([k, rows]) => ({ k, r: rows[0], rank: 1 })).sort((a, b) => b.r.t - a.r.t || stock(a.k) - stock(b.k)));
    const week = firsts.filter((x) => Date.now() - x.r.t < 7 * 864e5);
    const [items, title] = own.length ? [once(own.sort((a, b) => a.rank - b.rank || stock(a.k) - stock(b.k) || b.r.t - a.r.t)), 'Your best laps']
      : week.length ? [week, 'Lap records this week'] : [firsts, 'Latest lap records'];
    $('home-laps-none').hidden = items.length > 0;
    $('home-laps-title').textContent = items.length ? title : 'Lap Records';
    $('home-laps-list').replaceChildren(...items.slice(0, 10).map(({ k, r, rank }) => {
      const [t, d] = k.split(':');
      const li = el('li', { title: 'Open this board' },
        el('span', { className: 't' }, trackName(Number(t)), ...(d === 'b' ? [' ', el('small', { textContent: 'backward' })] : [])),
        el('span', { className: 'tm', textContent: lapTime(r.ticks) }),
        el('span', { className: 'w' }, ...(stock(k) ? [lapTag([0, 'STOCK', 'on the Stock board'])] : []),   // (first: the text gives way)
          own.length ? ` #${rank} · ${carName(r.car)}` : ` ${r.n} · ${carName(r.car)}`));
      li.onclick = () => {                         // the board key: track:direction, ':x' cheats & mods
        want = t; dir = d === 'b' ? 'b' : 'f'; kind = k.endsWith(':x') ? ':x' : stock(k) ? ':s' : '';
        const sfx = stock(k) ? 'Stock' : ''; if (kind in hides) hides[kind] = onlys[kind] = 0;   // the board unfiltered
        try { localStorage.setItem('nfs4.lapsTrack', want); localStorage.setItem('nfs4.lapsDir', dir); localStorage.setItem('nfs4.lapsKind', kind); if (kind in hides) { localStorage.setItem('nfs4.lapsHide' + sfx, '0'); localStorage.setItem('nfs4.lapsOnly' + sfx, '0'); } } catch {}
        sel.value = want; for (const b of $('laps-dir').children) b.classList.toggle('on', b.dataset.d === dir);
        showKind();
        $('rec-tabs')?.querySelector('[data-t="laps"]')?.click();
        draw(); location.hash = 'records';
      };
      return li;
    }));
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
  $('laps-kind').onclick = (e) => {
    const k = e.target.dataset?.k; if (k == null) return;
    kind = k; try { localStorage.setItem('nfs4.lapsKind', kind); } catch {}
    showKind(); options(); draw(); pollOpen();
  };
  $('laps-hide').onclick = (e) => {
    const h = Number(e.target.dataset?.h); if (!h || !(kind in hides)) return;
    if (!(ONLY_CAN & h)) hides[kind] ^= h;
    else if (onlys[kind] & h) onlys[kind] &= ~h;                     // only these -> all
    else if (hides[kind] & h) { hides[kind] &= ~h; onlys[kind] |= h; }   // hidden -> only these
    else hides[kind] |= h;                                            // all -> hidden
    try {
      localStorage.setItem(kind ? 'nfs4.lapsHideStock' : 'nfs4.lapsHide', String(hides[kind]));
      localStorage.setItem(kind ? 'nfs4.lapsOnlyStock' : 'nfs4.lapsOnly', String(onlys[kind]));
    } catch {}
    showKind(); options(); draw(); pollOpen();
  };
  $('pname')?.addEventListener('input', () => data && draw());
  document.addEventListener('nfs4-player', () => poll());       // a new name or another player: fresh boards
  // the Open boards without what's hidden, when that's the board on show
  const pollOpen = () => {
    const q = query(); if (!q) return;
    fetch(`__laps?${q}`, { cache: 'no-store' }).then((r) => r.ok && r.json()).then((d) => { if (d && query() === q) { open = { q, boards: d.boards || {} }; options(); draw(); } }).catch(() => {});
  };
  const poll = () => { pollOpen(); return fetch('__laps', { cache: 'no-store' }).then((r) => r.ok && r.json()).then((d) => { if (d) { data = d; options(); draw(); } }).catch(() => {}); };
  options(); draw(); poll();
  setInterval(() => { if (!gameStarted) poll(); }, 60000);
}

// ---------------------------------------------------------------- activity
// Start page: who is around (/__live on serve.mjs), the most active players, the daily race,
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
// The links to the other games: who is on each site right now (web/others.mjs). Players in online
// rooms come first, in green; with none there, everybody on the site, in yellow. No badge while
// a site's count isn't known.
function drawOthers(others) {
  const players = (n) => `${n} ${n === 1 ? 'player' : 'players'}`;
  for (const a of document.querySelectorAll('.more a')) {
    const o = others?.[a.host];
    let b = a.querySelector('em');
    if (!o) { b?.remove(); continue; }
    if (!b) { a.append(b = el('em')); b.setAttribute('role', 'img'); }
    b.textContent = o.online ? `${o.online} online` : players(o.site);
    b.classList.toggle('on', o.online > 0); b.classList.toggle('none', !o.site);
    b.title = o.online ? `${players(o.online)} in online rooms, ${o.site} on ${a.host} right now` : `${players(o.site)} on ${a.host} right now, nobody in an online room`;
    b.setAttribute('aria-label', b.title);
  }
}
// Play Online, More Races: the open rooms on the other games' sites (web/others.mjs). Join opens
// that site at the room.
const GAME_NAMES = { 'nfs2se.xyz': ['NFS2 SE', 'Need for Speed II: Special Edition'], 'nfs3.xyz': ['NFS3', 'Need for Speed III: Hot Pursuit'], 'nfs4.xyz': ['NFS4', 'Need for Speed: High Stakes'], 'nfs5.xyz': ['NFS5', 'Need for Speed: Porsche Unleashed'] };
function drawMoreRaces(others) {
  const rooms = Object.entries(others || {}).flatMap(([site, o]) => (o.rooms || []).map((r) => ({ ...r, site })))
    .sort((a, b) => (a.racing - b.racing) || (b.players.length - a.players.length));
  $('xrooms-empty').hidden = rooms.length > 0; $('xrooms').hidden = $('xrooms-note').hidden = !rooms.length;
  $('xrooms').tBodies[0].replaceChildren(...rooms.map((r) => {
    const [game, long] = GAME_NAMES[r.site] || [r.site, r.site], full = r.players.length >= r.max, g = r.race;
    const title = el('div', { className: 'rname', textContent: r.name });
    title.append(el('span', { className: 'tag cnt', textContent: `${r.players.length}/${r.max}` }));
    if (r.locked) title.append(el('span', { className: 'tag', textContent: 'password', title: 'Needs a password' }));
    if (r.racing) title.append(el('span', { className: 'tag race', textContent: 'racing', title: 'Someone in this room is in the game' }));
    const race = el('td', { className: 'race' });
    if (g) race.append(...(g.pursuit ? [el('span', { className: 'tag race', textContent: 'Hot Pursuit' }), ' '] : []), el('b', { textContent: g.track }), g.laps ? ` · ${g.laps} laps` : '', el('br'), g.more.join(' · '));
    if (!r.racing && r.ready) race.append(el('div', { className: 'ready', textContent: `■ ${r.ready} ready${r.soon ? ', starting soon' : ''}` }));
    const join = el('button', { className: 'small', textContent: full ? 'Full' : 'Join', disabled: full, title: full ? '' : `Opens ${r.site} in a new tab` });
    join.onclick = () => window.open(`https://${r.site}/#room=${r.code}`, '_blank', 'noopener');
    return el('tr', {}, el('td', { className: 'game-of', textContent: game, title: long }),
      el('td', {}, title, el('div', { className: 'sub' }, ...r.players.flatMap((p, i) => [...(i ? [', '] : []), flagged(p.name, p.cc)]))),
      race, el('td', { textContent: `${r.players.length}/${r.max}` }), el('td', {}, join));
  }));
}
function setupActivity() {
  let topWin = '7d', last = null;
  function draw(d) {
    last = d;
    drawOthers(d.others); drawMoreRaces(d.others);
    $('live-line').textContent = d.racing + d.lobby === 0 ? 'Nobody online right now: Quick Race opens a room and waits for others.'
      : `${d.racing} racing now · ${d.lobby} waiting in a room`;
    $('live-line').classList.toggle('on', d.racing + d.lobby > 0);
    $('live-names').replaceChildren(...d.names.map((p) => el('span', { className: 'ntag' + (p.racing ? ' racing' : ''), textContent: p.n, title: p.racing ? 'racing' : 'in the lobby' })));
    // the Play screen: the counters and this week's most active players
    const led = (id, n) => $(id)?.replaceChildren(...String(Math.min(999, n || 0)).padStart(3, '0').split('').map((c) => el('i', { textContent: c })));
    led('now-site', Math.max(d.site || 0, d.racing + d.lobby, 1));            // at least this page
    led('now-online', d.racing + d.lobby); led('now-rooms', d.rooms);
    const week = (d.top?.['7d'] || []).slice(0, 10);
    $('home-top-list')?.replaceChildren(...(week.length ? week.map((r, i) => el('li', {}, el('span', { className: 'r', textContent: i + 1 }), el('span', { className: 'n', textContent: r.n }),
      el('span', { className: 'f', textContent: r.min >= 60 ? `${Math.floor(r.min / 60)} h ${r.min % 60} min` : `${r.min} min` })))
      : [el('li', { className: 'muted', textContent: 'Nobody has raced this week yet.' })]));
    const rows = d.top?.[topWin] || [];
    $('top').hidden = false;                      // its own tab on Lap Records: an empty list says so
    $('top-list').replaceChildren(...(rows.length ? rows.map((r, i) => el('li', {}, el('span', { className: 'r', textContent: i + 1 }), el('span', { className: 'n', textContent: r.n }), el('span', { className: 'f', textContent: r.min >= 60 ? `${Math.floor(r.min / 60)} h ${r.min % 60} min` : `${r.min} min` })))
      : [el('li', { className: 'muted', textContent: 'No races in this time yet.' })]));
    if (d.daily) {
      const until = d.daily.next - Date.now();
      const times = [...(d.daily.starts || [d.daily.next])].map((t) => new Date(t)).sort((a, b) => (a.getHours() * 60 + a.getMinutes()) - (b.getHours() * 60 + b.getMinutes()))
        .map((t) => t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }));
      $('daily').hidden = false;
      const min = Math.max(0, Math.round(until / 60e3));                        // the countdown on LEDs, hours:minutes
      $('daily').replaceChildren(el('b', { textContent: 'Daily race' }), el('span', { textContent: `${times.join(' and ')} your time` }),
        el('span', { className: 'cd' }, ...(until <= 0 ? [el('span', { className: 'live', textContent: 'On now' })]
          : [el('time', { textContent: `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}` }), el('small', { textContent: 'hours to go' })]),
        ...(until <= 10 * 60e3 && !net.id ? [' ', el('a', { id: 'daily-join', href: '#race', textContent: 'Join ›' })] : [])));   // everyone in one room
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
  'Online: Quick Race puts you in the fullest room that is waiting for players.',
  'Two players? Pick Peer-to-Peer in the host dialog so both get the same responsiveness.',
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
  load().then((d) => {
    if ((d.days[0]?.date || '') > seen) btn.classList.add('fresh');
  }).catch(() => {});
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
  const text = () => `nfs4.xyz passphrase of ${name()}\n\n${me.words}\n\nOn another phone or computer: nfs4.xyz > Your name > Use on another device, then enter these words to race there as ${name()}, with your lap records.\nKeep them to yourself: anyone who has them can race as you.\n`;
  // the words were kept somewhere: the reminder under the name goes (keepHint)
  const kept = () => { try { localStorage.setItem(PP_KEPT, '1'); } catch {} keepHint(); };
  $('pl-copy').onclick = () => navigator.clipboard?.writeText(me.words).then(() => { note('Copied.'); kept(); }, () => note('Copying didn\'t work here: select the words and copy them.'));
  $('pl-words').addEventListener('copy', kept);
  $('pl-download').onclick = () => {
    kept();
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text()], { type: 'text/plain' })), download: 'nfs4-passphrase.txt' });
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  // Chrome, Edge: into the browser's own passwords, which sync to the player's other devices
  $('pl-save').onclick = async () => {
    try { await navigator.credentials.store(new window.PasswordCredential({ id: name(), name: name(), password: me.words })); note('Saved in the browser\'s passwords (if it asked, and you said yes).'); kept(); }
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
    // (was: the player's own name; the field may hold a name it never had)
    const bring = me.p && me.p !== who.p && $('pl-bring').checked, was = me.n || 'this browser';
    if (bring) {
      const m = await playerApi('__merge', { k, from: me.k, s: logSession });
      if (!m?.p) { msg('Bringing the lap records along didn\'t work. Try again in a moment.'); return; }
    }
    await setKey(words);
    try { localStorage.setItem(PP_KEPT, '1'); } catch {}      // typed in from somewhere: it is kept
    playerIs(who, `passphrase from another device${bring ? `, with the lap records of ${was}` : ''}`);
    draw(); $('pl-in').value = ''; $('pl-read').textContent = '';
    const as = who.n || 'that player';
    msg(`This browser now races as ${as}${bring ? `, with ${was === 'this browser' ? "this browser's" : `${was}'s`} lap records` : ''}.${who.n ? '' : ' It has no name yet: pick one under Your name.'}`, true);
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

// The page's screens (index.html, .screen): one at a time, picked by the address (#play,
// #online, #records, #options, #about; #room=code is the online screen), like the game's menus.
const SCREENS = ['play', 'online', 'records', 'options', 'about'];
let screenNow = '';
function showScreen(name, user = false) {
  if (!SCREENS.includes(name)) name = 'play';
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.dataset.screen !== name;
  for (const a of document.querySelectorAll('[data-go]')) {
    const on = a.dataset.go === name;
    a.classList.toggle('on', on);
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  if (name !== screenNow) {
    screenNow = name;
    if (user) { scrollTo({ top: 0 }); document.querySelector(`.screen[data-screen="${name}"] h2`)?.setAttribute('tabindex', '-1'); document.querySelector(`.screen[data-screen="${name}"] h2`)?.focus({ preventScroll: true }); }
  }
}
function setupScreens() {
  const fromHash = (user) => {
    const h = location.hash.slice(1);
    if (/^room=/.test(h) || h === 'race') showScreen('online');
    else if (SCREENS.includes(h)) showScreen(h, user);
    else if (!h) showScreen('play', user);                     // #changelog, #player: dialogs over the screen
  };
  window.addEventListener('hashchange', () => fromHash(true));
  fromHash(false);
}

async function init() {
  setupScreens();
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
  log('page loaded; crossOriginIsolated =', !!self.crossOriginIsolated, '; SharedArrayBuffer =', typeof SharedArrayBuffer);
  if (!self.crossOriginIsolated) {   // (self.: browsers before Chrome 87 have no such name; they get the message below)
    // an app's own browser (Instagram, Facebook...) can't run it: say how to get to a real one
    const app = inAppBrowser();
    if (app) { showInApp(app); dl.notice = 'inapp'; log('in-app browser:', app); track('error', { kind: 'inapp', msg: app }); return; }
    if (location.protocol === 'http:' && !/^(localhost|127\.)/.test(location.hostname)) {
      status(`The game needs a secure (https) page: open https://${location.host}${location.pathname}`, true);
      dl.notice = 'http'; track('error', { kind: 'browser', msg: 'http' }); return;
    }
    // the server sends COOP/COEP (serve.mjs); a browser that still isn't isolated is too old or locked down
    status('This browser can\'t run the game: it is too old or a setting or extension blocks what the game needs (SharedArrayBuffer). Try an up-to-date Chrome, Edge, Firefox or Safari.', true);
    // (framed and host: in another site's frame, or through a translating proxy, the headers don't hold)
    let framed = true; try { framed = window.top !== window; } catch {}
    dl.notice = 'not_isolated'; track('error', { kind: 'browser', msg: 'not cross-origin isolated', framed, host: location.hostname });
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
  // Firefox private windows (and some privacy settings) refuse the storage the game files go in.
  // Safari's refusal is an UnknownError it calls transient: asked again, it often gives it.
  for (let tries = 1; ; tries++) {
    try { await navigator.storage.getDirectory(); if (tries > 1) log(`storage: available at try ${tries}`); break; } catch (e) {
      if (e.name === 'UnknownError' && tries < 4) { log(`storage: not available (${e.message}), asking again`); await new Promise((ok) => setTimeout(ok, 1000 * tries)); continue; }
      status(/Firefox/.test(navigator.userAgent)
        ? 'Firefox won\'t let this page keep the game files (about 500 MB). That happens in a private window, with History set to "Never remember history", or with cookies blocked for this site (Settings › Privacy & Security). Open the page in a normal window, or change that setting, then reload.'
        : 'This browser won\'t let the page keep the game files (about 500 MB): a private window or a privacy setting blocks it. Open this page in a normal window.', true);
      dl.notice = 'nostorage'; log('storage: not available:', e.name, e.message); track('error', { kind: 'nostorage', msg: `${e.name}: ${e.message}`, tries });
      return;
    }
  }
  if (!(await oneTab())) {
    status(`NFS4 is already open in another tab or window. Close that one${tabs ? ', or play here instead' : ''}: this page carries on by itself then.`, true);
    log('another tab has the game open');
    await waitTab();
    status('');
  }
  holdTab();
  try { buildInfo = await (await fetch('dist/build-info.json', { cache: 'no-cache' })).json(); } catch {}
  if (!buildInfo?.built || !buildInfo?.exe_sha256) {
    net.noBuild(new Error('This page has no game build to play online with: reload the page.'));
    status('No recompiled build found in web/dist. Run ./build-web.sh first.', true); return;
  }
  // rooms only take players of the same build (different builds desync in a race); room requests
  // made before this wait for it (net.js request)
  net.setBuild(`${buildInfo.built}:${buildInfo.exe_sha256.slice(0, 8)}`);
  log('build', buildInfo.built || '?');
  const refresh = async () => {
    const ok = await hasGame();
    gameHere = ok;
    $('pick-label').hidden = ok; $('start').hidden = !ok; $('forget').hidden = !ok;
    status(ok ? '' : 'Choose your NFS4 folder: NFS: High Stakes with the Modern Patch (beta) installed, the one with nfs4.exe, data and savedata.');   // ready: the Play button says it
    $('files-line').textContent = ok ? 'The game files are stored in this browser.' : '';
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

// A browser can show a page it kept weeks ago without asking the server (Chrome's tab restore
// does). That page asks for main.js?v=<its build> and gets today's main.js, which looks for
// elements the old page hasn't got. The server stamps the current build into SERVED (serve.mjs
// versioned()), so our own ?v= being another build means the page is older than this script:
// load it again instead of starting on it, once per build (sessionStorage), so it can't loop.
const SERVED = 'main.js';
function stalePage() {
  const page = new URL(import.meta.url).searchParams.get('v'), built = new URL(SERVED, location.href).searchParams.get('v');
  if (!page || !built || page === built) return false;
  let tried = ''; try { tried = sessionStorage.getItem('nfs4.stale') || ''; } catch {}
  const again = tried !== built;
  logQueue.push(`${((performance.now() - t0) / 1000).toFixed(1).padStart(6)}  page from build ${page}, script from ${built}: ${again ? 'loading the page again' : 'loaded again already, going on'}\n`);
  if (!again) return false;
  try { sessionStorage.setItem('nfs4.stale', built); } catch {}
  flushLog(true);
  location.reload();
  return true;
}
if (!stalePage()) init();
