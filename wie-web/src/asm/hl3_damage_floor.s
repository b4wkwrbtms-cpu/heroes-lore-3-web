    .syntax unified
    .thumb
    .text
@ Damage floor: called in place of the signed division in a hit's damage (0x4bca0), where r0 is a part's attack
@ minus the monster's defence, r2 the attack (attack × (100 + skill bonus) ÷ 100) and r1 the number of hits. With the
@ monsters' defences 20 times as high a plain attack was nearly always below them (1 damage); now a part does at least
@ half its attack, then divides as before (0x5a4b0).
damage_floor:
    asrs r3, r2, #1
    cmp r0, r3
    bge 1f
    adds r0, r3, #0
1:
    ldr r3, =0x5a4b1
    bx r3
    .align 2
    .ltorg
