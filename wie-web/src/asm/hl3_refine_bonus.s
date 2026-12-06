    .syntax unified
    .thumb
    .text
@ Refine bonus: entered from the stat recalculation (0x4f014) in place of its call to 0x49000(character).
hook:
    push {r0, r4, r5, r6, r7, lr}
    adds r4, r0, #0              @ character block (globals + 0x8c)
    movs r5, #0             @ equipment slot 0..8
loop:
    ldr r0, [sp, #(24 + 0x64)]  @ preview?
    cmp r0, #0
    beq equipped
    ldr r1, [sp, #(24 + 0x60)]  @ previewed slot
    cmp r1, r5
    bne equipped
    ldr r1, [sp, #(24 + 0x5c)]  @ candidate index
    cmp r1, #0xff
    beq next
    adds r2, r5, #0
    cmp r2, #8
    bne 1f
    movs r2, #2             @ the ring slot lists with the necklace
1:
    ldr r3, =0x12c0
    muls r2, r3, r2
    movs r3, #60
    muls r1, r3, r1
    adds r2, r2, r1
    ldr r3, =0x4f4
    adds r2, r2, r3
    b have
equipped:
    movs r2, #60
    muls r2, r5, r2
    ldr r3, =0x2d8
    adds r2, r2, r3
have:
    adds r6, r4, r2         @ item record
    ldrh r0, [r6, #0x22]    @ category
    movs r1, #0x31
    ldrsb r7, [r6, r1]      @ refine level
    cmp r7, #0
    ble next
    cmp r0, #12
    bge next                @ accessory or empty
    adr r6, weapon
    cmp r0, #4
    blt armor
    cmp r0, #10
    ble options
armor:
    adr r6, armour
options:
    ldrb r0, [r6]           @ option type
    cmp r0, #0
    beq next
    ldrb r1, [r6, #1]
    muls r1, r7, r1
    asrs r1, r1, #4         @ per 16 refine levels
    ldr r3, =0x4ee35        @ the game's own option adder (type, value)
    blx r3
    adds r6, #2
    b options
next:
    adds r5, #1
    cmp r5, #8
    ble loop
    @ SP cost −, HP drain and cooldown − stop at 99 %.
    adr r6, capped
cap:
    ldrb r1, [r6]
    cmp r1, #0
    beq done
    ldrsh r0, [r4, r1]
    cmp r0, #99
    ble 2f
    movs r0, #99
    strh r0, [r4, r1]
2:
    adds r6, #1
    b cap
done:
    pop {r0, r4, r5, r6, r7}
    pop {r3}
    mov lr, r3
    ldr r3, =0x6034d        @ HP_CAP, which runs 0x49000 and keeps the HP max in 16 bits
    bx r3
    .align 2
weapon:
    .byte 5, 48, 6, 48, 9, 32, 12, 16, 18, 16, 16, 16, 17, 16, 14, 16, 0, 0
    .align 2
armour:
    .byte 7, 16, 8, 16, 10, 8, 13, 8, 11, 8, 2, 16, 3, 4, 15, 4, 0, 0
    .align 2
capped:
    .byte 0x6a, 0x6e, 0x70, 0
    .align 2
    .ltorg
