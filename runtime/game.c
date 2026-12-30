/* Lap times for the start page's lap records (NFS4 High Stakes with the Modern Patch: the
 * addresses are its). Found with RT_INPUT MEMDUMP during native races (README, test helpers).
 *
 * Cars: a table of pointers at 0x661a88 (8, then 0) to the car records (0xad4 bytes each, from
 * 0x661d98). In a record:
 *   +0x000  slot (0..7, the racer table's order)
 *   +0x1dc  the car's code, 4 characters as its folder under data/cars ("P911", "FM50", ...)
 *   +0x1ec  which human drives it (0, 1, ...: the same numbers on every machine online), -1 the AI
 *   +0x1f8  5 for a human's car, 11 for the AI's; +0x200 when another machine drives it (online)
 *   +0x22c  laps finished
 *   +0x230  their total, +0x234 the time before the car first crossed the line
 *   +0x238  each finished lap's time, 4 bytes a lap, in 1/64 s (the race clock's ticks)
 *   +0x588  its control routine: 0x460a90 a human's here, 0x4123a0 the AI's, 0x418020 the network's
 * The local player's car is the human car no other machine drives (local_car). The race's
 * settings are below (RACE_*). Each lap the local player finishes goes to the page
 * (Module.onLap), and to the log. Checked natively: offline (all settings), and online with two
 * instances (the host reports car 0's laps, the client car 1's).
 *
 * Not while a replay plays (Load > Replays, or Replay after a race): the cars drive their
 * recorded race again, laps and all, and a downloaded record's replay would land on the board
 * as the watcher's own time. The replay state is in the settings block (REPLAY_STATE, +0xfe0):
 * the replay loader sets it to 2 once a replay file loads (0x512723; also 0x8290a0), and the
 * code tests it for 2 and above; 0 in a race and in the menus (0x4c2aab, 0x4c2c1a). Seen in
 * MEMDUMPs: 0 in the menus and in a race, 2 while a saved replay plays.
 *
 * RT_AUTOPILOT=1 (native tests only): the first human's car is driven by the game's AI (its
 * control routine and kind), so a scripted race finishes with real laps. Its replay has no
 * recording: the human control routine is what records the player's car.
 *
 * Everything unlocked from the start (the start page's setting, on unless RT_LOCKED=1): the bonus
 * cars and the tracks a new player has to win. Both are in the settings block, which the game
 * loads from and saves to savedata (config.dat):
 *   0x7c480c (+0xc08) the bonus cars won: a car record with bit 0 of +0x378 and a serial (+0x31c)
 *     below 50 is offered greyed out (0x4737a0) unless its bit here is set: serial 41 the Bonus
 *     Camaro (bit 0), 42 the Bonus 911 (1), 39 La Niña (2), 20 the Pursuit Camaro (3), 36 the
 *     Pursuit Diablo (4), 49 the Pursuit La Niña (5). The game's own cheat sets all six (0x4a0389).
 *   0x7c4810 (+0xc0c) the tracks: 0..6 always offered, 7..18 when their bit is set (0x493a74).
 *     The tracks cheat sets all bits (0x4a03b1).
 * Setting them every frame covers a fresh save and the load from config.dat; once the game has
 * saved them, they stay. */
#include "rt.h"
#include <string.h>
#include <strings.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#include <emscripten/threading.h>
#endif

#define CAR_TABLE 0x661a88u
#define CAR_SLOT 0x000u
#define CAR_CODE 0x1dcu
#define CAR_HUMAN 0x1ecu
#define CAR_LAPS 0x22cu
#define CAR_LAP_TIMES 0x238u
#define CAR_CONTROL 0x588u
#define CONTROL_HUMAN 0x460a90u
#define CONTROL_AI 0x4123a0u
#define CAR_KIND 0x1f8u                   /* 5 for a human's car, 11 for the AI's; +0x200 driven from another machine */
#define KIND_AI 11u
#define KIND_REMOTE 0x200u
#define MAX_LAPS 16
#define REPLAY_STATE 0x7c4be4u            /* 2 (and above): a replay plays */

