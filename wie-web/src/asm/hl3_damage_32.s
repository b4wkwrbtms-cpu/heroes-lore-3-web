    .syntax unified
    .thumb
    .text
@ A hit's damage in 32 bits, up to 1000000 (the cap at 0x4beac): the damage function (0x4bca0) adds it up in 32 bits,
@ the attacks (0x4de90 and 0x4e85c on) and the damage a monster takes (0x3863c) pass it on without cutting it to 16
@ bits, and the HP takes a twentieth of it (MONSTERS_X20).
@
@ The number over a monster is an s16 at +0xaa. Above 32767 it holds 32767, and the damage itself is kept in `big`,
@ one word for each monster: (its address ÷ 8) mod 64, which differs for 64 records in a row (344 bytes apart, 43 × 8).
@ The game's number drawing (0x1ff8) takes it from there when the number is 32767, and draws every digit (0x1e6c).
@
@ marker: entered from 0x3863c in place of `ldrh r0, [r0, #4]; adds r3, #0xaa` (r0 = sp, r3 = the monster).
marker:
    push {r1, r2}
    ldr r0, [r0, #4]
    lsrs r1, r3, #3
    lsls r1, r1, #26
    lsrs r1, r1, #24
    adr r2, big
    str r0, [r2, r1]
    adds r3, #0xaa
    pop {r1, r2}
    b clamp

@ value: entered from the number drawing (0x1ff8) in place of `movs rN, #0; ldrsh r3, [r6, rN]` (r6 = the number):
@ the number in r3, or the damage kept for it when the number is 32767.
value:
    movs r3, #0
    ldrsh r3, [r6, r3]
    push {r0, r1}
    ldr r0, =32767
    cmp r3, r0
    bne 1f
    subs r0, r6, #7
    subs r0, #0xa3              @ the monster: the number less 0xaa
    lsrs r0, r0, #3
    lsls r0, r0, #26
    lsrs r0, r0, #24
    adr r1, big
    ldr r3, [r1, r0]
1:
    pop {r0, r1}
    bx lr

@ drain: entered from the attack (0x4de90) in place of `lsls r1, r0, #16; asrs r1, r1, #16` before 0x4b978, which
@ works out what the hero gets back from the damage (r0) in 16 bits; drain_r7 the same in the other attack (0x4e85c
@ on), where the damage is in r7.
drain_r7:
    adds r0, r7, #0
drain:
    ldr r1, =32767
    cmp r0, r1
    bgt 1f
    adds r1, r0, #0
1:
    bx lr

clamp:
    push {r3}
    ldr r3, =32767
    cmp r0, r3
    ble 1f
    adds r0, r3, #0
1:
    pop {r3}
    bx lr
    .align 2
    .ltorg
big:
    .space 256
