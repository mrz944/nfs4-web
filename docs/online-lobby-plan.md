# Plan: NFS3 Web's online lobby, start page and lap boards on NFS4 Web

Branch `online-lobby` (from `main` at 94cbf46), in its own checkout, tested on
**staging.nfs4.xyz**. Nothing reaches nfs4.xyz until the owner has tried it there and says so.

What NFS3 Web got from 18 November to 9 December (its `docs/web-lobby-plan.md`, its changelog), and
what NFS4 Web needs for each. The page and server parts are the same code; everything that touches
the game is per game, because every address and menu is NFS4's own.

## Status

| Phase | What | State |
|---|---|---|
| P0 | Page and server merged from NFS3 Web (three-way, NFS4's own parts kept) | done 2026-12-11, needs a look in a browser |
| P1 | Native findings: NFS4's front end (menus, IPX create/join, the lobby, race settings, results), cars and classes, gearbox, tuning, cheats | done 2026-12-12 but tuning and cheats (not offered: NFS4 Web's laps don't carry them) |
| P2 | `runtime/autopilot.c` for NFS4: two games reach a race and come back by themselves | natively: setup → race, results, the next race in the same game (2026-12-12); a new host for the next race being tested |
| P3 | The room is the lobby: NFS4's race settings and cars in `lobby.mjs` / `room.js`, launch, results | written (settings, cars from data/cars, colours, the launch spec, results); needs the wasm build and a browser |
| P4 | Netcode from NFS3 Web where NFS4 needs it (own controls at once, steady beat for two, faster start) | open |
| P5 | Lap boards: Stock / Open / Cheats, with the tags NFS4 can tell (gearbox, tuning, cheats) | gearbox and assists from game.c; Stock and Open only (no cheats or mods tab) |
| P6 | Smaller NFS3 changes: render scale below 1x (gpu.c), download time left, storage messages | done (gpu.c ported 2026-12-12, to check) |
| P7 | Staging test with the owner, changelog, merge | open |

## P0: what came over (done)

Three-way merges with NFS3 Web's files: base = NFS3 Web's file at the commit NFS4's is closest to
(main.js and index.html: 492bbc0, 18 November), theirs = NFS3 Web now, ours = NFS4 Web. Kept from
NFS4: its tracks, cars, `.rp4` replays in `savedata/Saves`, the `nfs4.` storage keys and the
passphrase salt, its controller code (`pad_controls` in the runtime instead of NFS3's config.dat
writers), the widescreen resolutions, the look (NFS3's colour names map onto NFS4's palette in
`:root`), the texts. Taken from NFS3: the screens (Play, Play Online, Lap Records, Options, About,
a bottom bar on phones), the name chip and dialog, Right Now counters, Quick Race, the room as
the race's lobby (`web/room.js`, `web/lobby.mjs`, relay), chat in the room and over the game,
parking the game behind the room after a race, the lap boards' Stock/Open/Cheats tabs and filters,
the passphrase reminder, laps under a taken name, the render-scale steps, download time left and
the tab title, Firefox/Safari storage messages. `relay.mjs` is NFS3's (NFS4's only change was a
comment). Left out: NFS3's Mods (rata_536), instant steering, smarter automatic gearbox, speedrun
tuning, unlocks (all NFS3 runtime features).

Placeholders until P1/P3: `lobby.mjs` and `room.js` still list NFS3's race settings and cars;
`replays.mjs` reads nothing of the car (NFS3's offsets removed); the room's launch starts the
game, but without NFS4's autopilot the players still walk the game's network menus.

## P1: native findings (two instances, `tools/nettest.sh`, MEMDUMP diffs)

The menus are the same family as NFS3's (text `.mnu` files in `data/MENUS`, `codelink` names), so
the method is NFS3's (its `runtime/autopilot.c` header):

- the menu table (entries with name, tick), the shown-menu global, the button press function and
  the focused-widget formula;
- Connect Players → Network (IPX): Create Game (name, Host Game dialog: topology, netcode), the
  game list and Join Game;
- the lobby (MAINMULT.MNU and what it opens): ready flag, the host's start condition, where the
  host's race settings live and what is sent to the others;
- NFS4's race settings and their lists (track, laps, direction, mirrored, night, weather, race
  type: Single Race, Hot Pursuit, High Stakes?, car class, AI opponents, traffic, catch-up, damage);
- each player's car, gearbox, colour;
- after the race: the results screen (POSTGAME.MNU), still connected? the way back to the lobby;
- results (positions, times) for `onRaceResults`;
- for the lap boards: player 1's gearbox, Car Tuning values, cheat codes, in memory and in the
  replay's settings copy.

### Found (2026-12-11; the details are in `runtime/autopilot.c`'s header)