static uint32_t car_ptr(int k) {
    uint32_t p = RD32(CAR_TABLE + 4u * (uint32_t)k);
    return p >= 0x400000u && p < 0x10000000u ? p : 0;
}

/* the race being driven: filled in by race_info (see there) */
typedef struct { int track, laps, flags; } Race;
extern int game_race(Race *r);

/* The lap's car setup for the boards (laps.mjs FLAG): the gearbox, 512 manual, 1024 automatic,
 * from the player's settings (player 1 at 0x7c4b30, player 2 at 0x7c4b84, 0x54 apart: gearbox
 * +0x18, 0 manual 1 automatic; online every machine's own player is player 1, 0x7c4bec >= 2), and
 * the driving assists, 2048 with their bits (1 braking, 2 collision recovery, 4 traction: the
 * Driving Assists screen's 0x7c4cb4, 0x7c4cb8, 0x7c4cbc, Off 0 On 1). */
#define PLAYER1 0x7c4b30u
#define PLAYER_SIZE 0x54u
#define PLAYER_TRANS 0x18u
#define NET_MODE 0x7c4becu
#define ASSIST_BRAKE 0x7c4cb4u
static int lap_setup(uint32_t car, int *as) {
    int h = (int)RD32(car + CAR_HUMAN), online = (int)RD32(NET_MODE) >= 2;
    uint32_t pl = PLAYER1 + (online || h != 1 ? 0 : PLAYER_SIZE);
    int f = RD32(pl + PLAYER_TRANS) ? 1024 : 512;
    *as = (RD32(ASSIST_BRAKE) ? 1 : 0) | (RD32(ASSIST_BRAKE + 4) ? 2 : 0) | (RD32(ASSIST_BRAKE + 8) ? 4 : 0);
    if (*as) f |= 2048;
    return f;
}

static void lap_report(uint32_t car, int lap, uint32_t ticks) {
    Race r = { -1, 0, 0 };
    game_race(&r);
    int as = 0;
    r.flags |= lap_setup(car, &as);
    uint32_t code = RD32(car + CAR_CODE);
    char cc[5] = {0}; memcpy(cc, &code, 4);
    for (int i = 0; i < 4; i++) if (cc[i] < 32 || cc[i] > 126) cc[i] = '?';
    rt_log("game: lap %d/%d %u:%02u.%02u (track %d, flags %#x, car %s)", lap, r.laps, ticks / 64 / 60, ticks / 64 % 60, ticks % 64 * 100 / 64, r.track, r.flags, cc);
#ifdef __EMSCRIPTEN__
    MAIN_THREAD_ASYNC_EM_ASM({ if (Module.onLap) Module.onLap($0, $1, $2, $3, $4, $5, null, $6); }, r.track, r.flags, (int)code, lap, r.laps, (int)ticks, as);
#endif
}

/* the car of this machine's player: a human's car not driven from another machine (online,
 * every machine has every human's car, with the same human numbers); with two on one screen,
 * the first one's */
static uint32_t local_car(void) {
    uint32_t best = 0; int32_t bh = 0x7fffffff;
    for (int k = 0; k < 16; k++) {
        uint32_t p = car_ptr(k);
        if (!p) break;
        int32_t h = (int32_t)RD32(p + CAR_HUMAN);
        if (h < 0 || h > 7 || (RD32(p + CAR_KIND) & KIND_REMOTE)) continue;
        if (h < bh) { bh = h; best = p; }
    }
    return best;
}

static void lap_watch(void) {
    static uint32_t seen_car; static int done;               /* laps of seen_car already reported */
    uint32_t rs = RD32(REPLAY_STATE);
    static uint32_t rs_was;
    if ((rs >= 2) != (rs_was >= 2)) rt_log("game: %s", rs >= 2 ? "a replay plays: its laps aren't the player's" : "the replay is over");
    rs_was = rs;
    uint32_t car = local_car();
    if (!car) return;
    int n = (int)RD32(car + CAR_LAPS);
    if (n < 0 || n > 64) return;
    if (car != seen_car) { seen_car = car; done = n; return; }   /* laps from before: not now */
    if (n < done) done = n;                                    /* a new race, or a restart */
    if (rs >= 2) { done = n; return; }                         /* a replay: its laps were driven before */
    while (done < n && done < MAX_LAPS) {
        uint32_t ticks = RD32(car + CAR_LAP_TIMES + 4u * (uint32_t)done);
        if (!ticks) break;                                     /* written a moment later */
        done++;
        lap_report(car, done, ticks);
    }
}

