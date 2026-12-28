/* Hooks: lifted functions replaced by runtime C (runtime/hooks.txt, tools/lift.py --hooks).
 * f_<addr> calls hook_<name>(c) at the function's entry: the guest return address is at
 * [esp], stack arguments from [esp + 4] up, register arguments in c->r (Watcom: eax, edx, ebx,
 * ecx, then the stack; the callee pops with `ret N`). A hook either calls f_<addr>_orig(c),
 * which runs the original from that same state (and returns, popping what it pops), or does the
 * work itself and returns like the original would: same registers kept, the return address and
 * N bytes of arguments popped, a float result pushed on the x87 stack. */
#pragma once
#include "rt.h"

#define HOOK_ARG32(c, i)  RD32((c)->r[ESP] + 4 + 4 * (i))          /* i-th stack argument */
#define HOOK_ARGF(c, i)   RDF32((c)->r[ESP] + 4 + 4 * (i))

void f_00453F10_orig(CPU *c);
void f_0051A390_orig(CPU *c);
void f_0051A530_orig(CPU *c);
void f_00539F80_orig(CPU *c);
void f_004D0550_orig(CPU *c);
void f_004CE720_orig(CPU *c);
void f_004CF3C0_orig(CPU *c);
void f_004CEED0_orig(CPU *c);
void f_0052F670_orig(CPU *c);
void f_0052F810_orig(CPU *c);
void f_004D09B0_orig(CPU *c);
void f_004CE5E0_orig(CPU *c);
void f_005197D0_orig(CPU *c);
void f_00519890_orig(CPU *c);
void f_00519BC0_orig(CPU *c);
void f_00519C50_orig(CPU *c);
void f_00539E10_orig(CPU *c);
void f_004C1AE0_orig(CPU *c);
void f_004C2440_orig(CPU *c);
void f_00487810_orig(CPU *c);
void f_00523B60_orig(CPU *c);
void f_0054A790_orig(CPU *c);
