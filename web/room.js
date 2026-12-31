// The online room as the race's lobby (docs/web-lobby-plan.md; the server side is lobby.mjs):
// the race the owner sets up, each player's car, gearbox and colour, Ready and the countdown, the
// host, the chat (in the room and over the running game).
//
// The cars, their classes and colours come from the player's own game files (data/cars in the
// browser's storage), so nothing from the game is in this file but the names.

const CAR_NAMES = {
  b911: 'Bonus Porsche 911 Turbo', bcam: 'Bonus Chevrolet Camaro', bmw5: 'BMW M5', bz3r: 'BMW Z3', ccam: 'Chevrolet Camaro', ccor: 'Chevrolet Corvette',
  elni: 'La Niña', ff50: 'Ferrari F50', fm50: 'Ferrari 550 Maranello', jxkr: 'Jaguar XKR', ldia: 'Lamborghini Diablo SV',
  mcf1: 'McLaren F1 GTR', mclk: 'Mercedes CLK-GTR', mslk: 'Mercedes SLK 230', p911: 'Porsche 911 Turbo', pfir: 'Pontiac Firebird',
};
const CLASS = ['AAA', 'AA', 'A', 'B'];
// not raced online: the pursuit cars (the game's cops), Knockout (not a car). The bonus cars are:
// the game offers them for the race even when a player's save hasn't won them (autopilot.c)
const NOT_RACED = /^(p(bmw|cam|cor|dia|eln|p91)|knoc|traffic)$/;
const NOT_IN_PURSUIT = ['opp', 'oppSkill'];             // Hot Pursuit: the players and AI cops, no AI racers
export const carName = (c) => CAR_NAMES[c] || String(c || '').toUpperCase();

// ---------------------------------------------------------------- the game's cars
// car.viv (a BIGF archive): carp.txt has "Car Classification" (0 AAA, 1 AA, 2 A, 3 B); car.fce
// (FCE4) has the paint colours: the count at 0x820, then H, S, B, T, a byte each, from 0x824.
async function readViv(file, want) {
  const head = new DataView(await file.slice(0, 16).arrayBuffer());
  const n = head.getUint32(8), hlen = head.getUint32(12);
  const dir = new Uint8Array(await file.slice(16, Math.min(file.size, hlen + 16)).arrayBuffer());
  const dv = new DataView(dir.buffer), out = {};
  for (let i = 0, o = 0; i < n && o + 8 < dir.length; i++) {
    const off = dv.getUint32(o), len = dv.getUint32(o + 4); o += 8;
    let e = o; while (e < dir.length && dir[e]) e++;
    const name = String.fromCharCode(...dir.subarray(o, e)).toLowerCase(); o = e + 1;
    if (want.includes(name)) out[name] = file.slice(off, off + len);
  }
  return out;
}
const hsb = (h, s, v) => {
  h = (h / 255) * 360; s /= 255; v /= 255;
  const f = (n) => { const k = (n + h / 60) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))); };
  return '#' + [f(5), f(3), f(1)].map((x) => x.toString(16).padStart(2, '0')).join('');
};
// { code: { cls: 'AAA'|'AA'|'A'|'B', colors: ['#rrggbb', ...] } } from the game files, or null without them
// a folder's entry by name, whatever its case (the game's files keep the CD's upper case)
async function entryCI(dir, name, kind) {
  for await (const [n, h] of dir.entries()) if (h.kind === kind && n.toLowerCase() === name) return h;
  throw new Error(`no ${name}`);
}
export async function gameCars(gameDir) {
  let models;
  try { models = await entryCI(await entryCI(await gameDir(), 'data', 'directory'), 'cars', 'directory'); } catch { return null; }
  const cars = {};
  for await (const [name, h] of models.entries()) {
    const code = name.toLowerCase();
    if (h.kind !== 'directory' || NOT_RACED.test(code)) continue;
    try {
      const v = await readViv(await (await entryCI(h, 'car.viv', 'file')).getFile(), ['carp.txt', 'car.fce']);
      const lines = (await v['carp.txt'].text()).split(/\r?\n/);
      const k = lines.findIndex((l) => /^Car Classification/i.test(l));
      const cls = CLASS[Number(lines[k + 1])];
      if (!cls) continue;
      const colors = [];
      if (v['car.fce']) {
        const f = new DataView(await v['car.fce'].slice(0, 0x900).arrayBuffer());
        const n = f.byteLength >= 0x864 ? Math.min(16, f.getUint32(0x820, true)) : 0;
        for (let i = 0; i < n; i++) { const o = 0x824 + i * 4; colors.push(hsb(f.getUint8(o), f.getUint8(o + 1), f.getUint8(o + 2))); }
      }
      cars[code] = { cls, colors };
    } catch {}
  }
  return Object.keys(cars).length ? cars : null;
}

