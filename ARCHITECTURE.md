# nfs4-webgl — architecture

Static recompilation of *Need for Speed: High Stakes* (PC, modern patch) to WebAssembly + WebGL 2.
Forked from [NFS3 Web](https://github.com/mrz944/nfs3-web). The lifter, runtime, Glide renderer, lobby and relay are the same code. This file covers
what's different for NFS4. See NFS3 Web's ARCHITECTURE.md for the shared design (lifter,
register promotion, Glide frame recording, OPFS, WebRTC links).

## Target binaries (analyzed 2026-11-07)

| Module | Base (lifted at) | Size | SHA-256 |
|---|---|---|---|
| `nfs4.exe` (modern patch beta, from nfshs.exe 4.50, built Feb 16 2001) | `0x400000` | image `0x63B000`, entry `0x55A480` | `e00d2037…68bb45fd` |
| `eacsnd.dll` (EA sound, Watcom) | `0xB00000` (rebased) | `0x10000` | `b23b61b8…2163c9a358b` |
| `drivers/glide3x/voodoo2a.dll` (thrash driver, MSVC) | `0xC00000` (rebased) | `0x1D000` | `e05aed62…dd9668b67` |

`softtria.dll` isn't lifted: its 6.8 MB bss would overlap the guest heap at `0x01000000`, and
the Glide driver is the only one the browser build uses.

Lifted: 7,498 functions / 763k instructions (exe), 241 (eacsnd), 690 (voodoo2a). Unsupported
instructions remaining: 244 in the exe, all in data the discoverer decodes as code (`in`, `aaa`,
`salc`, `bound`, `enter` with a nesting level, …).

### Imports: 224 in the exe, 192 shared with NFS3

New: `DDRAW` (`DirectDrawCreate`/`Enumerate`, the "DirectX 6 installed?" probe through
`LoadLibrary`), `VERSION` (3), mixer and MCI from `WINMM` (CD audio volume), drives
(`GetLogicalDrives`, `GetDriveTypeA`), `CreateProcessA`/`WinExec` (self-restart),
`WritePrivateProfileStringA` (the patch keeps settings in `nfs4.ini`), `_lopen`/`_lclose`,
`GlobalAlloc`, `OpenMutexA`. The MSVC-built `voodoo2a.dll` adds the CRT start-up set
(`HeapCreate`, `GetVersionExA`, `LCMapString*`, `GetStringType*`, `CompareString*`, …), and
`eacsnd.dll` imports `DSOUND.DLL` by ordinal 1 (`DirectSoundCreate`).

## Game layout

```
nfs4.exe  nfs4.ini  eacsnd.dll
drivers/<name>/thrash.ini + *.dll     ThrashDriver=<name> picks one (glide3x for us)
data/     CARS  TRACKS  FEART  GAMEART  MENUS  AUDIO  MOVIES  SHOWCASE  TEXT  PLAC.VIV
savedata/ config.dat  DB/*.CDB  CARSPECS/  CARS/  RECORDS.DAT     (written by the game)
```

The modern patch's `data/menus` must be merged into the CD's `data/MENUS`. Lookups are
case-insensitive per path component, and two folders that differ only in case would hide one of them.

`savedata/config.dat` is a straight copy of the settings block (`0x7c3c04`, `0x18a4` bytes, replay
state cleared), the same block a replay file starts with. Player 1's controls are at `+0xb20`,
player 2's at `+0xb6c`: 19 entries of 4 bytes each (key, button or axis; `runtime/game.c`
`pad_controls`). A controller found at start gets player 1 the game's joystick layout, even over a
saved keyboard setup. The runtime swaps that layout for NFS2 Web's while it is still the game's own.

## Display modes (runtime/glide.c)

The driver keeps 16 mode records (`{w, h, bpp, 4, available, colorBuffers, ...}`, 40 bytes);
`glide_patch_driver` gives them 4:3, 16:9 and 16:10 sizes (640x480 to 3840x2160, in the order of
the Options list). At start-up the driver (`0x60001730`, before rebasing) fills each record's
buffer count from `grQueryResolutions`: the most color buffers any answer for that mode offers.
The game's mode lookup (`0x51a530`, called from `0x4c261c` and `0x4c2bba`) took the 4:3 mode
nearest the saved width (`0x7c3d24`) with the saved depth (`0x7c3d28`), among those with at least
`2 + tripplebuffer` buffers (`0x7c3d54`, Options › Graphics › Triple Buffering). None left:
"AMF=5 screen.c(563)", the game stops. So
`grQueryResolutions` offers 3 buffers: offered 2, Triple Buffering stopped the game, and again at
every start, since config.dat keeps it (22 players by 2026-11-24, from the first day).

