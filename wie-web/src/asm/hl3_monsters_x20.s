    .syntax unified
    .thumb
    .text
@ Monsters 20 times as strong (with their defences, tripled in the enemy tables):
@
@ attack: entered from the damage a monster deals (0x38518) in place of `lsls r1, r1, #24; str r2, [sp]`, with the
@ monster's attack in r2. Stores 20 times the attack instead, at most 20000 (the game keeps damage between 1 and 9999,
@ and works in 16 bits: 20000 and half again for a critical hit still fit).
attack:
    movs r3, #20
    muls r2, r3, r2
    ldr r3, =20000
    cmp r2, r3
    ble 1f
    adds r2, r3, #0
1:
    str r2, [sp]
    lsls r1, r1, #24
    bx lr

@ hp: entered from the damage a monster takes (0x3863c) in place of its call to 0x38620(monster, change), which adds
@ the change (s16) to the monster's HP. The damage reaches it in 32 bits (up to 1000000, see hl3_damage_32.s); it
@ passes on a twentieth of it, rounded at random in proportion (the game's rand(0, 19), 0x1bfa0), as if the monster had
@ 20 times its HP, and at most 32767, which takes all of any monster's HP.
hp:
    push {r0, r4, r5, lr}
    asrs r5, r1, #31
    adds r4, r1, #0
    eors r4, r4, r5
    subs r4, r4, r5             @ the change's size
    movs r0, #0
    movs r1, #19
    ldr r3, =0x1bfa1
    blx r3
    adds r0, r0, r4
    movs r1, #20
    ldr r3, =0x5a4b1            @ the game's division
    blx r3
    ldr r1, =32767
    cmp r0, r1
    ble 1f
    adds r0, r1, #0
1:
    eors r0, r0, r5
    subs r1, r0, r5             @ with the change's sign
    pop {r0, r4, r5}
    pop {r3}
    mov lr, r3
    ldr r3, =0x38621
    bx r3
    .align 2
    .ltorg
