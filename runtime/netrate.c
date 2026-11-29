/* Positional Updates rate (docs/widescreen-plan.md, P10). Online with Positional Updates every
 * machine drives its own car and sends where it is: 0x523b60, called by the race loop once per
 * 64 Hz step with the step number (0x853b34, also in eax), sends message 0x0e (step, player,
 * its car's state in 33 bytes by 0x524cb0: position +0x08, orientation +0x34, motion +0x14 and
 * +0x58; the host adds the AI cars, 33 bytes each) when (step & 7) == 7: 8 a second. A car in
 * state 3 (+0x2ac) on a client sends only when (step & 31) == 31. The receiver (0x4f68b0, and
 * the network car's control 0x418020 -> 0x5241c0) takes each packet's step and extrapolates
 * from it, so packets need no fixed spacing. We send 32 a second (decided after the P10
 * measurements: the worst position errors drop 20-60% for 2x the bytes; old builds mix fine).
 *   RT_POS_HZ=8|16    send on every 8th (the game's own rate) or 4th step instead
 * The extra sends run the original with the step it reads made (step & ~31) | 7: its 8-step
 * test passes and the 32-step one doesn't, so state 3 keeps its 2 a second. Nothing it calls
 * reads the step (the packet's stamp is eax, the real step). */
#include "hooks.h"

#define STEP 0x853b34u

static int pos_div(void) {
    static int div;
    if (!div) {
        const char *e = getenv("RT_POS_HZ"); int hz = e ? atoi(e) : 32;
        div = hz >= 32 ? 2 : hz >= 16 ? 4 : 8;
        if (div != 8) rt_log("net: Positional Updates %d a second", 64 / div);
    }
    return div;
}

void hook_pos_send(CPU *c) {
    uint32_t step = RD32(STEP), div = (uint32_t)pos_div();
    if (div == 8 || (step & 7) == 7 || (step & (div - 1)) != div - 1) { f_00523B60_orig(c); return; }
    WR32(STEP, (step & ~0x1fu) | 7);
    f_00523B60_orig(c);
    WR32(STEP, step);
}