Options › Graphics › **Wide Screen** (`0x7c3d5c`, on by default) is a letterbox: the main view
keeps its 4:3 projection (centre moved up h/12, half-angle 52° instead of 45°) and is clipped to
a centred 2:1 band (`f_005197D0`), the HUD drawn on the black bars. In a mode wider than 4:3 it
counts as off (`runtime/widescreen.c`, hooks `band_*` and `view_fov`): the functions that read it
(`0x519890` the screen's view records, `0x5197d0` the band, `0x519bc0` the bars' clearing,
`0x519c50` the shake offset, `0x539e10` the fov) run with it cleared and set back after, so
config.dat and Options keep the player's choice for 4:3 modes. "Wider than 4:3" is the screen
record `[0x5bef98]`'s size, the mode `0x519890` sizes the views from.

**Hor+** (`runtime/widescreen.c`, hooks `view_setup` and `camera_view`). The view setup
(`0x453F10`) takes the focal length from the width, `(w/2) / tan(fov)` with fov the half-angle
across the width: a wider screen kept the horizontal view (Vert−). A view whose projection is the
whole screen (the main record `0x853a10`'s w × h: main view, split-screen halves, intro and other
full-screen cameras) now gets `f · min(1, ref · h / w)`, ref = 4/3, or 2 with Wide Screen's
band (a 4:3 mode only). Views of other
sizes (the mirror, `0x853a70`: the HUD's mirror rect × h/4) are left alone. Cameras with a zoom
(`[camera + 0x54]`, after the setup: x focal = w/2 · zoom, y = h/2 · zoom · 1.348) get the same
factor on x. Everything else reads the focal lengths `0x5b0950`/`0x5b0954` (projection,
culling); only camera type 8 (`0x43a650`) writes them again, from a saved copy at `0x660fa8`.

**HUD** (`runtime/widescreen.c`, hooks `hud_*`; `glide.c` `glide_hud_*`). The HUD has 16
elements in 5 layouts (Options › Heads Up Display, `0x7c3d6c`); each element's rect is a fraction
of the screen, `{y0, x0, y1, x1}` at `0x7cb0bc + element·160 + layout·32`, turned into pixels at
`+0x10` by `0x4d0550` (x · W, y · H; W, H = `0x853a98`/`0x853a9c`). About 25 drawing functions also
place things straight from W (boxes, text at W/640, needles), and the font sizes
(`0x7cb068`–`0x7cb078`, set by `0x4ce5e0` at race set-up) follow W too. On a screen wider than 4:3:
- the rects are laid out on a 4:3 strip (H·4/3 wide), each element moved to the edge its centre
  is nearest (left third, right third, else centred) (`hud_layout`);
- the HUD's set-up (`0x4ce720`) and draw (`0x4cf3c0`), and the start lights (`0x4d09b0`), run
  with the game told the screen is 4:3 (`0x853a98` = H·4/3), so every formula lays out on the
  strip; the renderer adds an x shift to what they draw: an element fetching its rect
  (`0x4ceed0`, which the element functions all start with) sets the shift to its edge's, and its
  rect is handed back on the strip; a clip window over the whole strip becomes the screen;
- text is laid out into the font library's own objects (`0x52f670`, x in edx) and drawn at the end
  of the HUD (`0x52f810`): the element's shift goes into x at layout, the flush draws unshifted,
  and both see the real width (the font library drops glyphs past the width it reads);
- the font sizes are scaled by (H·4/3)/W after `0x4ce5e0` (run on the strip, its font set-up
  would take the strip as the screen and drop the right-hand elements' text).
At the same height the HUD is then the 4:3 one, pixel for pixel in size (checked against a
temporary 960x720 mode). Not covered: the in-race menu (pause, `0x49dxxx`–`0x49fxxx`), still
stretched; its mouse hit-testing would need the cursor remapped as well.

**Wide modes** (`runtime/widescreen.c`, hooks `mode_list` and `mode_lookup`). The game listed and
looked up exact 4:3 modes only, and saves only the width. The Options list (`0x727524` count, at
most 20; 276-byte entries from `0x727528`: `{mode number, w, h, depth, buffers ok, label}`) is
built by `0x51a390` through the callback `0x487720`; picking an entry copies its width to
`0x7c3d24`, and its index to `0x7c3d20`. The hooked list drops the 4:3 test (and the game's
video-memory test, read nowhere else: `w·h·2 ≤ [0x5befa4] / (2 + tripplebuffer)`), and gives a
mode that isn't 4:3 the width `w | h << 16` in its entry, so config.dat saves the height too. The
hooked lookup takes the exact size, else the nearest width of the same aspect (a smaller screen
since), else of 4:3 (plain widths: old configs, 640x480 players), else any. Races load and
run at 16:9 and 21:9 (tested 2560x1080; NFS3 never finished loading wider than 16:9).
The race start syncs the list's index to the saved width (`0x4878f0`), Options didn't: the hook
on the list rebuild (`0x487810`) does it when the Graphics screen opens, not on Done (which
takes the entry at the index). A new player (no usable config.dat: defaults `0x4c1ae0`, then at
the first race `0x4c2440`, which looks up 640) starts at 1280x720 when the page's screen
(`RT_SCREEN`) is wider than 4:3 and at least 1280x720; else, and natively, at 640x480. On a
1080-line screen that is cheaper than 640x480, which the renderer draws twice over (1280x960).

## Hooks (runtime/hooks.txt, runtime/hooks.h)

The code is lifted ahead of time, so the game's code is changed by replacing whole functions.
`runtime/hooks.txt` lists them (`<hex address> <name>`); `tools/lift.py --hooks` emits each one's
lifted body as `f_<addr>_orig` and makes `f_<addr>` call `hook_<name>(c)`, so direct calls, tail
jumps and the dispatch table (indirect calls) all reach the hook. The hook runs at the function's
entry (return address at `[esp]`, arguments as the caller left them, `HOOK_ARG32`/`HOOK_ARGF`)
and either calls `f_<addr>_orig(c)` or does the work itself, returning as the original would
(`ret N` pops, registers, x87 results). One list serves all modules: entries outside a module's
image are skipped. `build.sh` keeps a copy of the list in `gen/<module>/hooks.txt` and re-lifts
when it differs (~1 minute); `build-web.sh` goes through it (`LIFT_ONLY=1`), so a changed list
can't meet a stale `gen/`. Production needs the same re-lift after a merge.

| Hook | Function | What |
|---|---|---|
| `view_setup` (`runtime/widescreen.c`) | `0x453F10` | view and projection setup (x, y, w, h, fov, n, flip; floats on the stack, `ret 0x1c`), one caller `0x539f23`. `RT_WS_LOG=1` logs each distinct call |
| `camera_view` (`runtime/widescreen.c`) | `0x539F80` | a camera's view: record and fov (`0x539e10`: 90°, 75° with View Angle `0x7c3d50` = 1, +15° with Wide Screen; halved), then the camera's zoom (`[camera + 0x54]`) if any: Hor+ for the zoom too |
| `hud_layout` | `0x4D0550` | HUD element rects → pixels: on the 4:3 strip, moved to their edge |
| `hud_init`, `hud_draw`, `hud_lights` | `0x4CE720`, `0x4CF3C0`, `0x4D09B0` | HUD set-up, draw, start lights: run with the game told the screen is 4:3 |
| `hud_rect` | `0x4CEED0` | an element's rect, at the start of its draw: on the strip, and the renderer's shift for what follows |
| `hud_text`, `text_flush` | `0x52F670`, `0x52F810` | HUD text: the element's shift into x at layout; drawn unshifted |
| `hud_fonts` | `0x4CE5E0` | the HUD's font sizes, scaled to the strip |
| `band_view`, `band_screen`, `band_clear`, `band_shake`, `view_fov` | `0x5197D0`, `0x519890`, `0x519BC0`, `0x519C50`, `0x539E10` | Wide Screen's readers: run with it off in a mode wider than 4:3 |
| `mode_list_build` | `0x487810` | the Options mode list rebuilt: when Graphics opens (back at `0x487a11`), its index (`0x7c3d20`) follows the saved width |
| `cfg_defaults`, `detail_defaults` | `0x4C1AE0`, `0x4C2440` | the default settings (no usable config.dat) and the first race's default mode: 1280x720 for a new player whose screen (`RT_SCREEN`) is wider than 4:3 and has room |
| `pos_send` (`runtime/netrate.c`) | `0x523B60` | Positional Updates (message `0x0e`): the game sends on every 8th 64 Hz step, we on every 2nd (32 a second); `RT_POS_HZ=8\|16` for the 8th or 4th |
| `mode_list` (`runtime/widescreen.c`) | `0x51A390` | the screen modes for Options › Graphics: all aspects, wide widths saved as `w \| h << 16` |
| `mode_lookup` (`runtime/widescreen.c`) | `0x51A530` | saved width and depth → mode record: exact size, same aspect, then 4:3 |

## Single-core mode (runtime/core.c)

NFS4 was written for one CPU. The patch's `SingleProcAffinity=1` pins it to one core on Windows.
Two bugs show up with truly parallel threads:

1. `STREAM_release` (0x52E200) tests a chunk's state *before* `EnterCriticalSection`, so the
   reader thread and the game thread can both release it → abort "chunk has already been released".
2. The game thread busy-waits at 0x52E1AB for the streamer to tag a chunk, with no OS call in
   the loop. On a single core the scheduler's timer preempts it.

The runtime emulates one core:

- a lock (`bgl_*`) that a guest thread holds while it runs guest code. Like Windows' scheduler,
  it goes to the waiting thread with the highest `SetThreadPriority` (FIFO among equals). A
  thread that has waited 50 ms goes first, as Windows boosts starved threads;
- thunks whose names can block (`Wait*`, `Sleep*`, `GetMessage`, `recv*`, `select`,
  `ExitThread`, `grBufferSwap`, …) drop it around the call. `EnterCriticalSection` drops it
  only when the section is actually taken;
- any other API call, and any loop back-edge, hands over at once if a higher-priority thread
  waits, otherwise after a 4 ms slice if anyone does;
- `guest_call` acquires it, which covers host threads entering guest code (new threads, timer callbacks);
- every lifted loop back-edge does `if (g_bgl_contended) bgl_preempt();`. That's one flag read
  in the common case, and it's what lets busy-waits yield.

File I/O (`ReadFile`, `WriteFile`, `CreateFileA`) also drops the lock, as a disk wait would on Windows.

The thread priorities NFS4 sets: the 128 Hz service thread that runs its timer "interrupt"
(audio, streaming) is time-critical (15), the game clock thread 2, the menu loader 1, and the
game thread normal (0). Loading is paced by that service: one ~8 KB read per 7.8 ms tick.
Before this scheduling, the loader and timer threads each waited a full 4 ms slice behind the
game thread at every critical section, which stretched a menu screen change to 2–3 s.

The race loop (`0x51c6d0`) runs input, AI and network at 32 Hz (`0x81a9b8`) and steps the game
at 64 Hz (`0x853b30`/`0x853b34`), drawing once after the steps of each pass and not at all when
no step was due: hence the 64 fps cap. The draw reads no time between steps (no interpolation),
so a frame changes only with a step; lap times count steps (1/64 s). In the browser the game
waits for the screen (`gpu_publish`), so a 60 Hz screen gets 60 frames, 4 a second two steps
apart. Details: docs/widescreen-plan.md, P8.

The front end also has deliberate waits that draw nothing: the title screen waits 3 s for a key
(`0x4c2788`: 384 ticks), and a loop like it runs before a race.

**Stall log.** A frame that takes over 300 ms logs where the time went, per API and thread
(`stall: frame took … | t118 KERNEL32.DLL!EnterCriticalSection 2665ms/940 | …`). This is always on and
also shows in the browser's client logs.

## File lookups (runtime/kernel32.c)

Guest paths are matched case-insensitively per component. In the browser a `readdir` of an
OPFS folder costs ~30 ms, and the front end probes ~180 showcase files that don't exist
(`Data\Showcase\Art\HPP91.qfs`, …), which stalled menus for seconds. Folder listings are
cached and re-read only after the runtime itself creates, deletes or renames something in that
folder (`fs_changed`). Opening a file known to be missing makes no host call. `RT_NO_DIRCACHE=1` turns the cache off.

The runtime keeps the current folder (`SetCurrentDirectoryA`), as in NFS3 Web: relative paths in
the file calls start there, DLLs and INI files from the game folder. NFS4 itself builds full save
paths (`%sSaves\*.%s`) and hasn't been seen changing folders.

## Online (IPX)

Unchanged runtime (`runtime/net.c`, `web/relay.mjs`, `web/net.js`). Observed with
`RT_NET_TRACE`: game discovery is a 4-byte SAP query broadcast to socket `0x452` from socket
`0x4001`. In a race both sides send 32 packets/s. The host's Game dialog chooses topology
(Peer-to-Peer / Client/Server) and netcode (Positional / Controller updates); see README.

A link that fails or isn't up after 20 s logs what ICE had (candidate types per side, how the
pairs ended, TURN errors; never addresses), and every link logs the path it took. Joining waits
up to 2 s for the TURN servers. `?icetest` probes each STUN and TURN server on its own.

## Players (web/players.mjs)

Players without accounts, the same as in NFS3 Web. Every browser makes a player key: 8 words from
the EFF short word list (`web/words.js`), kept in its storage. The server gets only a hash of the
words (`SHA-256("nfs4 player v1:" + words)`, hashed again), and gives the player a random public
id. The same words on another device are the same player there (*Your Passphrase*).

- A name belongs to one player: compared without case or look-alike digits, held for 7 days
  after a change, 3 changes a day. The relay refuses a name another player owns.
- Lap records and the most active racers are one row per player, under the current name.
- Analytics events, play and connection logs, room logs and session logs carry the player id.
  `/__stats` has a Players section with a lookup; `tools/players.mjs` does the same from the
  terminal and fixes names and laps by hand.

## Lap records (runtime/game.c, web/laps.mjs, web/replays.mjs)

Found with `RT_INPUT=…,MEMDUMP` dumps during native races: the AI cars' lap times stepped from 0
to about 100 s worth of 1/64 s ticks at fixed places 0xad4 bytes apart, and the code that copies
those records led to their pointer table.

- Cars: pointers at `0x661a88` to records of 0xad4 bytes. In a record: `+0x1dc` the car's folder
  code (`P911`), `+0x1ec` the human's number (-1 the AI), `+0x1f8` 5 human / 11 AI, plus 0x200
  when another machine drives the car, `+0x22c` laps finished, `+0x238` each lap's time
  (1/64 s, up to 16 laps).
- The local player's car: a human's car no other machine drives. Online every machine has every
  human's car with the same numbers (host 0, client 1), so `+0x1ec` alone doesn't say whose.
- Race settings: the game's settings block at `0x7c3c04` (the copy its code reads; others sit at
  `0x7421b0`, `0x8295ec`, `0x853b9c`). Found by toggling each Location option between dumps:
  track `+0x10e0` (an index into the track folder table at `0x5ba21c`: 0 Hills = Celtic Ruins,
  … 18 Empire City), laps `+0x10e8`, backward `+0x10ec`, mirrored `+0x10f0`, night `+0x10f4`,
  weather `+0x10f8`.
