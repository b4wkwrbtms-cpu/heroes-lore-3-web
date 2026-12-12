// Minimal ARMv7 (ARM mode + VFP) interpreter for running libdhunter.so
#pragma once
#include <stdint.h>
#include <stddef.h>

typedef struct {
  uint32_t r[16];
  uint32_t n, z, c, v;
  union { float s[32]; double d[16]; uint32_t si[32]; uint64_t di[16]; } f;
  uint32_t fpscr;
} CPU;

extern CPU cpu;
extern uint8_t *mem;       // guest memory, guest address == offset
extern uint32_t mem_size;

#define TRAP_BASE 0xF0000000u
#define RET_MAGIC 0xFFFFFFF0u

void cpu_run(void);                       // run until pc == RET_MAGIC
uint32_t cpu_call(uint32_t fn, int argc, ...); // call guest function, return r0
void hle_trap(uint32_t pc);               // host handles trap address
void die(const char *fmt, ...);
void hle_hook(uint32_t pc);              // patched-in hook point
void arm_exec(uint32_t ins, uint32_t pc); // execute one saved instruction

static inline uint32_t rd32(uint32_t a) { uint32_t v; __builtin_memcpy(&v, mem + a, 4); return v; }
static inline uint16_t rd16(uint32_t a) { uint16_t v; __builtin_memcpy(&v, mem + a, 2); return v; }
static inline uint8_t  rd8(uint32_t a)  { return mem[a]; }
static inline void wr32(uint32_t a, uint32_t v) { __builtin_memcpy(mem + a, &v, 4); }
static inline void wr16(uint32_t a, uint16_t v) { __builtin_memcpy(mem + a, &v, 2); }
static inline void wr8(uint32_t a, uint8_t v)   { mem[a] = v; }
