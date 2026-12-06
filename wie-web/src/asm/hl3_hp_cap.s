    .syntax unified
    .thumb
    .text
@ HP cap: entered from the refine bonus in place of 0x49000(character), which works out the HP max at +0x38 as
@ (14 × level + 18 × vitality) × (100 + option 2) ÷ 100. Refined armour raises option 2 (HP max in %), so the
@ HP max stops at 30000: the game keeps the current HP (+0x3e) in 16 bits.
hp_cap:
    push {r4, lr}
    adds r4, r0, #0
    ldr r3, =0x49001
    blx r3
    ldr r0, [r4, #0x38]
    ldr r2, =30000
    cmp r0, r2
    ble 1f
    str r2, [r4, #0x38]
1:
    pop {r4}
    pop {r3}
    bx r3
    .align 2
    .ltorg