- Replays: at the end of every offline race the game writes `SaveData\replay.rp4`, which starts
  with a copy of that settings block (0x18a4 bytes, its first word). Load › Replays lists
  `SaveData\Saves\*.rp4`. The page uploads `replay.rp4` after a race whose laps it sent, and
  puts a record's replay into `savedata/Saves`.
- A replay playing (Load › Replays, or Replay after a race) isn't a race: its cars drive their
  laps again. The replay state is `0x7c4be4` (settings block `+0xfe0`): the replay loader sets it
  to 2 when a replay file loads (`0x512723`), 0 in a race and in the menus. No laps are sent
  while it is 2 or more. The server also drops a race whose every lap equals, to the tick, an
  earlier race's lap with the same track, settings and car (a replay sent by an older build).
- Checked natively with `RT_AUTOPILOT=1` (the game's AI drives the player's car): laps, track
  and all four flags offline, and online with two instances. An autopilot race's replay has no
  recording (the human control routine records the player's car), so playing a real replay back
  needs a human-driven race.

## Notes for scripted tests

- The game boots into the Load screen (no saved player yet). Cancel → main menu.
- NFS4 moves its cursor onto the focused button, so relative mouse scripts drift.
  `RT_CURSOR_ADDR=689510` (cursor x, y as int32, a mirror at `0x821B30`) makes `CLICK@x;y`
  start from the real position.
- Some screens only accept a click after the cursor has hovered for a moment: `MOVE@`, then `CLICK@…+300`.
- Player name: `data/TEXT/TEXT.ENG` string table entry "Player1"; `savedata/config.dat` 16 bytes at `0xF2C`.
- A setting at start-up: write `savedata/config.dat` (the settings block from a `MEMDUMP`, changed).
  Later: `POKE@addr=value` (hex) in `RT_INPUT`; at start-up it comes too early (the settings load
  overwrites it).
