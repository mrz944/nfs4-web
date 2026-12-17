/* Autopilot: gets the game into the online race the page started (docs/online-lobby-plan.md; NFS3
 * Web's runtime/autopilot.c is the model) without anyone touching its menus. It does what the
 * menus' own buttons do, by calling the game's functions behind them and setting the values they
 * set: no cursor, no clicks.
 *
 * The page (web/main.js):  rt_auto_start(role, seats, race, run)  role 1 host, 2 client; seats: players
 *                          rt_auto_go(players)                host: start once this many are in and ready
 *                          rt_auto_leave()                    after a race, not in the next: out of its game
 *                          rt_auto_stop()                     the menus are the player's again
 *   and hears Module.onAuto(state, run) (AUTO_* below) and Module.onRaceResults(json, run).
 * Natively: RT_AUTO=host|client, RT_AUTO_SEATS=n, RT_AUTO_GO=ms; RT_AUTO_TRACE=1 logs every menu
 * shown with its widgets (codelink, handlers), which is how the rest is found.
 *
 * How NFS4's front end works (nfs4.exe with the Modern Patch; found 2026-12-11):
 *  - Menus: a static table at 0x5b3d44 of 0x1c-byte entries { name, init, 0, enter, ?, tick,
 *    flags } (gridtest ... CommPan, then 0), copied by name (0x47efb0) into the loaded menus: 0x30
 *    bytes each at 0x68c870 (count 0x68db30), +0x08 enter, +0x10 tick, +0x14 the name
 *    (data/menus/<name>.mnu), word +0x18 the menu's first widget, word +0x1a the focused one's
 *    offset from it (0x64: none). The shown menu is at 0x72939c. The front end's loop (0x49291f)
 *    calls the tick each frame with eax = edx = the menu; its return value is an action code: 5 =
 *    the focused button's next menu (its nextmenu=), 4..11 a jump table at 0x492788.
 *  - Widgets: 0x118 bytes each from 0x68db34 (+0x00 its kind, 0 ends the list; +0x08 flags, bit
 *    0 greyed; +0x18 its codelink string; +0x48 its key handler, called with eax = the widget,
 *    edx = the menu, ebx = the key, 0xd Enter, returning an action code; +0x84 a button's click
 *    function). 0x47ee80(menu, name) finds a widget by a word of its codelink. A button pressed
 *    the game's own way: the focus on it, then its key handler with Enter (0x490d60 does that for
 *    a key press).
 *  - IPX screen (ipx.mnu; enter 0x47daa0, tick 0x47da20): creategame 0x47d240 asks for the game's
 *    name (into the player name, 0x7c4b30) and opens Host Game (0x47c4f0: topology 0x82651c,
 *    netcode 0x7c4d40), whose Ok (0x47ca10) opens the session: 0x4f1a30(eax = the name, edx = 1),
 *    then code 5 (nextmenu=mainmult). The game list: [0x68c638] -> a 16-bit count, then 64-byte
 *    entries from +4 (the name first, the session's address at +0x2c); its selection at
 *    [0x68c620] + 0x68; the tick refreshes it every 0x500 ticks (0x47c2c0([0x68c620])).
 *    joingame 0x47cf40: 0x4f1c50(eax -> a copy of the entry's 20-byte address), then code 5.
 */
#define _GNU_SOURCE
#include "rt.h"
#include "cpu.h"
#include <string.h>
#include <strings.h>
#include <stdlib.h>
#include <time.h>
#include <stdio.h>
#include <pthread.h>
#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#endif

#define CUR_MENU     0x72939cu
#define MENU_TABLE   0x68c870u
#define MENU_COUNT   0x68db30u
#define MENU_SIZE    0x30u
#define WIDGETS      0x68db34u
#define WIDGET_SIZE  0x118u
#define FIND_WIDGET  0x47ee80u
#define PLAYER_NAME  0x7c4b30u     /* settings block +0xf2c: the player's name, also the hosted game's */
#define OPEN_SESSION 0x4f1a30u
#define JOIN_SESSION 0x4f1c50u
#define GAME_LIST    0x68c638u
#define LIST_STATE   0x68c620u
#define LIST_REFRESH 0x47c2c0u
#define TOPOLOGY     0x82651cu
#define NETCODE      0x7c4d40u
#define READY_FLAG   0x7c4d3cu     /* settings +0x1138: Race Now in the lobby: a client's ready, the host's start */
#define ALL_READY    0x4ea890u     /* the host's check: 2 or more players, every other one ready */
#define PLAYER_COUNT 0x826568u     /* players in the session (16 bits) */

void call_indirect(CPU *c, uint32_t t);
static double now_ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static int valid(uint32_t a, uint32_t n) { return a >= 0x400000u && a < GUEST_SIZE - n; }

static const char *gstr(uint32_t s, char *out, int n) {
    out[0] = 0;
    if (!valid(s, (uint32_t)n)) return out;
    int i = 0;
    for (; i < n - 1; i++) { uint8_t ch = RD8(s + (uint32_t)i); if (ch < 32 || ch > 126) break; out[i] = (char)ch; }
    out[i] = 0;
    return out;
}
static const char *menu_name(uint32_t m) {
    static char name[16];
    name[0] = 0;
    if (!valid(m, 0x30)) return name;
    return gstr(RD32(m + 0x14), name, sizeof name);
}
/* the shown menu's name ("setup", "connect", "ipx", "mainmult", "pause" in a race, ...), or "" */
const char *auto_menu(void) { return menu_name(RD32(CUR_MENU)); }

