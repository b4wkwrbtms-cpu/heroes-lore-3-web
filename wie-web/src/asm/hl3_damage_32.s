    .syntax unified
    .thumb
    .text
@ A hit's damage in 32 bits, up to 1000000 (the cap at 0x4beac): the damage function (0x4bca0) adds it up in 32 bits,
@ the attack (0x4de90) and the damage a monster takes (0x3863c) pass it on without cutting it to 16 bits, and the HP
@ takes a twentieth of it (MONSTERS_X20). Where the game still keeps it in 16 bits it stops at 32767:
@
@ marker: entered from 0x3863c in place of `ldrh r0, [r0, #4]; adds r3, #0xaa` (r0 = sp, r3 = the monster): the
@ damage number over the monster (s16 at +0xaa).
marker:
    ldr r0, [r0, #4]
    adds r3, #0xaa
    b clamp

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