// ---------------------------------------------------------------- the room
// deps: net, $, el, flagged(name, cc), pingClass(ms), myName(), gameDir(), gameReady() (the files
// are here), modsOn() (async), gameRunning(), drivingAlone(), backToRoom() (from there), aids() (the game options raced with), optionTags(aids, manual)
// (the lap boards' tags for them), log(...)
export function setupRoom(d) {
  const { net, $, el } = d;
  let cars = null;                    // gameCars()
  let mine = { car: '', trans: 'auto', color: 0 };
  try { Object.assign(mine, JSON.parse(localStorage.getItem('nfs4.car') || '{}')); } catch {}
  if (mine.pick === undefined && mine.car) { mine.pick = mine.car; mine.pickColor = mine.color; }   // the car the player chose (fixCar)
  const saveMine = () => { try { localStorage.setItem('nfs4.car', JSON.stringify(mine)); } catch {} };
  let mods = null;                     // this browser's Mods, for the room (null: not looked yet; the page sent it on the way in)
  let modsBusy = false;                // being switched on or off (mods.js): not Ready until it's done

  const L = () => net.lobby;
  const spec = (k) => L()?.spec?.find((s) => s.key === k);
  const optLabel = (k, v) => spec(k)?.opts.find(([o]) => o === v)?.[1] ?? String(v);
  const memberOf = (id) => L()?.members?.[id] || {};
  const nameOf = (id) => (id === net.id ? d.myName() || 'You' : net.peers.get(id)?.name || '?');
  const ids = () => [net.id, ...net.peers.keys()];
  const readyIds = () => ids().filter((id) => memberOf(id).ready);
  const driving = () => [...net.peers.keys()].filter((id) => net.peers.get(id).state === 'game');   // (while the room waits: on their own)
  const listNames = (list) => list.map(nameOf).join(', ').replace(/, ([^,]*)$/, ' and $1');

  // ---- my car: the cars the class allows
  function allowed() {
    const cls = L()?.race?.cls || 'any';
    const all = cars ? Object.keys(cars) : Object.keys(CAR_NAMES);
    const key = (c) => carName(c).replace(/^\W+/, '');
    return all.filter((c) => cls === 'any' || !cars || cars[c].cls === cls).sort((a, b) => key(a).localeCompare(key(b)));
  }
  // the car must be in the room's class (the owner can change it any time): else the player's own
  // pick when the class allows it again, else a default
  function fixCar(send = true) {
    const ok = allowed();
    let changed = false;
    if (!ok.includes(mine.car)) {
      const was = mine.car;
      mine.car = [mine.pick, 'p911', 'ldia', 'fm50', 'ccor', 'jxkr'].find((c) => c && ok.includes(c)) || ok[0] || '';
      mine.color = mine.car === mine.pick ? mine.pickColor || 0 : 0; changed = true;
      if (was && mine.car && was !== mine.car) d.log?.(`room: ${carName(was)} is not in ${optLabel('cls', L()?.race?.cls)}, racing the ${carName(mine.car)}`);
    } else if (mine.pick && mine.car !== mine.pick && ok.includes(mine.pick)) { mine.car = mine.pick; mine.color = mine.pickColor || 0; changed = true; }
    const n = cars?.[mine.car]?.colors.length || 0;
    if (n && mine.color >= n) { mine.color = 0; changed = true; }
    if (changed) saveMine();
    if (send && (changed || !memberOf(net.id).car)) net.setMe({ car: mine.car, trans: mine.trans, color: mine.color });
  }
  async function loadCars() {
    cars = await gameCars(d.gameDir).catch(() => null);
    mods = await d.modsOn().catch(() => false);
    if (net.id) { fixCar(); net.setMe({ mods: !!mods, dl: d.gameReady() ? 100 : 0, aids: d.aids() }); draw(); }
  }

  // ---- drawing
  let assistsOpen = false;            // the race's Driving assists box, as the player left it
  const swatch = (c) => el('i', { className: 'swatch', style: `background:${c}` });
  function drawRace() {
    const l = L(); if (!l) return;
    const own = net.isOwner && (l.phase === 'waiting' || l.phase === 'countdown');
    const r = l.race;
    $('race-track').textContent = optLabel('track', r.track);
    $('race-sub').textContent = [r.type === 'pursuit' ? 'Hot Pursuit' : '', `${r.laps} laps`, r.dir === 'back' ? 'Backward' : '', r.mirror ? 'Mirrored' : '', r.night ? 'Night' : '', r.weather ? 'Weather' : '', r.cls !== 'any' ? optLabel('cls', r.cls) : ''].filter(Boolean).join(' · ');
    const box = $('race-opts');
    // keep the open select (a redraw while choosing would close it)
    if (box.contains(document.activeElement) && document.activeElement.tagName === 'SELECT') return;
    box.textContent = '';
    const main = el('div', { className: 'ropts' }), assists = el('div', { className: 'ropts' });
    for (const s of l.spec) {
      if (r.type === 'pursuit' && NOT_IN_PURSUIT.includes(s.key)) continue;
      let opts = s.opts;
      if (s.key === 'track' && r.type === 'pursuit') opts = opts.filter(([v]) => ![7, 8, 9].includes(v));   // (lobby.mjs NO_PURSUIT)
      const sel = el('select', { disabled: !own, title: own ? s.hint || '' : 'The room\'s owner sets up the race' });
      for (const [v, t] of opts) sel.append(el('option', { value: JSON.stringify(v), textContent: t, selected: v === r[s.key] }));
      sel.onchange = () => {
        const v = JSON.parse(sel.value);
        net.setRace({ [s.key]: v });
        try { localStorage.setItem('nfs4.race', JSON.stringify({ ...r, [s.key]: v })); } catch {}   // Quick Race makes rooms with it
      };
      (s.assist ? assists : main).append(el('label', {}, el('span', { textContent: s.label, title: s.hint || '' }), sel));
    }
    // open or shut as the player left it: the box is drawn again at every change in the room
    const more = el('details', { className: 'assists', open: assistsOpen }, el('summary', { textContent: 'Driving assists' }), assists);
    more.ontoggle = () => { assistsOpen = more.open; };
    box.append(main, more);
    const owner = l.owner === net.id ? 'You set up the race.' : `${nameOf(l.owner)} sets up the race.`;
    $('race-note').textContent = `${owner} The race starts by itself when the countdown ends${l.owner === net.id ? ' (not without you, unless you are away)' : ''}, with these settings and each player's own car.`;
  }
  function drawCar() {
    const sel = $('my-car');
    if (document.activeElement !== sel) {
      sel.textContent = '';
      for (const c of allowed()) sel.append(el('option', { value: c, textContent: `${carName(c)}${cars ? ` (${cars[c].cls})` : ''}`, selected: c === mine.car }));
    }
    $('my-trans').value = mine.trans;
    const cols = cars?.[mine.car]?.colors || [];
    $('my-colors').replaceChildren(...cols.map((c, i) => {
      const b = el('button', { type: 'button', className: 'sw' + (i === mine.color ? ' on' : ''), title: `Colour ${i + 1}`, ariaLabel: `Colour ${i + 1}`, ariaPressed: String(i === mine.color) }, swatch(c));
      b.onclick = () => { mine.color = i; if (mine.car === mine.pick) mine.pickColor = i; saveMine(); net.setMe({ color: i }); drawCar(); };
      return b;
    }));
    $('my-colors-none').hidden = cols.length > 0;
    $('car-note').hidden = !!cars;
  }
  function memberRow(id) {
    const me = id === net.id, m = memberOf(id), p = net.peers.get(id), l = L();
    const racing = l?.launch?.seats?.includes(id) && (l.phase === 'launch' || l.phase === 'racing');
    // during the start, what each player's game is doing (runtime/autopilot.c, the 'auto' state)
    const AUTO_ST = { 1: 'Starting the game…', 2: 'Race created', 3: 'Joined the race', 4: 'Ready in the game', 5: 'Racing', 9: 'Stuck: joining by hand' };
    const status = racing ? ['racing', m.auto === 7 ? 'Finished' : m.auto === 6 ? 'Out of the race' : l.phase === 'launch' || m.auto && m.auto < 5 ? AUTO_ST[m.auto] || 'Starting the game…' : 'Racing']
      : p?.state === 'game' ? ['racing', 'Driving alone'] : m.ready ? ['ready', 'Ready'] : m.dl != null && m.dl < 100 ? ['dl', 'No game files yet'] : ['wait', 'Not ready'];
    const who = el('span', { className: 'who' }, d.flagged(me ? `${nameOf(id)} (you)` : nameOf(id), me ? net.cc : p?.cc));
    if (l?.owner === id) who.append(el('span', { className: 'tag', textContent: 'owner', title: 'Sets up the race' }));
    if (l?.pin === id) who.append(el('span', { className: 'tag race', textContent: 'host', title: 'The owner picked this player to host' }));
    if (m.mods) who.append(el('span', { className: 'tag', textContent: 'mods', title: 'Mods are on in this browser' }));
    const col = cars?.[m.car]?.colors?.[m.color];
    // the game options this player races with (Options on the page), tagged as on the lap boards
    const car = el('span', { className: 'car' }, ...(col ? [swatch(col)] : []),
      el('span', { className: 'cn', textContent: m.car ? carName(m.car) : '…' }),
      ...(m.car ? d.optionTags(m.aids || {}, m.trans === 'manual') : []));
    let link = '';
    if (me) link = net.relayRtt != null ? `server ${Math.round(net.relayRtt)} ms` : '';
    const ping = el('span', { className: 'ping' });
    if (!me && p) {
      const r = net.rttTo(p);
      ping.append(el('span', { className: r != null ? d.pingClass(r) : 'muted', textContent: r != null ? `${Math.round(r)} ms` : '…' }),
        el('span', { className: 'muted', textContent: ` ${p.direct ? (p.turn ? 'TURN' : 'direct') : 'server'}` }));
    } else ping.append(el('span', { className: 'muted', textContent: link }));
    const uneven = me ? net.links?.mine && net.links.show : !net.links?.mine && net.links?.slow.some((x) => x.id === id);
    if (uneven && d.gameReady()) ping.prepend(el('span', { className: 'uneven', textContent: 'unsteady ', title: me ? 'Your connection' : 'The connection between you and this player' }));
    const li = el('li', { className: `m-${status[0]}${me ? ' me' : ''}` },
      el('span', { className: 'light', title: status[1] }), who, el('span', { className: 'st', textContent: status[1] }), car, ping);
    if (net.isOwner && !me) {
      const menu = el('details', { className: 'mmenu' }, el('summary', { textContent: '⋯', title: 'Owner' }));
      const pin = el('button', { type: 'button', className: 'small secondary', textContent: l?.pin === id ? 'Let the site pick the host' : 'Make host' });
      pin.onclick = done(menu, () => net.pin(l?.pin === id ? null : id));
      const kick = el('button', { type: 'button', className: 'small secondary', textContent: 'Remove from room' });
      kick.onclick = done(menu, () => { if (confirm(`Remove ${nameOf(id)} from the room for 10 minutes?`)) net.kick(id); });
      menu.append(el('div', {}, pin, kick));
      li.append(menu);
    } else if (net.isOwner && me) {
      const menu = el('details', { className: 'mmenu' }, el('summary', { textContent: '⋯', title: 'Owner' }));
      const pin = el('button', { type: 'button', className: 'small secondary', textContent: l?.pin === id ? 'Let the site pick the host' : 'Make me host' });
      pin.onclick = done(menu, () => net.pin(l?.pin === id ? null : id));
      menu.append(el('div', {}, pin)); li.append(menu);
    }
    return li;
  }
  // An owner menu's action closes it: the list isn't redrawn while a menu is open or has the focus
  // (drawMembers), so the room's answer (the host tag, the button's new text) never showed and
  // "Make host" looked like it did nothing.
  function done(menu, act) {
    return () => { act(); menu.open = false; document.activeElement?.blur?.(); drawMembers(); };
  }
  function drawMembers() {
    const ul = $('members');
    if (ul.contains(document.activeElement) || ul.querySelector('details[open]')) return;   // an open owner menu stays open
    ul.replaceChildren(...ids().map(memberRow));
    if (!net.peers.size) ul.append(el('li', { className: 'empty' }, aloneNote()));
  }
  // Waiting alone in a room: others find it with Quick Race or the link. With the page out of
  // sight, the browser can say when someone comes in.
  const JOIN_NOTE = 'nfs4.joinNote';
  const joinNote = () => { try { return localStorage.getItem(JOIN_NOTE) === '1' && Notification.permission === 'granted'; } catch { return false; } };
  function aloneNote() {
    const box = el('div', { className: 'alone' }, el('span', { className: 'muted', textContent: 'Waiting for others: anyone who clicks Quick Race comes here, or send a friend the invite link.' }));
    if ('Notification' in window && Notification.permission !== 'denied') {
      const on = joinNote();
      const b = el('button', { type: 'button', className: 'small secondary', textContent: on ? '🔔 You\'ll be told when someone joins (click to stop)' : '🔔 Tell me when someone joins' });
      b.onclick = async () => {
        if (joinNote()) { try { localStorage.removeItem(JOIN_NOTE); } catch {} }
        else if ((await Notification.requestPermission()) === 'granted') { try { localStorage.setItem(JOIN_NOTE, '1'); } catch {} }
        drawMembers();
      };
      box.append(el('br'), b);
    }
    return box;
  }
  let knownPeers = null;                  // null: not in a room (the players already there when we come in aren't news)
  net.addEventListener('status', () => {
    if (!net.id) { knownPeers = null; return; }
    const now = new Set(net.peers.keys());
    if (knownPeers && document.hidden && joinNote()) for (const id of now) if (!knownPeers.has(id)) {
      try { new Notification(`${net.peers.get(id)?.name || 'Someone'} joined your room`, { body: 'Back to the page to race.', tag: 'nfs4-join', icon: 'icons/icon-192.png' }); } catch {}
    }
    knownPeers = now;
  });
  // the host the site would pick now (the server decides at the start, the same way)
  function hostGuess() {
    const l = L(); if (!l) return null;
    if (l.launch) return { id: l.launch.host, why: 'hosts this race' };
    if (l.pin) return { id: l.pin, why: 'picked by the owner' };
    const seats = readyIds().length >= 2 ? readyIds() : ids();
    if (seats.length < 2) return null;
    let best = null;
    for (const a of seats) {
      let worst = 0;
      for (const b of seats) if (a !== b) {
        const r = net.pingTable.get(a)?.[b] ?? net.pingTable.get(b)?.[a];
        const pa = a === net.id ? net.peers.get(b) : b === net.id ? net.peers.get(a) : null;
        const kind = pa ? (pa.direct ? (pa.turn ? 'turn' : 'direct') : 'relay') : null;
        worst = Math.max(worst, (r ?? 400) + (kind === 'turn' ? 80 : kind === 'relay' ? 40 : 0));
      }
      worst += net.hostCost(a);
      if (!best || worst < best.worst || (worst === best.worst && a < best.id)) best = { id: a, worst };   // ties as on the server
    }
    return best && { id: best.id, why: 'best connection to everyone' };
  }
  // An unsteady connection (net.js LinkWatch), told here before the race and over the game in it.
  // Not while the game files come in: that download is what fills the line.
  const late = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 10) * 10} ms`);
  const names = (l) => { const n = l.slow.map((x) => nameOf(x.id)); return n.length > 2 ? `${n[0]}, ${n[1]} and ${n.length - 2} more` : n.join(' and '); };
  const HELPS = 'a network cable or 5 GHz Wi-Fi, sitting closer to the router, and no downloads or streaming on the same network.';
  function drawLinks() {
    const l = net.links, note = $('net-note') || el('p'), host = L()?.launch?.host;
    const tell = !!l?.show && !!net.id && d.gameReady();
    note.hidden = !tell;
    if (tell) {
      const others = l.mine ? null : names(l);
      note.replaceChildren(el('b', { textContent: l.mine ? 'Your connection is unsteady right now' : `The connection to ${others} is unsteady right now` }),
        ` (delays up to ${late(l.ms)}): cars may jump around in a race${l.mine && hostGuess()?.id === net.id ? ', for everyone if you host' : ''}. What helps${l.mine ? '' : ', for either of you'}: ${HELPS}`);
    }
    // over the running race: one short line, gone 10 s after the last delay
    if (!ov && !(tell && l.race && d.gameRunning())) return;
    const line = overlayBox().querySelector('#net-slow');
    line.hidden = !(tell && l.race && d.gameRunning());
    if (line.hidden) return;
    const me = host === net.id;
    line.textContent = l.mine ? `⚠ Your connection is slow (up to ${late(l.ms)})${me ? ': you host, so cars may jump for everyone' : ': cars may jump'}`
      : me || !host ? `⚠ Slow connection to ${names(l)} (up to ${late(l.ms)}): cars may jump`
      : `⚠ Slow connection to ${nameOf(host)}, the host (up to ${late(l.slow.find((x) => x.id === host)?.ms ?? l.ms)}): cars may jump`;
  }
  function drawBar() {
    const l = L(); if (!l) return;
    const n = ids().length, r = readyIds().length, me = memberOf(net.id);
    const seat = l.launch?.seats?.includes(net.id);
    const left = Math.ceil(net.countdownLeft / 1000);
    let text;
    if (l.phase === 'countdown') text = l.held ? `Countdown stopped by ${nameOf(l.owner)} · ${r} of ${n} ready`
      : l.wait ? (net.isOwner ? `${r} of ${n} ready · they wait for you` : `${r} of ${n} ready · waiting for ${nameOf(l.owner)}${left > 30 ? '' : `, ${left} s more`}`) : `Race in ${Math.ceil(net.countdownLeft / 1000)} s · ${r} of ${n} ready`;
    else if (l.phase === 'launch') text = `Starting: ${nameOf(l.launch.host)} hosts`;
    else if (l.phase === 'racing') text = `Racing (${l.launch.seats.length} players)${seat ? '' : ': you are in the next race'}`;
    else if (n > 1 && n - driving().length < 2) text = `Waiting for ${listNames(driving())}, driving alone`;
    else text = n < 2 ? 'Waiting for players' : `${r} of ${n} ready · the race starts when 2 are ready`;
    $('cd-text').textContent = text;
    $('cd-text').className = l.phase === 'countdown' && !l.held ? 'live' : '';
    const btn = $('ready-btn');
    const files = d.gameReady();
    // the room races with its Mods setting (lobby.mjs modsOk): the other one can't be Ready
    const modsWrong = l.mods != null && mods != null && !!mods !== l.mods;
    btn.disabled = !files || modsBusy || modsWrong || (seat && (l.phase === 'launch' || l.phase === 'racing'));
    btn.textContent = !files ? 'Download the game first' : modsBusy ? 'Mods are being set up…' : modsWrong ? `Mods ${l.mods ? 'on' : 'off'} in this room` : seat && l.phase !== 'waiting' && l.phase !== 'countdown' ? 'Racing…' : me.ready ? 'Ready ✓' : (l.phase === 'racing' ? 'Ready for the next race' : 'Ready');
    btn.classList.toggle('on', !!me.ready);
    btn.title = modsWrong ? `This room races with Mods ${l.mods ? 'on' : 'off'}. Turn them ${l.mods ? 'on' : 'off'} in Options to race here.` : me.ready ? 'Click to be not ready' : '';
    $('owner-ctl').hidden = !net.isOwner || !(l.phase === 'waiting' || l.phase === 'countdown');
    $('go-now').disabled = r < 2; $('go-now').textContent = l.phase === 'countdown' && l.wait ? 'Start without me' : 'Start now';
    $('hold-cd').disabled = l.phase !== 'countdown';
    $('hold-cd').textContent = l.held ? 'Resume' : 'Wait';
    const h = hostGuess();
    $('best-host').textContent = h ? `Host: ${h.id === net.id ? 'you' : nameOf(h.id)} (${h.why})` : '';
  }
  // The chat stays scrolled to its newest line unless the player scrolled up to read. Out of
  // sight (another screen, the game in front) the box has no size and forgets where it was, so
  // it scrolls down again once it has one.
  let chatDown = true;
  const chatBox = $('chat-lines');
  const chatEnd = () => { chatBox.scrollTop = chatBox.scrollHeight; };
  chatBox.addEventListener('scroll', () => {
    if (chatBox.clientHeight) chatDown = chatBox.scrollTop + chatBox.clientHeight >= chatBox.scrollHeight - 8;
  });
  try { new ResizeObserver(() => { if (chatDown && chatBox.clientHeight) chatEnd(); }).observe(chatBox); } catch {}
  function drawChat() {
    chatBox.replaceChildren(...(L()?.chat || []).map(chatLine));
    if (chatDown) chatEnd();
  }
  const muted = new Set(); try { for (const p of JSON.parse(localStorage.getItem('nfs4.muted') || '[]')) muted.add(p); } catch {}
  function chatLine(line) {
    const t = new Date(line.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (line.sys) return el('div', { className: 'cl sys' }, el('time', { textContent: t }), line.text);
    const toggle = () => { if (muted.has(line.n)) muted.delete(line.n); else muted.add(line.n); try { localStorage.setItem('nfs4.muted', JSON.stringify([...muted])); } catch {} drawChat(); };
    if (muted.has(line.n)) {                       // the name stays a way back: click to unmute
      const who = el('b', { textContent: line.n, title: 'Muted: click to unmute' }); who.onclick = toggle;
      return el('div', { className: 'cl sys' }, el('time', { textContent: t }), who, ': (muted)');
    }
    const me = line.id === net.id, mention = !me && d.myName() && line.text.toLowerCase().includes(d.myName().toLowerCase());
    const who = el('b', { textContent: line.n, title: me ? '' : 'Click to mute or unmute' });
    if (!me) who.onclick = toggle;
    return el('div', { className: `cl${me ? ' me' : ''}${mention ? ' mention' : ''}` }, el('time', { textContent: t }), who, ' ', line.text);
  }
  // the last race's results, as a player's game reported them (lobby.mjs raceResults; times in 1/64 s)
  const clock = (t) => `${Math.floor(t / 3840)}:${String(Math.floor(t / 64) % 60).padStart(2, '0')}.${String(Math.floor((t % 64) * 100 / 64)).padStart(2, '0')}`;
  function drawResults() {
    const res = L()?.results, box = $('results');
    box.hidden = !res?.players?.length;
    if (box.hidden) return;
    const r = res.race || {};
    $('res-sub').textContent = [optLabel('track', r.track), r.type === 'pursuit' ? 'Hot Pursuit' : '', r.laps ? `${r.laps} laps` : '', r.dir === 'back' ? 'Backward' : '', r.night ? 'Night' : ''].filter(Boolean).join(' · ');
    const lead = res.players.find((p) => p.done === 1)?.time;
    const me = (d.myName() || '').toLowerCase();
    $('res-rows').replaceChildren(...res.players.map((p, i) => {
      const t = p.done === 1 ? (i && lead ? `+${((p.time - lead) / 64).toFixed(2)} s` : clock(p.time)) : p.done < 0 ? 'Out' : `${p.laps} of ${r.laps || '?'} laps`;
      return el('tr', { className: p.name.toLowerCase() === me ? 'me' : '' },
        el('td', { className: 'pl', textContent: p.done === 1 ? String(p.place) : '–' }),
        el('td', {}, p.name || '?', el('small', { textContent: p.car ? carName(p.car) : '' })),
        el('td', { className: 't' }, t, el('small', { textContent: p.best ? `best lap ${clock(p.best)}` : '' })));
    }));
  }
  function draw() {
    const inRoom = !!net.id && !!L();
    $('room-grid').hidden = !inRoom; $('ready-bar').hidden = !inRoom;
    if (!inRoom) return;
    drawRace(); drawCar(); drawResults(); drawMembers(); drawBar(); drawLinks();
  }

  // ---- inputs
  $('my-car').onchange = () => { mine.car = mine.pick = $('my-car').value; mine.color = mine.pickColor = 0; saveMine(); net.setMe({ car: mine.car, color: 0 }); drawCar(); };
  $('my-trans').onchange = () => { mine.trans = $('my-trans').value; saveMine(); net.setMe({ trans: mine.trans }); };
  $('ready-btn').onclick = () => { const r = !memberOf(net.id).ready; fixCar(); net.setMe({ ready: r }); };
  $('go-now').onclick = () => net.goNow();
  $('hold-cd').onclick = () => net.hold();
  // the server takes 1 line a second and drops a repeat within 10 s: such a line stays in the box
  let sentAt = 0, sentText = '';
  function sendChat() {
    const inp = $('chat-in'), v = inp.value.trim();
    if (!v) return;
    const now = Date.now();
    if (now - sentAt < 1100 || (v === sentText && now - sentAt < 10e3)) {
      const note = $('chat-note');
      note.textContent = v === sentText ? 'That line was just sent: change it or wait a few seconds.' : 'One line a second: Enter again in a moment.';
      note.hidden = false; clearTimeout(sendChat.t); sendChat.t = setTimeout(() => { note.hidden = true; }, 2500);
      return;
    }
    $('chat-note').hidden = true;
    net.say(v); sentAt = now; sentText = v; inp.value = '';
    chatDown = true; chatEnd();
  }
  $('chat-form').addEventListener('submit', (e) => { e.preventDefault(); sendChat(); });
  $('chat-in').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendChat(); } });

  // a new class from the owner may rule out the car (the classes are known once the files are read)
  net.addEventListener('lobby', () => { if (net.id && (cars || !memberOf(net.id).car)) fixCar(); draw(); });
  net.addEventListener('status', draw);
  net.addEventListener('links', drawLinks);
  net.addEventListener('chat', (e) => { drawChat(); overlay(e.detail); });
  net.addEventListener('kicked', () => d.message?.('The room\'s owner removed you from the room.'));
  let wasIn = false;
  net.addEventListener('status', () => {
    if (net.id && !wasIn) { wasIn = true; fixCar(); net.setMe({ trans: mine.trans, color: mine.color, ...(mods == null ? {} : { mods }), dl: d.gameReady() ? 100 : 0 }); drawChat(); loadCars(); }
    if (!net.id) wasIn = false;
  });
  setInterval(() => { if (net.id && L()?.phase === 'countdown') drawBar(); }, 250);
  // the game files arriving (or going) changes Ready and the car list
  let had = d.gameReady();
  setInterval(() => { const h = d.gameReady(); if (h !== had) { had = h; loadCars(); drawBar(); } }, 2000);
  // Mods switched in Options: not Ready while they change (the files then are neither), and the
  // room hears the new setting once it's in (Ready may not stand with it)
  document.addEventListener('nfs4-mods-busy', () => { modsBusy = true; if (net.id && memberOf(net.id).ready) net.setMe({ ready: false }); drawBar(); });
  document.addEventListener('nfs4-mods', () => { modsBusy = false; loadCars(); drawBar(); });
  // the chat over the game is there as soon as the game runs online, not only once a line comes in
  net.addEventListener('status', () => { if (!ov && net.id && d.gameRunning()) overlayBox(); });

  // ---- this player drives alone and somebody is waiting in the room: said over the game, with a
  // way there. Keep driving puts it away until another player comes, or one of them is Ready
  const answered = new Set();
  const waitingFor = () => (net.id && d.drivingAlone() && ['waiting', 'countdown'].includes(L()?.phase) ? [...net.peers.keys()].filter((id) => net.peers.get(id).state !== 'game') : []);
  const word = (id) => `${id}${memberOf(id).ready ? ' ready' : ''}`;
  function drawCome() {
    const here = waitingFor(), show = here.some((id) => !answered.has(word(id)));
    if (!ov && !show) return;
    const box = overlayBox().querySelector('#ov-come'), rd = here.filter((id) => memberOf(id).ready), who = rd.length ? rd : here;
    box.hidden = !show;
    if (show) box.querySelector('b').textContent = `${listNames(who)} ${who.length > 1 ? 'are' : 'is'} ${rd.length ? 'ready to race' : 'in your room'}`;
  }
  net.addEventListener('status', drawCome);
  net.addEventListener('lobby', drawCome);
  window.addEventListener('keydown', (e) => {                        // (the mouse may be locked to the game)
    if (e.code !== 'F9' || e.repeat || !ov || ov.querySelector('#ov-come').hidden || !waitingFor().length) return;
    e.preventDefault(); e.stopImmediatePropagation(); d.backToRoom();
  }, true);

  // ---- the chat over the running game: new lines for 8 s; ` or the button opens the input
  let ov = null;
  function overlayBox() {
    if (ov) return ov;
    ov = el('div', { id: 'chat-ov' },
      el('div', { id: 'net-slow', hidden: true }),
      el('div', { id: 'ov-come', hidden: true }, el('b'), el('span', { textContent: 'Going to the room ends your race here.' }),
        el('div', {}, el('button', { type: 'button', className: 'go', textContent: matchMedia('(any-pointer: fine)').matches ? 'Go to the room (F9)' : 'Go to the room', onclick: () => d.backToRoom() }),
          el('button', { type: 'button', textContent: 'Keep driving', onclick: () => { for (const id of waitingFor()) answered.add(word(id)); drawCome(); } }))),
      el('div', { id: 'chat-ov-lines' }),
      el('form', { id: 'chat-ov-form', hidden: true }, el('input', { id: 'chat-ov-in', maxLength: 200, placeholder: 'Chat (Enter sends, Esc closes)', autocomplete: 'off' })),
      el('button', { id: 'chat-ov-btn', type: 'button', title: 'Chat (` key)', textContent: '💬' }, el('span', { id: 'chat-ov-n' })));
    document.body.append(ov);
    const inp = ov.querySelector('#chat-ov-in'), form = ov.querySelector('#chat-ov-form');
    const close = () => { form.hidden = true; inp.blur(); unread = 0; badge(); };
    const open = () => { window.dispatchEvent(new Event('blur')); form.hidden = false; inp.focus(); unread = 0; badge(); };
    ov.querySelector('#chat-ov-btn').onclick = () => (form.hidden ? open() : close());
    form.onsubmit = (e) => { e.preventDefault(); const v = inp.value.trim(); if (v) net.say(v); inp.value = ''; close(); };
    // the game never sees what is typed here
    inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.preventDefault(); close(); } });
    inp.addEventListener('keyup', (e) => e.stopPropagation());
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Backquote' && d.gameRunning() && net.id && form.hidden) { e.preventDefault(); e.stopImmediatePropagation(); open(); }
    }, true);
    return ov;
  }
  let unread = 0;
  const badge = () => { const b = ov?.querySelector('#chat-ov-n'); if (b) b.textContent = unread ? String(unread) : ''; };
  function overlay(line) {
    if (!d.gameRunning() || !net.id) return;
    const box = overlayBox();
    box.hidden = false;
    const row = chatLine(line);
    box.querySelector('#chat-ov-lines').append(row);
    setTimeout(() => row.classList.add('fade'), 7000);
    setTimeout(() => row.remove(), 8000);
    if (box.querySelector('#chat-ov-form').hidden && !line.sys && line.id !== net.id) { unread++; badge(); }
  }
  return {
    draw, overlayOn: () => { if (net.id) overlayBox().hidden = false; }, carFor: () => ({ ...mine }),
    aidsChanged: () => { if (net.id) net.setMe({ aids: d.aids() }); },        // the game options changed (Options)
  };
}