static void autopilot(void) {
    static int on = -1;
    if (on < 0) { on = getenv("RT_AUTOPILOT") ? atoi(getenv("RT_AUTOPILOT")) : 0; if (on) rt_log("game: autopilot (the AI drives the player's car)"); }
    if (!on) return;
    uint32_t car = local_car();
    if (car && RD32(car + CAR_CONTROL) == CONTROL_HUMAN) {
        WR32(car + CAR_CONTROL, CONTROL_AI);
        WR32(car + CAR_KIND, (RD32(car + CAR_KIND) & ~0xffu) | KIND_AI);    /* the AI's driving */
        rt_log("game: autopilot on car %u", RD32(car + CAR_SLOT));
    }
}

/* Controller layout: when the game finds a controller at start it gives player 1 its own joystick
 * layout, even over a saved keyboard setup (the settings block's +0xb20, config.dat 0xb20; it keeps
 * a joystick setup the player changed). That layout has Start as Lights (Start also pauses: the page
 * sends Esc), RB as Reset and X/Y as the gears, so while it is the game's own, it becomes the same as
 * NFS2 Web's: left stick and triggers drive as before (axis X; axis Y, which the page makes brake -
 * gas), A handbrake, B look behind, X horn (siren), Y camera, RB/LB shift up/down, Back reset, LS
 * lights, RS spike strip, and the d-pad for the cop's calls (players asked, 2026-12-19): up
 * roadblock, down wingman, left next cop, right change cop car. The game leaves those four on the
 * keyboard (N W J K) in its joystick layout, and the d-pad reaches the game as the arrow keys
 * (web/main.js writePads), which that layout doesn't use in a race; so they become arrow keys
 * (one key per control: with a controller N W J K no longer call them). Player 1's table: 19
 * entries of 4 bytes in the Controllers screen's order
 * (steer right, steer left, accelerate, brake, handbrake, shift up, shift down, camera, horn, look
 * behind, reset, spike strip, lights, look left, look right, next cop, wingman, change cop car,
 * roadblock); an entry is a key (04 scancode 00 vk), a button (02 n 00 00; the page's buttons: A B X
 * Y LB RB Back Start LS RS LT RT) or an axis (01 dir threshold axis: dir ff = above, 00 = below; axis
 * 0 X, 1 Y). Found by MEMDUMPs of the Controllers screen with and without RT_FAKEPAD. Decided once,
 * at the first frame the table holds the game's joystick layout or the player's own; the game saves
 * it with its settings. Reset To Defaults in the game gives its own layout back. RT_PAD_GAME=1 keeps
 * the game's layout. */
#define CONTROLS_P1 0x7c4724u                    /* settings block 0x7c3c04 + 0xb20 */
static const uint8_t pad_game[76] = {
    0x01,0xff,0x80,0, 0x01,0x00,0x7f,0, 0x01,0x00,0x7f,1, 0x01,0xff,0x80,1,      /* axes: X steers, Y gas/brake */
    0x02,0,0,0, 0x02,2,0,0, 0x02,3,0,0, 0x02,1,0,0, 0x02,4,0,0,                  /* A handbrake, X/Y gears, B camera, LB horn */
    0x04,0x30,0,0x42, 0x02,5,0,0, 0x02,6,0,0, 0x02,7,0,0,                        /* key B look behind, RB reset, Back spike, Start lights */
    0x04,0x33,0,0x2c, 0x04,0x34,0,0x2e, 0x04,0x31,0,0x4e, 0x04,0x11,0,0x57,      /* keys , . look left/right, N next cop, W wingman */
    0x04,0x24,0,0x4a, 0x04,0x25,0,0x4b };                                         /* J change cop car, K roadblock */