/* a short string in guest memory (for calls that take a name); a few slots, reused */
static uint32_t scratch_str(const char *s) {
    static uint32_t buf[4]; static int k;
    int i = k++ & 3;
    if (!buf[i]) buf[i] = galloc(64);
    snprintf((char *)(G + buf[i]), 64, "%s", s);
    return buf[i];
}
/* a game function, Watcom style (eax, edx, ebx, ecx), from inside the game's own call chain */
static uint32_t gcall(CPU *c, uint32_t fn, uint32_t eax, uint32_t edx, uint32_t ebx, uint32_t ecx) {
    uint32_t save[8]; memcpy(save, c->r, sizeof save);
    uint32_t fl[5] = { c->cf, c->zf, c->sf, c->of, c->pf };
    c->r[EAX] = eax; c->r[EDX] = edx; c->r[EBX] = ebx; c->r[ECX] = ecx;
    PUSH32(RET_SENTINEL);
    call_indirect(c, fn);
    uint32_t ret = c->r[EAX];
    memcpy(c->r, save, sizeof save);
    c->cf = fl[0]; c->zf = fl[1]; c->sf = fl[2]; c->of = fl[3]; c->pf = fl[4];
    return ret;
}
/* the same with stack arguments after the registers (pushed last first; the callee pops them) */
static uint32_t gcall_stack(CPU *c, uint32_t fn, uint32_t eax, uint32_t edx, uint32_t ebx, uint32_t ecx, int n, const uint32_t *st) {
    uint32_t save[8]; memcpy(save, c->r, sizeof save);
    uint32_t fl[5] = { c->cf, c->zf, c->sf, c->of, c->pf };
    c->r[EAX] = eax; c->r[EDX] = edx; c->r[EBX] = ebx; c->r[ECX] = ecx;
    for (int i = n - 1; i >= 0; i--) PUSH32(st[i]);
    PUSH32(RET_SENTINEL);
    call_indirect(c, fn);
    uint32_t ret = c->r[EAX];
    memcpy(c->r, save, sizeof save);
    c->cf = fl[0]; c->zf = fl[1]; c->sf = fl[2]; c->of = fl[3]; c->pf = fl[4];
    return ret;
}
static uint32_t widget_at(uint32_t menu, int k) { return WIDGETS + WIDGET_SIZE * (uint32_t)((int16_t)RD16(menu + 0x18) + k); }
/* the focus on a widget (as the arrow keys put it there) */
static void focus(uint32_t menu, uint32_t w) {
    int idx = (int)((w - WIDGETS) / WIDGET_SIZE);
    WR16(menu + 0x1a, (uint16_t)(idx - (int16_t)RD16(menu + 0x18)));
}
/* a button pressed the game's own way: the focus on it, then its key handler with Enter;
 * returns the action code for the loop, or -1 when the menu has no such button */
static int64_t press(CPU *c, uint32_t menu, const char *codelink) {
    uint32_t w = gcall(c, FIND_WIDGET, menu, scratch_str(codelink), 0, 0);
    if (!w) return -1;
    focus(menu, w);
    uint32_t h = RD32(w + 0x48);
    if (!valid(h, 1)) return -1;
    return gcall(c, h, w, menu, 0xd, 0);
}

/* RT_AUTO_TRACE=1: a menu and its widgets, once each time it is shown */
static void trace_menu(uint32_t menu) {
    char nm[16], cl[48];
    rt_log("auto: trace: menu %s at %#x: enter %#x tick %#x, widgets from %d, focus %d", menu_name(menu), menu, RD32(menu + 8), RD32(menu + 0x10),
           (int16_t)RD16(menu + 0x18), (int16_t)RD16(menu + 0x1a));
    (void)nm;
    uint32_t tab = RD32(menu + 0x2c);                                /* the menu's handlers: 0x1c each, +4 0 ends */
    for (int k = 0; valid(tab, 0x400) && k < 30 && RD32(tab + 0x1cu * (uint32_t)k + 4); k++) {
        uint32_t e = tab + 0x1cu * (uint32_t)k;
        rt_log("auto: trace:   handler %d: %08x %08x(%s) %08x %08x %08x %08x %08x", k, RD32(e), RD32(e + 4), gstr(RD32(e + 4), cl, sizeof cl), RD32(e + 8), RD32(e + 12), RD32(e + 16), RD32(e + 20), RD32(e + 24));
    }
    if (!strcmp(menu_name(menu), "mainmult")) {                     /* the race settings and car lists, as the lobby has them */
        static const struct { const char *n; uint32_t a; } V[] = { {"multrace",0x68c810u}, {"racetype",0x7c4bf4u}, {"track",0x7c4ce4u}, {"laps",0x7c4ce8u}, {"lapcount",0x7c4cecu},
            {"dir",0x7c4cf0u}, {"mirror",0x7c4cf4u}, {"night",0x7c4cf8u}, {"weather",0x7c4cfcu}, {"cls",0x7c4d38u}, {"opp",0x7c4d00u}, {"skill",0x7c4d10u}, {"opcar",0x7c4d04u},
            {"traffic",0x7c4d0cu}, {"brake",0x7c4cb4u}, {"coll",0x7c4cb8u}, {"trac",0x7c4cbcu}, {"damage",0x7c4cc0u}, {"cop",0x7c4cc4u}, {"car",0x7c4b40u}, {"trans",0x7c4b48u}, {"conv",0x7c4b4cu} };
        char line[600]; int n = 0;
        for (unsigned i = 0; i < sizeof V / sizeof V[0]; i++) n += snprintf(line + n, sizeof line - (size_t)n, " %s=%d", V[i].n, (int32_t)RD32(V[i].a));
        rt_log("auto: trace: settings%s", line);
        for (int l = 0; l < 2; l++) {
            uint32_t a = l ? 0x68a022u : 0x689fc0u; n = 0;
            for (int i = 0; i < 48; i++) n += snprintf(line + n, sizeof line - (size_t)n, " %u", RD16(a + 2u * (uint32_t)i));
            rt_log("auto: trace: %s list%s", l ? "opcars" : "cars", line);
        }
        for (int i = 0; i < (int)RD32(0x68a090u) && i < 24; i++) {     /* the car table's records (0x4734f0) */
            uint32_t r = RD32(0x68a094u + 4u * (uint32_t)i); n = 0;
            if (!valid(r, 0x400)) continue;
            for (uint32_t o = 0; o < 0x60; o++) { uint8_t ch = RD8(r + o); n += snprintf(line + n, sizeof line - (size_t)n, "%c", ch >= 32 && ch < 127 ? ch : '.'); }
            rt_log("auto: trace: car record %d at %#x: %.4s serial %u flags %#x: %s", i, r, (const char *)(G + r + 0x110), RD32(r + 0x31c), RD32(r + 0x378), line);
        }
    }
    static int raw_done;
    if (!raw_done++) for (int k = 0; k < 4; k++) {               /* the layout, once */
        uint32_t w = widget_at(menu, k); char line[1200]; int n = 0;
        for (uint32_t o = 0; o < WIDGET_SIZE; o += 4) n += snprintf(line + n, sizeof line - (size_t)n, "%s%08x", o % 32 ? " " : " |", RD32(w + o));
        rt_log("auto: trace: raw %d:%s", k, line);
    }
    for (int k = 0; k < 60; k++) {
        uint32_t w = widget_at(menu, k);
        if (!valid(w, WIDGET_SIZE) || !RD32(w) || RD32(w) > 0x40) break;
        gstr(RD32(w + 0x18), cl, sizeof cl);
        rt_log("auto: trace:   %2d kind %#x flags %#x codelink \"%s\" key %#x click %#x", k, RD32(w), RD32(w + 8), cl, RD32(w + 0x48), RD32(w + 0x84));
    }
}

