    .syntax unified
    .thumb
    .text
@ Refining: entered from the refine (0x130d8) in place of `ldrb r3, [r5, #9]; adds r3, #1`, where r5 + 9 is the
@ item's refine level. Returns in r3 that level raised by 1 to 10 at random (the game's rand(1, 10), 0x1bfa0), at
@ most 99, and r0-r2 as they were.
step:
    push {r0, r1, r2, lr}
    movs r0, #1
    movs r1, #10
    ldr r3, =0x1bfa1
    blx r3
    ldrb r3, [r5, #9]
    adds r3, r3, r0
    cmp r3, #99
    ble 1f
    movs r3, #99
1:
    pop {r0, r1, r2, pc}
    .ltorg
