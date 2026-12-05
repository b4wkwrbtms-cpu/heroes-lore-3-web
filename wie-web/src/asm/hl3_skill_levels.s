    .syntax unified
    .thumb
    .text
@ Skills up to level 20 (the combo skill, index 0, stays at 5: its level is the number of hits a combo can have).
@
@ Entered from the skill point function (0x4fa74) in place of `cmp r3, #5; ble ok` after a weapon skill's level (r3)
@ was raised; r7 is the skill's index. Within the cap it goes on at `ok` (lr + offset, set by the entry); above it,
@ the level is set to the cap and it goes on at 0x4fcbc, which stores it without taking a point (as the game did
@ above 5).
cap_a:                          @ from 0x4faec: ok at 0x4fafa
    movs r0, #10
    b cap
cap_b:                          @ from 0x4fbb4: ok at 0x4fbd0
    movs r0, #0x18
cap:
    push {r0}
    movs r0, #20
    cmp r7, #0
    bne 1f
    movs r0, #5
1:
    cmp r3, r0
    bgt 2f
    pop {r0}
    add r0, lr
    bx r0
2:
    adds r3, r0, #0
    pop {r0}
    ldr r0, =0x4fcbd
    bx r0

@ Entered from the skill window (0x4391a) in place of its call to 0x415c4(x, y, 4, 2, count 5, filled, colour),
@ which draws a skill's level as five boxes. Above 5, the boxes count again from 1 in another colour for each five
@ levels: 6-10 blue, 11-15 violet, 16-20 gold.
pips:
    push {r4, r5}
    ldr r4, [sp, #12]           @ level
    cmp r4, #5
    ble 3f
    subs r4, r4, #1
    movs r5, #0
4:
    subs r4, r4, #5
    adds r5, r5, #1
    cmp r4, #5
    bge 4b
    adds r4, r4, #1
    str r4, [sp, #12]
    cmp r5, #3
    ble 5f
    movs r5, #3
5:
    subs r5, r5, #1
    lsls r5, r5, #2
    adr r4, colours
    ldr r4, [r4, r5]
    str r4, [sp, #16]
3:
    ldr r4, =0x415c5
    mov r12, r4
    pop {r4, r5}
    bx r12
    .align 2
colours:
    .word 0x50b4ff              @ blue
    .word 0xc07cff              @ violet
    .word 0xffcc3c              @ gold
    .ltorg