/* ---------------------------------------------------------------- reporting */
enum { AUTO_OFF = 0, AUTO_MENUS = 1, AUTO_CREATED = 2, AUTO_JOINED = 3, AUTO_READY = 4, AUTO_RACING = 5, AUTO_LOBBY = 6, AUTO_RESULTS = 7, AUTO_FAILED = 9 };
static int state;
static int run;
static void report(int s) {
    if (s == state) return;
    state = s;
    rt_log("auto: state %d", s);
#ifdef __EMSCRIPTEN__
    MAIN_THREAD_ASYNC_EM_ASM({ if (Module.onAuto) Module.onAuto($0, $1); }, s, run);
#endif
}

/* ---------------------------------------------------------------- the race spec
 * "key=value,..." from the page: game= the session's name, name= the player's; the host's race
 * settings go into the settings block (0x7c3c04) as the Location screen sets them. */
static char race_spec[256];
static int spec_int(const char *key, int *out) {
    size_t n = strlen(key);
    for (const char *p = race_spec; p && *p; p = strchr(p, ',') ? strchr(p, ',') + 1 : NULL)
        if (!strncmp(p, key, n) && p[n] == '=') { *out = atoi(p + n + 1); return 1; }
    return 0;
}
static const struct { const char *key; uint32_t addr; int lo, hi; } SPEC[] = {
    { "type", 0x68c810u, 0, 1 },          /* the lobby's race type: 0 Single Race, 1 Hot Pursuit (2..7 Knockout, Tournament) */
    { "track", 0x7c4ce4u, 0, 18 },        /* 0 Celtic Ruins ... 18 Empire City */
    { "laps", 0x7c4ce8u, 0, 2 },          /* an index: 2, 4, 8 laps (the spec gives the count) */
    { "back", 0x7c4cf0u, 0, 1 }, { "mirror", 0x7c4cf4u, 0, 1 }, { "night", 0x7c4cf8u, 0, 1 }, { "weather", 0x7c4cfcu, 0, 1 },
    { "cls", 0x7c4d38u, 0, 4 },           /* class limit: AAA, AA, A, B, unlimited */
    { "opp", 0x7c4d00u, 0, 7 },           /* AI opponents: none .. six, 7 a full grid */
    { "skill", 0x7c4d10u, 0, 2 },         /* Amateur, Pro, Champion */
    { "traffic", 0x7c4d0cu, 0, 1 },
    { "abrake", 0x7c4cb4u, 0, 1 }, { "acoll", 0x7c4cb8u, 0, 1 }, { "atrac", 0x7c4cbcu, 0, 1 }, { "acop", 0x7c4cc4u, 0, 1 },
    { "damage", 0x7c4cc0u, 0, 3 },        /* On, Visual Only, Physics Only, Off */
};
/* What the room picks is raced whatever the player's save has won (game.c unlock_all keeps it all
 * unlocked, unless the start page's setting is off: RT_LOCKED=1). The tracks the lobby offers (its
 * list's flags at 0x5b4742) are the save's: 0..6 always, 7..18 when their bit is set in 0x7c4810
 * (settings +0xc0c; 0x493a74 sets the flags from it each time, and 0x47f0e0 moves the track off a
 * locked one). The bonus cars: the bits in 0x7c480c (game.c). So the host's room track, and a
 * player's bonus car, get their bit for the start, and the save's values are put back once the
 * race runs (restore_unlocks): the player's own unlocks don't change. */