- Menus, widgets, the press: as NFS3's, other addresses. A widget's Enter handler (+0x48) calls
  its click (+0x84), which looks the widget up in the menu's own handler table (menu+0x2c, 0x1c
  each: widget, codelink, ?, click). Connect Players asks for a player name first when there is
  none (0x4a0e30): the autopilot writes one (the page's, else `RT_NAME`).
- Host: `0x4f1a30(name, 1)` opens the session, then code 5 to the lobby; the Host Game dialog's
  values are the topology `0x82651c` (1 by default) and the netcode `0x7c4d40`: 0 Controller
  Updates (lockstep), 1 Positional Updates. The autopilot hosts with Positional Updates, the
  README's advice for the internet.
- Client: the game list `[0x68c638]`, `0x4f1c50(&address)` joins.
- Lobby (mainmult): Race Now toggles the ready flag `0x7c4d3c` for a client; the host's Race Now
  starts once `0x4ea890` says all are ready (2+ players, a ready byte per player at 0x8215a4 +
  0x3c each). The host's settings reach the clients at the start (checked: track, direction,
  night).
- The option table at `0x5b482c` (20 bytes each: name, its list of text ids, ?, ?, the value's
  address) gives every setting: tracks 0x7c4ce4, laps 0x7c4ce8 (an index: 2/4/8; the count
  follows at 0x7c4cec), direction 0x7c4cf0, mirrored 0x7c4cf4, night 0x7c4cf8, weather 0x7c4cfc,
  online race type 0x68c810, class limit 0x7c4d38, opponents 0x7c4d00, AI skill 0x7c4d10, AI cars
  0x7c4d04, traffic 0x7c4d0c, assists 0x7c4cb4..0x7c4cc4, player 1's car 0x7c4b40, gearbox
  0x7c4b48, convertible 0x7c4b4c.
- Cars (data/cars/*/car.viv): carp.txt "Car Classification" 0 A, 1 B, 2 C, 3 none; fedata.eng
  the names; car.fce (FCE4) 8 paint colours at 0x824, 4 bytes each (H, S, B, T).
- Checked natively with a full spec: laps, opponents, traffic, damage reach the client. Tracks
  the host's save hasn't unlocked (flags at 0x5b4742, only the first 7 set) are reset to 0 by the
  lobby: open question, unlock the chosen one in the host's game or offer only those.
- Player car 0x7c4b40 is an index into the run-time list at 0x689fc0 (text ids 2415..2436, in
  name order: 15 = Porsche 911 Turbo); the index-to-folder mapping is still to find (nothing in
  the lifted code writes 0x689fc0 directly). AI car list 0x68a022: None, Class AAA..B, then cars.
- After the race: postgame comes ~13 s after the last human finishes; with a human that never
  finishes the host stayed in the race (> 30 s): check how the game ends it.
- Results (2026-12-12): car records +0x2a4 the place (the AI counted), +0x2ac 3 when finished,
  +0x230 the total time; the players' names in the session records (0x8215a4 + 0x3c each, +4;
  the record whose number word 0x82656c + 2 * record is the player's). Both games report the same.
- Each player's car: 0x7c4b40 = the car table's index (records at 0x68a094, folder at +0x110),
  gearbox 0x7c4b48, paint 0x7c4b50 (R G B T; 0x473250 gives the car's own colours, car.fce's
  converted to RGB, so the page's colour number is the game's). The network sends all three.
- The next race in the same game: the results screen's Race Again is the lobby's Race Now (a
  client's ready, the host's start), and the host's new settings go out at the start: two races
  in a row natively, the second with other settings and another car for the client.
- Leaving a game that isn't the next race's: action 3 from the lobby or results screen (what its
  Back does once "Disconnect?" says Ok).
  and the players' names still to find), the player's car/gearbox/colour into the game, leaving
  and the next race, then the wasm build and staging.
- Unlocks (2026-12-12): the bonus cars won are bits in 0x7c480c (Bonus Camaro, Bonus 911, La Niña,
  Pursuit Camaro, Diablo, La Niña; 0x4737a0 greys out the others), the tracks won bits 7..18 of
  0x7c4810. "Everything unlocked" (Options, on by default; NFS3 Web's setting) sets them every
  frame (game.c, `RT_LOCKED=1` when off). With it off the autopilot still lends the room's track and
  the bonus cars for the start and puts the save's values back once the race runs. Checked natively
  both ways: track 12, the Bonus 911 and the Bonus Camaro.
- Old bug, not the autopilot's: with Controller Updates every human car looks local on every
  machine, so `local_car` (game.c) picks car 0 on a client and its laps would be the host's.

## P2–P5

As NFS3 Web did them (its `docs/web-lobby-plan.md` sections 5, 6; `runtime/autopilot.c`,
`runtime/net.c`, `runtime/game.c`), with NFS4's addresses from P1. Each ends with a native test
(two instances, `RT_AUTO=host|client`) and then the owner on staging.

## Rules

- Staging serves this checkout's `web/` live; a server restart is the owner's, as is a staging wasm build
  going live.
- Commit and push only when the owner asks. Production (`../nfs4-webgl`) is never touched from here.