static const uint8_t pad_ours[76] = {
    0x01,0xff,0x80,0, 0x01,0x00,0x7f,0, 0x01,0x00,0x7f,1, 0x01,0xff,0x80,1,
    0x02,0,0,0, 0x02,5,0,0, 0x02,4,0,0, 0x02,3,0,0, 0x02,2,0,0,                  /* A handbrake, RB up, LB down, Y camera, X horn */
    0x02,1,0,0, 0x02,6,0,0, 0x02,9,0,0, 0x02,8,0,0,                              /* B look behind, Back reset, RS spike strip, LS lights */
    0x04,0x33,0,0x2c, 0x04,0x34,0,0x2e, 0x04,0x4b,0,0, 0x04,0x50,0,0,            /* keys , . look left/right; d-pad left next cop, down wingman */
    0x04,0x4d,0,0, 0x04,0x48,0,0 };                                               /* d-pad right change cop car, up roadblock */
static void pad_controls(void) {
    static int done = -1;
    if (done < 0) { const char *e = getenv("RT_PAD_GAME"); done = e && *e && *e != '0'; }
    extern int dinput_pads_offered(void);
    if (done || !dinput_pads_offered()) return;
    uint8_t t = G[CONTROLS_P1];
    if (t != 0x01 && t != 0x02) return;            /* not yet the joystick layout (start-up) */
    if (!memcmp(G + CONTROLS_P1, pad_game, sizeof pad_game)) {
        memcpy(G + CONTROLS_P1, pad_ours, sizeof pad_ours);
        rt_log("game: player 1's controller layout set (it was the game's own)");
    } else if (!memcmp(G + CONTROLS_P1, pad_ours, 52) && !memcmp(G + CONTROLS_P1 + 52, pad_game + 52, 24)) {
        memcpy(G + CONTROLS_P1 + 52, pad_ours + 52, 24);   /* ours from before the d-pad: the cop's calls added */
        rt_log("game: player 1's controller layout: the d-pad calls the cop's roadblock, wingman, next cop, cop car");
    }
    done = 1;
}

#define BONUS_CARS 0x7c480cu
#define TRACKS_WON 0x7c4810u
static void unlock_all(void) {
    static int locked = -1;
    if (locked < 0) { const char *e = getenv("RT_LOCKED"); locked = e && atoi(e); if (!locked) rt_log("game: everything unlocked (bonus cars and tracks)"); }
    if (locked) return;
    if ((RD32(BONUS_CARS) & 0x3f) != 0x3f) WR32(BONUS_CARS, RD32(BONUS_CARS) | 0x3f);
    if ((RD32(TRACKS_WON) & 0x7ffff) != 0x7ffff) WR32(TRACKS_WON, RD32(TRACKS_WON) | 0x7ffff);
}

void game_frame(void) {
    unlock_all();
    pad_controls();
    autopilot();
    lap_watch();
    { extern void autopilot_frame(void); autopilot_frame(); }   /* the online race's menus (autopilot.c) */
}

/* The race's settings: in the game's settings block at 0x7c3c04 (the one its code reads; copies
 * of it go into replays and elsewhere), as the Location screen sets them and as the game sets
 * them for its other modes and online races. Track: the index into the track folder table at
 * 0x5ba21c (0 Hills = Celtic Ruins, 1 Germany, ... 18 Empire). */
#define RACE_TRACK 0x7c4ce4u
#define RACE_LAPS 0x7c4cecu
#define RACE_BACKWARD 0x7c4cf0u
#define RACE_MIRRORED 0x7c4cf4u
#define RACE_NIGHT 0x7c4cf8u
#define RACE_WEATHER 0x7c4cfcu
int game_race(Race *r) {
    r->track = (int)RD32(RACE_TRACK);
    r->laps = (int)RD32(RACE_LAPS);
    r->flags = (RD32(RACE_BACKWARD) ? 1 : 0) | (RD32(RACE_MIRRORED) ? 2 : 0) | (RD32(RACE_NIGHT) ? 4 : 0) | (RD32(RACE_WEATHER) ? 8 : 0);
    return r->track >= 0 && r->track < 19;
}