#define TRACKS_UNLOCKED 0x7c4810u
#define BONUS_CARS 0x7c480cu
static uint32_t tracks_saved, cars_saved; static int unlocks_changed;
static void lend_unlock(uint32_t addr, uint32_t bits) {
    if ((RD32(addr) & bits) == bits) return;
    if (!unlocks_changed) { tracks_saved = RD32(TRACKS_UNLOCKED); cars_saved = RD32(BONUS_CARS); unlocks_changed = 1; }
    WR32(addr, RD32(addr) | bits);
    rt_log("auto: %s offered for this race (not won in this save)", addr == BONUS_CARS ? "the bonus cars" : "the room's track");
}
static void restore_unlocks(void) {
    if (!unlocks_changed) return;
    WR32(TRACKS_UNLOCKED, tracks_saved); WR32(BONUS_CARS, cars_saved); unlocks_changed = 0;
    rt_log("auto: the save's tracks and bonus cars back (%#x, %#x)", tracks_saved, cars_saved);
}
static void apply_spec(void) {
    char w[300]; int k = 0, tr;
    if (spec_int("track", &tr) && tr >= 7 && tr <= 18) lend_unlock(TRACKS_UNLOCKED, 1u << tr);
    for (unsigned i = 0; i < sizeof SPEC / sizeof SPEC[0]; i++) {
        int v;
        if (!spec_int(SPEC[i].key, &v)) continue;
        if (!strcmp(SPEC[i].key, "laps")) v = v >= 8 ? 2 : v >= 4 ? 1 : 0;
        if (v < SPEC[i].lo || v > SPEC[i].hi) continue;
        if (RD32(SPEC[i].addr) != (uint32_t)v) { WR32(SPEC[i].addr, (uint32_t)v); k += snprintf(w + k, sizeof w - (size_t)k, " %s=%d", SPEC[i].key, v); }
    }
    if (k) rt_log("auto: host: race%s", w);
}

/* this player's own car and gearbox (car=folder code, trans=0 manual / 1 automatic), as the car
 * screen sets them: player 1's car 0x7c4b40 is an index into the car table (0x4734f0: records
 * cached at 0x68a094, count 0x68a090; the folder name at +0x110), gearbox 0x7c4b48 */
#define CAR_COUNT    0x68a090u
#define CAR_RECORDS  0x68a094u
#define MY_CAR       0x7c4b40u
#define MY_TRANS     0x7c4b48u
static int car_index(const char *code) {
    int n = (int)RD32(CAR_COUNT);
    for (int i = 0; i < n && i < 50; i++) {
        uint32_t r = RD32(CAR_RECORDS + 4u * (uint32_t)i);
        if (valid(r, 0x200) && !strncasecmp((char *)(G + r + 0x110), code, 4) && !RD8(r + 0x114)) return i;
    }
    return -1;
}
#define MY_PAINT     0x7c4b50u     /* player 1's paint, H S B T (what the network sends; 0x4c1a50 sets it) */
#define CAR_COLOUR   0x473250u     /* (car, colour, 0, &H; &S, &B, &T on the stack): one of the car's colours */
static void apply_me(CPU *c) {
    char w[80] = ""; int k = 0, v;
    const char *p = strstr(race_spec, "car=");
    if (p && (p == race_spec || p[-1] == ',')) {
        char code[8] = ""; int i = 0; p += 4;
        while (i < 4 && p[i] && p[i] != ',') { code[i] = p[i]; i++; }
        code[i] = 0;
        int idx = car_index(code);
        if (idx >= 0) lend_unlock(BONUS_CARS, 0x3f);   /* (only when the save hasn't them all) */
        if (idx >= 0 && RD32(MY_CAR) != (uint32_t)idx) { WR32(MY_CAR, (uint32_t)idx); k += snprintf(w + k, sizeof w - (size_t)k, " car=%s (%d)", code, idx); }
        else if (idx < 0) rt_log("auto: no car %s in the game", code);
    }
    static int painted = -1;
    uint32_t rec = RD32(CAR_RECORDS + 4u * RD32(MY_CAR));             /* its colours: count +0x32c, RGB + T from +0x330 (car.fce's, as RGB) */
    if (spec_int("color", &v) && v >= 0 && valid(rec, 0x400) && v < (int)RD32(rec + 0x32c) && (k || painted != v)) {
        const uint32_t st[3] = { MY_PAINT + 1, MY_PAINT + 2, MY_PAINT + 3 };
        uint32_t ok = gcall_stack(c, CAR_COLOUR, RD32(MY_CAR), (uint32_t)v, 0, MY_PAINT, 3, st);
        painted = v;
        k += snprintf(w + k, sizeof w - (size_t)k, " colour=%d (%02x %02x %02x %02x%s)", v, RD8(MY_PAINT), RD8(MY_PAINT + 1), RD8(MY_PAINT + 2), RD8(MY_PAINT + 3), ok == 0xffffffffu ? ", not the car's" : "");
    }
    if (spec_int("trans", &v) && (v == 0 || v == 1) && RD32(MY_TRANS) != (uint32_t)v) { WR32(MY_TRANS, (uint32_t)v); k += snprintf(w + k, sizeof w - (size_t)k, " gearbox=%s", v ? "automatic" : "manual"); }
    if (k) rt_log("auto: me%s", w);
}

/* ---------------------------------------------------------------- the results
 * On the results screen, from the race's car records (0x661a88, 8 pointers; found in a race with
 * two players and two AI cars, every car finished): +0x1dc the car's folder code, +0x1ec the
 * human's number (-1 the AI), +0x22c laps, +0x230 their total time, +0x238 each lap's time (1/64
 * s), +0x2a4 the place (1..8, the AI counted), +0x2ac 3 when finished. The players' names: the
 * session's records, 0x3c bytes each from 0x8215a4 (+4 the name; the player whose number word
 * 0x82656c + 2 * record holds). Only the humans go to the page (Module.onRaceResults), in the
 * game's order, as NFS3 Web's do. */
#define CAR_TABLE     0x661a88u
#define NET_PLAYERS   0x8215a4u
#define NET_PLAYER_SZ 0x3cu
#define NET_SLOT_OF   0x82656cu
static char results_json[1200];
static void results(void) {
    struct { int place, done, laps; uint32_t time, best; char name[16], car[5]; } r[8];
    int n = 0, me = -1;
    uint32_t laps_all = RD32(0x7c4cecu);
    for (int k = 0; k < 8; k++) {
        uint32_t p = RD32(CAR_TABLE + 4u * (uint32_t)k);
        if (!valid(p, 0xad4)) break;
        int h = (int32_t)RD32(p + 0x1ec);
        if (h < 0 || h > 7) continue;
        if (!(RD32(p + 0x1f8) & 0x200)) me = h;
        r[n].place = (int)RD32(p + 0x2a4); r[n].done = RD32(p + 0x2ac) == 3; r[n].laps = (int)RD32(p + 0x22c);
        r[n].time = RD32(p + 0x230); r[n].best = 0;
        for (int i = 0; i < r[n].laps && i < 16; i++) { uint32_t lt = RD32(p + 0x238 + 4u * (uint32_t)i); if (lt && (!r[n].best || lt < r[n].best)) r[n].best = lt; }
        memcpy(r[n].car, G + p + 0x1dc, 4); r[n].car[4] = 0;
        for (int i = 0; i < 4; i++) { char ch = r[n].car[i]; r[n].car[i] = ch >= 'A' && ch <= 'Z' ? (char)(ch + 32) : (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') ? ch : '?'; }
        r[n].name[0] = 0;
        for (int sl = 0; sl < 8; sl++) if ((int16_t)RD16(NET_SLOT_OF + 2u * (uint32_t)sl) == h) {
            int j = 0; for (; j < 12; j++) { uint8_t ch = RD8(NET_PLAYERS + NET_PLAYER_SZ * (uint32_t)sl + 4 + (uint32_t)j); if (!ch) break; r[n].name[j] = ch < 32 || ch > 126 || ch == '"' || ch == '\\' ? '?' : (char)ch; }
            r[n].name[j] = 0; break;
        }
        n++;
    }
    for (int i = 0; i < n; i++) for (int j = i + 1; j < n; j++) {   /* the game's places; not finished after */
        int pi = r[i].done ? r[i].place : 99, pj = r[j].done ? r[j].place : 99;
        if (pj < pi || (pj == pi && r[j].laps > r[i].laps)) { __typeof__(r[0]) x = r[i]; r[i] = r[j]; r[j] = x; }
    }
    int k = snprintf(results_json, sizeof results_json, "{\"me\":%d,\"laps\":%u,\"track\":%u,\"players\":[", me < 0 ? 0 : me, laps_all, RD32(0x7c4ce4u));
    for (int i = 0; i < n && k < (int)sizeof results_json - 160; i++)
        k += snprintf(results_json + k, sizeof results_json - (size_t)k, "%s{\"place\":%d,\"name\":\"%s\",\"car\":\"%s\",\"done\":%d,\"laps\":%d,\"time\":%u,\"best\":%u}",
                      i ? "," : "", r[i].place, r[i].name, r[i].car, r[i].done, r[i].laps, r[i].time, r[i].best);
    snprintf(results_json + k, sizeof results_json - (size_t)k, "]}");
    rt_log("auto: results %s", results_json);
#ifdef __EMSCRIPTEN__
    MAIN_THREAD_ASYNC_EM_ASM({ if (Module.onRaceResults) Module.onRaceResults(UTF8ToString($0), $1); }, results_json, run);
#endif
}

/* ---------------------------------------------------------------- the walk */
static int role;                                  /* 0 not yet, -1 off, 1 host, 2 client, 3 leaving the last race's game */
static char in_game[24]; static int in_game_host;   /* the game (session) this one is in: its name, hosting it */
static int seats = 2, go_players, raced;
static double go_after;
static char again[256];
static char game_name[24], player_name[16];
static char step_menu[16]; static double menu_since; static int tries;
static double next_try;

static uint32_t step(CPU *c, uint32_t menu) {
    const char *m = menu_name(menu);
    double t = now_ms();
    if (strcmp(m, step_menu)) { snprintf(step_menu, sizeof step_menu, "%s", m); menu_since = t; tries = 0; next_try = t + 500; }
    if (t < next_try) return 0;
    if (!RD8(PLAYER_NAME)) {                                         /* Connect Players asks for one first */
        snprintf((char *)(G + PLAYER_NAME), 11, "%s", player_name[0] ? player_name : "Racer");
        rt_log("auto: player name %s", (char *)(G + PLAYER_NAME));
    }
    /* in a game's lobby or results screen that isn't the next race's (another host, another game
     * name, or this player isn't in it): out of it the way the lobby's Back does once its
     * "Disconnect?" box says Ok (0x47d2f0, 0x47ceb0): action 3, back to the IPX screen */
    int lobby = !strcmp(m, "mainmult") || !strcmp(m, "postgame");
    int wrong = role == 3 || (role == 1 && !in_game_host) || (role == 2 && in_game_host) || (game_name[0] && in_game[0] && strcmp(in_game, game_name));
    if (lobby && wrong) {
        if (tries++ >= 3) { rt_log("auto: couldn't leave the old game"); report(AUTO_FAILED); role = -1; return 0; }
        next_try = t + 2000;
        rt_log("auto: leave the game \"%s\" (%s)", in_game, role == 3 ? "not in the next race" : role == 1 ? "I host the next race" : role == 2 && in_game_host ? "another player hosts" : "the next race's game has its own name");
        in_game[0] = 0;
        return 3;
    }
    if (role == 3) { rt_log("auto: out of the old game, on %s", m); role = -1; report(AUTO_LOBBY); return 0; }
    /* the game's lobby, or the results screen of a race in the same game: its Race Again is the
     * same button (a client's ready, the host's start once all are ready); the host's new
     * settings go out at the start as from the lobby */
    if (!strcmp(m, "mainmult") || (!strcmp(m, "postgame") && (int16_t)RD16(PLAYER_COUNT) >= 2)) {
        if (state < AUTO_CREATED) report(role == 1 ? AUTO_CREATED : AUTO_JOINED);
        next_try = t + 1000;
        apply_me(c);
        if (role == 2) {                                             /* client: ready (Race Now toggles it) */
            if (!RD32(READY_FLAG) && t - menu_since > 1500) { int64_t code = press(c, menu, "racenow"); rt_log("auto: client: ready -> %d (flag %u)", (int)code, RD32(READY_FLAG)); }
            if (RD32(READY_FLAG)) report(AUTO_READY);
            return 0;
        }
        if (role == 1) apply_spec();                                 /* the race, while the others join (the lobby's tick takes it in) */
        if (role == 1 && go_players && !RD32(READY_FLAG) && t - menu_since > 1500) {   /* host: start once the page says so and all are ready */
            int n = (int16_t)RD16(PLAYER_COUNT);
            if (n >= go_players && gcall(c, ALL_READY, 0, 0, 0, 0)) {
                int64_t code = press(c, menu, "racenow");
                rt_log("auto: host: start, %d players -> %d (flag %u)", n, (int)code, RD32(READY_FLAG));
            }
        }
        return 0;
    }
    if (!strcmp(m, "ipx") && role == 1) {                            /* host: open the session */
        if (tries++ >= 3) { rt_log("auto: couldn't create the game"); report(AUTO_FAILED); role = -1; return 0; }
        WR32(TOPOLOGY, 1);                                           /* the Host Game dialog's defaults, */
        WR32(NETCODE, getenv("RT_AUTO_NETCODE") ? (uint32_t)atoi(getenv("RT_AUTO_NETCODE")) : 1u);   /* but Positional Updates */
        rt_log("auto: host: topology %u netcode %u", RD32(TOPOLOGY), RD32(NETCODE));
        uint32_t name = game_name[0] ? scratch_str(game_name) : PLAYER_NAME;
        uint32_t w = gcall(c, FIND_WIDGET, menu, scratch_str("creategame"), 0, 0);
        uint32_t ok = gcall(c, OPEN_SESSION, name, 1, 0, 0);
        rt_log("auto: host: create game \"%s\" -> %u", (char *)(G + name), ok);
        if (ok) { snprintf(in_game, sizeof in_game, "%s", (char *)(G + name)); in_game_host = 1; }
        next_try = t + 3000;
        if (!ok || !w) return 0;
        focus(menu, w);
        return 5;                                                    /* creategame's nextmenu: mainmult */
    }
    if (!strcmp(m, "ipx") && role == 2) {                            /* client: find the host's session */
        if (t - menu_since > 60000) { rt_log("auto: no game to join"); report(AUTO_FAILED); role = -1; return 0; }
        uint32_t ls = RD32(LIST_STATE);
        if (valid(ls, 0x100)) gcall(c, LIST_REFRESH, ls, 0, 0, 0);
        uint32_t list = RD32(GAME_LIST);
        int n = valid(list, 4) ? (int16_t)RD16(list) : 0;
        uint32_t e = 0;
        char nm[24];
        for (int i = 0; i < n && i < 20; i++) {
            uint32_t entry = list + 4 + 64u * (uint32_t)i;
            gstr(entry, nm, sizeof nm);
            rt_log("auto: client: listed %d \"%s\"", i, nm);
            if (!game_name[0] || !strcmp(nm, game_name)) { e = entry; if (valid(ls, 0x100)) WR32(ls + 0x68, (uint32_t)i); break; }
        }
        if (!e) { next_try = now_ms() + 1000; return 0; }
        if (tries++ >= 3) { rt_log("auto: couldn't join"); report(AUTO_FAILED); role = -1; return 0; }
        uint32_t addr = galloc(32);
        memcpy(G + addr, G + e + 0x2c, 20);
        uint32_t ok = gcall(c, JOIN_SESSION, addr, 0, 0, 0);
        rt_log("auto: client: join \"%s\" (%d listed) -> %u", nm, n, ok);
        if (ok) { snprintf(in_game, sizeof in_game, "%s", nm); in_game_host = 0; }
        next_try = t + 3000;
        uint32_t w = gcall(c, FIND_WIDGET, menu, scratch_str("joingame"), 0, 0);
        if (!ok || !w) return 0;
        focus(menu, w);
        return 5;
    }
    if (tries++ >= 3) return 0;
    next_try = t + 2000;
    const char *button = !strcmp(m, "setup") ? "SETUP_CONNECTPLAYERS" : !strcmp(m, "connect") ? "ipx" : !strcmp(m, "loadsave") ? "CANCEL_LOAD_OPTIONS" : NULL;
    if (button) {
        int64_t code = press(c, menu, button);
        rt_log("auto: pressed %s on %s -> %d", button, m, (int)code);
        if (code >= 0) return (uint32_t)code;
    }
    return 0;
}

/* the autopilot's tick, on the shown menu: the menu's own tick first, then the step */
#define HOOKS 32
static struct { uint32_t menu, orig; } hooks[HOOKS]; static int nhooks;
static uint32_t hook_thunk;
static uint32_t orig_tick(uint32_t menu) { for (int i = 0; i < nhooks; i++) if (hooks[i].menu == menu) return hooks[i].orig; return 0; }
/* RT_AUTO_TEXTS=file (tests): the game's texts by id (0x530080), as the menus' kEnum ids and the
 * option lists use them; game data, so only into build/ */
static void dump_texts(CPU *c) {
    static int done;
    const char *f = getenv("RT_AUTO_TEXTS");
    if (done || !f) return;
    done = 1;
    FILE *o = fopen(f, "w");
    if (!o) return;
    char t[200];
    for (uint32_t id = 0; id < 3000; id++) {
        uint32_t sp = gcall(c, 0x530080u, id, 0, 0, 0);
        if (valid(sp, 4) && RD8(sp)) fprintf(o, "%u\t%s\n", id, gstr(sp, t, sizeof t));
    }
    fclose(o);
    rt_log("auto: texts in %s", f);
}
static uint32_t hook_tick(CPU *c, const uint32_t *a) {
    (void)a;
    dump_texts(c);
    uint32_t menu = c->r[EAX], orig = orig_tick(menu);
    uint32_t code = orig ? gcall(c, orig, menu, menu, c->r[EBX], c->r[ECX]) : 0;
    if (code || role <= 0) return code;
    return step(c, menu);
}
static void hook_menu(uint32_t menu) {
    if (!valid(menu, 0x30) || RD32(menu + 0x10) == hook_thunk) return;
    if (!hook_thunk) hook_thunk = thunk_new("autopilot_tick", hook_tick, 0);
    int known = 0;
    for (int i = 0; i < nhooks; i++) if (hooks[i].menu == menu) { hooks[i].orig = RD32(menu + 0x10); known = 1; }
    if (!known && nhooks < HOOKS) { hooks[nhooks].menu = menu; hooks[nhooks].orig = RD32(menu + 0x10); nhooks++; }
    WR32(menu + 0x10, hook_thunk);
}
static void unhook_all(void) {
    for (int i = 0; i < nhooks; i++) if (RD32(hooks[i].menu + 0x10) == hook_thunk) WR32(hooks[i].menu + 0x10, hooks[i].orig);
    nhooks = 0;
}

static void begin(int r, int n, const char *race, int rn) {
    role = r; seats = n < 2 ? 2 : n; step_menu[0] = 0; go_players = 0; raced = 0; run = rn; state = -1;
    game_name[0] = 0;
    snprintf(race_spec, sizeof race_spec, "%s", race ? race : "");
    const char *g = race ? strstr(race, "game=") : NULL;
    if (g) { int i = 0; g += 5; while (i < (int)sizeof game_name - 1 && g[i] && g[i] != ',') { game_name[i] = g[i]; i++; } game_name[i] = 0; }
    const char *pn = race ? strstr(race, "name=") : NULL;     /* the player's name (the page's), else RT_NAME */
    if (pn && (pn == race || pn[-1] == ',')) { int i = 0; pn += 5; while (i < 10 && pn[i] && pn[i] != ',') { player_name[i] = pn[i]; i++; } player_name[i] = 0; }
    else if (getenv("RT_NAME")) snprintf(player_name, 11, "%s", getenv("RT_NAME"));
    rt_log("auto: %s, %d players, race %s", r == 1 ? "host" : "client", seats, race && *race ? race : "(the game's)");
    report(AUTO_MENUS);
}

/* The page's calls come on the browser's thread while the game's thread walks the menus: each
 * becomes a command (the race copied in), and autopilot_frame() carries them out in order on the
 * game's thread, so the walk's state is only ever touched there (as NFS3 Web's). */
enum { CMD_START = 1, CMD_GO, CMD_LEAVE, CMD_STOP };
typedef struct { int kind, r, n, run; char race[256]; } AutoCmd;
#define NCMD 8
static AutoCmd cmds[NCMD];
static unsigned cmd_in, cmd_out;
static pthread_mutex_t cmd_mu = PTHREAD_MUTEX_INITIALIZER;
static void cmd_put(int kind, int r, int n, const char *race, int rn) {
    pthread_mutex_lock(&cmd_mu);
    if (cmd_in - cmd_out < NCMD) {
        AutoCmd *c = &cmds[cmd_in++ % NCMD];
        c->kind = kind; c->r = r; c->n = n; c->run = rn; snprintf(c->race, sizeof c->race, "%s", race ? race : "");
    } else rt_log("auto: too many commands, one dropped");
    pthread_mutex_unlock(&cmd_mu);
}
static void do_leave(void);
static void cmd_run(void) {
    for (;;) {
        AutoCmd c;
        pthread_mutex_lock(&cmd_mu);
        int any = cmd_out != cmd_in;
        if (any) c = cmds[cmd_out++ % NCMD];
        pthread_mutex_unlock(&cmd_mu);
        if (!any) return;
        if (c.kind == CMD_START) begin(c.r, c.n, c.race, c.run);
        else if (c.kind == CMD_GO && role == 1) go_players = c.n < 2 ? 2 : c.n;
        else if (c.kind == CMD_LEAVE) do_leave();
        else if (c.kind == CMD_STOP) { if (role > 0) rt_log("auto: stopped"); role = -1; restore_unlocks(); report(AUTO_OFF); }
    }
}

/* every frame (game_frame, on the game's thread): watch the menus, hook the shown one */
void autopilot_frame(void) {
    cmd_run();
    static int trace = -1;
    if (trace < 0) trace = getenv("RT_AUTO_TRACE") && atoi(getenv("RT_AUTO_TRACE"));
    static char last[16] = "?";
    uint32_t cur = RD32(CUR_MENU);
    const char *m = menu_name(cur);
    if (strcmp(m, last)) {
        rt_log("auto: menu %s", m[0] ? m : "(none)"); snprintf(last, sizeof last, "%s", m);
        if (trace && m[0]) trace_menu(cur);
    }
    if (!role) {
        const char *e = getenv("RT_AUTO");
        role = -1;
        if (getenv("RT_AUTO_GO")) go_after = atof(getenv("RT_AUTO_GO"));
        if (getenv("RT_AUTO_AGAIN")) snprintf(again, sizeof again, "%s", getenv("RT_AUTO_AGAIN"));
        if (e && (!strcmp(e, "host") || !strcmp(e, "client")))
            begin(!strcmp(e, "host") ? 1 : 2, getenv("RT_AUTO_SEATS") ? atoi(getenv("RT_AUTO_SEATS")) : 2, getenv("RT_AUTO_RACE"), 1);
    }
    static double race_t;                                            /* the race's cars, once, 3 s in (tests) */
    if (!strcmp(m, "pause")) {
        if (!race_t) race_t = now_ms();
        else if (race_t > 0 && now_ms() - race_t > 3000) {
            race_t = -1;
            for (int k = 0; k < 8; k++) {
                uint32_t p = RD32(0x661a88u + 4u * (uint32_t)k);
                if (!valid(p, 0xad4)) break;
                if (!k) rt_log("auto: racing type=%u track=%u laps=%u back=%u mirror=%u night=%u weather=%u cls=%u opp=%u skill=%u traffic=%u damage=%u", RD32(0x7c4bf4u), RD32(0x7c4ce4u), RD32(0x7c4cecu), RD32(0x7c4cf0u), RD32(0x7c4cf4u), RD32(0x7c4cf8u), RD32(0x7c4cfcu), RD32(0x7c4d38u), RD32(0x7c4d00u), RD32(0x7c4d10u), RD32(0x7c4d0cu), RD32(0x7c4cc0u));
                rt_log("auto: car %d: slot %u code %.4s human %d kind %#x control %#x", k, RD32(p), (char *)(G + p + 0x1dc), (int32_t)RD32(p + 0x1ec), RD32(p + 0x1f8), RD32(p + 0x588));
            }
        }
    } else if (race_t < 0) race_t = 0;
    if (role <= 0) { if (nhooks) unhook_all(); return; }
    if (!m[0]) return;
    if (!strcmp(m, "pause")) { if (!raced) { raced = 1; unhook_all(); restore_unlocks(); report(AUTO_RACING); } return; }
    if (raced) {                                                     /* after the race */
        if (!strcmp(m, "postgame") && again[0] && state == AUTO_RESULTS && now_ms() - menu_since > 4000) {   /* natively: RT_AUTO_AGAIN=race, the next race */
            char race[256]; snprintf(race, sizeof race, "%s", again); again[0] = 0;
            rt_log("auto: again (RT_AUTO_AGAIN)");
            const char *as = getenv("RT_AUTO_AGAIN_AS");             /* host, client, or none: not in it */
            int r = as && !strcmp(as, "host") ? 1 : as && !strcmp(as, "client") ? 2 : as && !strcmp(as, "none") ? 3 : role;
            go_after = r == 1 ? 3000 : 0;
            if (r == 3) { do_leave(); return; }
            begin(r, seats, race, run + 1);
            return;
        }
        if (!strcmp(m, "postgame") && state != AUTO_RESULTS) {
            menu_since = now_ms();
            if (getenv("RT_AUTO_TRACE")) {                           /* (finding the results) */
                for (int k = 0; k < 8; k++) {
                    uint32_t p = RD32(0x661a88u + 4u * (uint32_t)k);
                    if (!valid(p, 0xad4)) break;
                    char line[900]; int n = 0;
                    for (uint32_t o = 0x1d0; o < 0x2c0; o += 4) n += snprintf(line + n, sizeof line - (size_t)n, "%s%x", o % 0x40 ? " " : " | ", RD32(p + o));
                    rt_log("auto: trace: car %d:%s", k, line);
                }
                for (uint32_t a = 0x821500u; a < 0x821800u; a += 0x40) {
                    char line[300]; int n = 0;
                    for (uint32_t o = 0; o < 0x40; o++) { uint8_t ch = RD8(a + o); n += snprintf(line + n, sizeof line - (size_t)n, "%c", ch >= 32 && ch < 127 ? ch : '.'); }
                    rt_log("auto: trace: players %#x %s", a, line);
                }
            }
            results();
            report(AUTO_RESULTS);
        }
        else if (!strcmp(m, "mainmult")) { report(AUTO_LOBBY); role = -1; rt_log("auto: back in the game's lobby, done"); }
        else if (strncmp(m, "ps", 2) && state == AUTO_RACING) { rt_log("auto: out of the race, on %s", m); report(AUTO_LOBBY); }
        return;
    }
    if (role == 1 && go_after > 0 && !go_players && (!strcmp(m, "mainmult") || !strcmp(m, "postgame")) && now_ms() - menu_since > go_after) { go_players = seats; rt_log("auto: go (RT_AUTO_GO), %d players", seats); }
    hook_menu(cur);
}

/* not in the next race: out of the last one's game (from its results screen) */
static void do_leave(void) {
    if (!in_game[0]) return;
    rt_log("auto: leave the last race's game"); role = 3; raced = 0; step_menu[0] = 0;
}

#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void rt_auto_start(int r, int n, const char *race, int rn) { cmd_put(CMD_START, r, n, race, rn); }
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void rt_auto_go(int players) { cmd_put(CMD_GO, 0, players, NULL, 0); }
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void rt_auto_leave(void) { cmd_put(CMD_LEAVE, 0, 0, NULL, 0); }
#ifdef __EMSCRIPTEN__
EMSCRIPTEN_KEEPALIVE
#endif
void rt_auto_stop(void) { cmd_put(CMD_STOP, 0, 0, NULL, 0); }
