#include "arm.h"
#include <stdarg.h>
#include <math.h>

CPU cpu;
uint8_t *mem;
uint32_t mem_size;

#define R cpu.r
#define PC R[15]

static inline uint32_t ror(uint32_t v, uint32_t n) { n &= 31; return n ? (v >> n) | (v << (32 - n)) : v; }

static inline int cond_ok(uint32_t c) {
  switch (c) {
    case 0: return cpu.z;
    case 1: return !cpu.z;
    case 2: return cpu.c;
    case 3: return !cpu.c;
    case 4: return cpu.n;
    case 5: return !cpu.n;
    case 6: return cpu.v;
    case 7: return !cpu.v;
    case 8: return cpu.c && !cpu.z;
    case 9: return !cpu.c || cpu.z;
    case 10: return cpu.n == cpu.v;
    case 11: return cpu.n != cpu.v;
    case 12: return !cpu.z && cpu.n == cpu.v;
    case 13: return cpu.z || cpu.n != cpu.v;
    default: return 1;
  }
}

// register read with PC = current + 8
#define REG(n) ((n) == 15 ? pc + 8 : R[n])

static inline uint32_t shift_op(uint32_t ins, uint32_t pc, uint32_t *cout) {
  uint32_t rm = REG(ins & 15);
  uint32_t type = (ins >> 5) & 3;
  uint32_t amt;
  if (ins & 0x10) {
    amt = R[(ins >> 8) & 15] & 0xFF;
    if (amt == 0) { *cout = cpu.c; return rm; }
    switch (type) {
      case 0: if (amt < 32) { *cout = (rm >> (32 - amt)) & 1; return rm << amt; }
              *cout = amt == 32 ? rm & 1 : 0; return 0;
      case 1: if (amt < 32) { *cout = (rm >> (amt - 1)) & 1; return rm >> amt; }
              *cout = amt == 32 ? rm >> 31 : 0; return 0;
      case 2: if (amt < 32) { *cout = (rm >> (amt - 1)) & 1; return (uint32_t)((int32_t)rm >> amt); }
              *cout = rm >> 31; return (uint32_t)((int32_t)rm >> 31);
      default: amt &= 31; if (!amt) { *cout = rm >> 31; return rm; }
              *cout = (rm >> (amt - 1)) & 1; return ror(rm, amt);
    }
  }
  amt = (ins >> 7) & 31;
  switch (type) {
    case 0: if (!amt) { *cout = cpu.c; return rm; }
            *cout = (rm >> (32 - amt)) & 1; return rm << amt;
    case 1: if (!amt) { *cout = rm >> 31; return 0; }
            *cout = (rm >> (amt - 1)) & 1; return rm >> amt;
    case 2: if (!amt) { *cout = rm >> 31; return (uint32_t)((int32_t)rm >> 31); }
            *cout = (rm >> (amt - 1)) & 1; return (uint32_t)((int32_t)rm >> amt);
    default: if (!amt) { *cout = rm & 1; return (cpu.c << 31) | (rm >> 1); }
            *cout = (rm >> (amt - 1)) & 1; return ror(rm, amt);
  }
}

static inline uint32_t add_flags(uint32_t a, uint32_t b, uint32_t cin, int s) {
  uint64_t r64 = (uint64_t)a + b + cin;
  uint32_t r = (uint32_t)r64;
  if (s) {
    cpu.n = r >> 31; cpu.z = r == 0; cpu.c = (uint32_t)(r64 >> 32);
    cpu.v = ((~(a ^ b) & (a ^ r)) >> 31) & 1;
  }
  return r;
}

static void data_proc(uint32_t ins, uint32_t pc, uint32_t op2, uint32_t sc) {
  uint32_t op = (ins >> 21) & 15, s = (ins >> 20) & 1;
  uint32_t rn = REG((ins >> 16) & 15), rd = (ins >> 12) & 15, res;
  int logical = 0, write = 1;
  switch (op) {
    case 0: res = rn & op2; logical = 1; break;
    case 1: res = rn ^ op2; logical = 1; break;
    case 2: res = add_flags(rn, ~op2, 1, s); break;
    case 3: res = add_flags(op2, ~rn, 1, s); break;
    case 4: res = add_flags(rn, op2, 0, s); break;
    case 5: res = add_flags(rn, op2, cpu.c, s); break;
    case 6: res = add_flags(rn, ~op2, cpu.c, s); break;
    case 7: res = add_flags(op2, ~rn, cpu.c, s); break;
    case 8: res = rn & op2; logical = 1; write = 0; break;
    case 9: res = rn ^ op2; logical = 1; write = 0; break;
    case 10: res = add_flags(rn, ~op2, 1, 1); write = 0; break;
    case 11: res = add_flags(rn, op2, 0, 1); write = 0; break;
    case 12: res = rn | op2; logical = 1; break;
    case 13: res = op2; logical = 1; break;
    case 14: res = rn & ~op2; logical = 1; break;
    default: res = ~op2; logical = 1; break;
  }
  if (logical && s) { cpu.n = res >> 31; cpu.z = res == 0; cpu.c = sc; }
  if (write) {
    if (rd == 15) PC = res & ~3u; else R[rd] = res;
  }
}

static inline float u2f(uint32_t u) { float f; __builtin_memcpy(&f, &u, 4); return f; }

static int32_t f2i(double d) {
  if (d != d) return 0;
  if (d >= 2147483647.0) return 0x7fffffff;
  if (d <= -2147483648.0) return (int32_t)0x80000000;
  return (int32_t)d;
}
static uint32_t f2u(double d) {
  if (d != d || d <= 0) return 0;
  if (d >= 4294967295.0) return 0xffffffffu;
  return (uint32_t)d;
}

static void fcmp(double a, double b) {
  uint32_t fl;
  if (a != a || b != b) fl = 3;       // C V
  else if (a == b) fl = 6;            // Z C
  else if (a < b) fl = 8;             // N
  else fl = 2;                        // C
  cpu.fpscr = (cpu.fpscr & 0x0fffffff) | (fl << 28);
}

static void vfp(uint32_t ins, uint32_t pc) {
  int dbl = ((ins >> 8) & 15) == 11;
  uint32_t D = (ins >> 22) & 1, N = (ins >> 7) & 1, M = (ins >> 5) & 1;
  uint32_t vd4 = (ins >> 12) & 15, vn4 = (ins >> 16) & 15, vm4 = ins & 15;
  uint32_t sd = (vd4 << 1) | D, sn = (vn4 << 1) | N, sm = (vm4 << 1) | M;
  uint32_t dd = vd4, dn = vn4, dm = vm4; // d16-31 unused (VFPv2/v3-d16)

  if ((ins & 0x0F000000) == 0x0E000000) {
    if (ins & 0x10) {
      // core <-> vfp transfers
      uint32_t rt = (ins >> 12) & 15;
      if ((ins & 0x0FF00F10) == 0x0E000A10) { cpu.f.si[sn] = R[rt]; return; }
      if ((ins & 0x0FF00F10) == 0x0E100A10) { R[rt] = cpu.f.si[sn]; return; }
      if ((ins & 0x0FF00F10) == 0x0EF00A10) { // VMRS
        if (rt == 15) { cpu.n = cpu.fpscr >> 31; cpu.z = (cpu.fpscr >> 30) & 1; cpu.c = (cpu.fpscr >> 29) & 1; cpu.v = (cpu.fpscr >> 28) & 1; }
        else R[rt] = cpu.fpscr;
        return;
      }
      if ((ins & 0x0FF00F10) == 0x0EE00A10) { cpu.fpscr = R[rt]; return; }
      if ((ins & 0x0FD00F10) == 0x0E000B10) { cpu.f.si[dn * 2 + ((ins >> 21) & 1)] = R[rt]; return; }
      if ((ins & 0x0FD00F10) == 0x0E100B10) { R[rt] = cpu.f.si[dn * 2 + ((ins >> 21) & 1)]; return; }
      die("vfp transfer %08x @%08x", ins, pc);
    }
    uint32_t p = (ins >> 23) & 1, q = (ins >> 21) & 1, r = (ins >> 20) & 1, s = (ins >> 6) & 1;
    uint32_t opc = (p << 2) | (q << 1) | r;
    if (opc != 7) {
      if (dbl) {
        double a = cpu.f.d[dn], b = cpu.f.d[dm], *d = &cpu.f.d[dd];
        switch (opc) {
          case 0: *d = s ? *d - a * b : *d + a * b; break;
          case 1: *d = s ? -*d - a * b : -*d + a * b; break;
          case 2: *d = s ? -(a * b) : a * b; break;
          case 3: *d = s ? a - b : a + b; break;
          case 4: *d = a / b; break;
          default: die("vfp dp %08x", ins);
        }
      } else {
        float a = cpu.f.s[sn], b = cpu.f.s[sm], *d = &cpu.f.s[sd];
        switch (opc) {
          case 0: *d = s ? *d - a * b : *d + a * b; break;
          case 1: *d = s ? -*d - a * b : -*d + a * b; break;
          case 2: *d = s ? -(a * b) : a * b; break;
          case 3: *d = s ? a - b : a + b; break;
          case 4: *d = a / b; break;
          default: die("vfp dp %08x", ins);
        }
      }
      return;
    }
    if (!s) { // VMOV immediate
      uint32_t imm8 = ((ins >> 12) & 0xF0) | (ins & 15);
      uint32_t sign = imm8 >> 7, b6 = (imm8 >> 6) & 1;
      if (dbl) {
        uint64_t v = ((uint64_t)sign << 63) | ((uint64_t)(b6 ? 0x3FC : 0x400) << 52) | ((uint64_t)(imm8 & 0x3F) << 48);
        cpu.f.di[dd] = v;
      } else {
        cpu.f.si[sd] = (sign << 31) | ((b6 ? 0x7Cu : 0x80u) << 23) | ((imm8 & 0x3F) << 19);
      }
      return;
    }
    switch (vn4) {
      case 0: if (!N) { if (dbl) cpu.f.d[dd] = cpu.f.d[dm]; else cpu.f.si[sd] = cpu.f.si[sm]; }
              else { if (dbl) cpu.f.d[dd] = fabs(cpu.f.d[dm]); else cpu.f.s[sd] = fabsf(cpu.f.s[sm]); }
              return;
      case 1: if (!N) { if (dbl) cpu.f.d[dd] = -cpu.f.d[dm]; else cpu.f.s[sd] = -cpu.f.s[sm]; }
              else { if (dbl) cpu.f.d[dd] = sqrt(cpu.f.d[dm]); else cpu.f.s[sd] = sqrtf(cpu.f.s[sm]); }
              return;
      case 4: if (dbl) fcmp(cpu.f.d[dd], cpu.f.d[dm]); else fcmp(cpu.f.s[sd], cpu.f.s[sm]); return;
      case 5: if (dbl) fcmp(cpu.f.d[dd], 0); else fcmp(cpu.f.s[sd], 0); return;
      case 7: if (dbl) cpu.f.s[sd] = (float)cpu.f.d[dm]; else cpu.f.d[dd] = (double)cpu.f.s[sm]; return;
      case 8: // int -> fp, source always single reg
        if (dbl) cpu.f.d[dd] = N ? (double)(int32_t)cpu.f.si[sm] : (double)cpu.f.si[sm];
        else cpu.f.s[sd] = N ? (float)(int32_t)cpu.f.si[sm] : (float)cpu.f.si[sm];
        return;
      case 12: { double v = dbl ? cpu.f.d[dm] : cpu.f.s[sm]; cpu.f.si[sd] = f2u(N ? v : rint(v)); return; }
      case 13: { double v = dbl ? cpu.f.d[dm] : cpu.f.s[sm]; cpu.f.si[sd] = (uint32_t)f2i(N ? v : rint(v)); return; }
    }
    die("vfp ext %08x @%08x", ins, pc);
  }
  // load/store class (bits 27-25 = 110)
  if ((ins & 0x0FE00FD0) == 0x0C400A10 || (ins & 0x0FE00FD0) == 0x0C400B10) {
    uint32_t rt = (ins >> 12) & 15, rt2 = (ins >> 16) & 15, L = (ins >> 20) & 1;
    if (dbl) {
      if (L) { R[rt] = cpu.f.si[dm * 2]; R[rt2] = cpu.f.si[dm * 2 + 1]; }
      else { cpu.f.si[dm * 2] = R[rt]; cpu.f.si[dm * 2 + 1] = R[rt2]; }
    } else {
      if (L) { R[rt] = cpu.f.si[sm]; R[rt2] = cpu.f.si[sm + 1]; }
      else { cpu.f.si[sm] = R[rt]; cpu.f.si[sm + 1] = R[rt2]; }
    }
    return;
  }
  uint32_t P = (ins >> 24) & 1, U = (ins >> 23) & 1, W = (ins >> 21) & 1, L = (ins >> 20) & 1;
  uint32_t rn = (ins >> 16) & 15, imm = (ins & 0xFF) << 2;
  uint32_t base = REG(rn);
  if (P && !W) { // VLDR / VSTR
    uint32_t a = U ? base + imm : base - imm;
    if (rn == 15) a = ((pc + 8) & ~3u) + (U ? imm : -imm);
    if (dbl) { if (L) { cpu.f.si[dd * 2] = rd32(a); cpu.f.si[dd * 2 + 1] = rd32(a + 4); } else { wr32(a, cpu.f.si[dd * 2]); wr32(a + 4, cpu.f.si[dd * 2 + 1]); } }
    else { if (L) cpu.f.si[sd] = rd32(a); else wr32(a, cpu.f.si[sd]); }
    return;
  }
  // VLDM / VSTM / VPUSH / VPOP (FLDMX too)
  uint32_t words = ins & 0xFF;
  if (dbl) words &= ~1u;
  uint32_t a = U ? base : base - imm;
  if (W) R[rn] = U ? base + imm : base - imm;
  uint32_t first = dbl ? dd * 2 : sd;
  for (uint32_t i = 0; i < words && first + i < 32; i++) {
    if (L) cpu.f.si[first + i] = rd32(a + i * 4); else wr32(a + i * 4, cpu.f.si[first + i]);
  }
}

static void step(uint32_t ins, uint32_t pc) {
  uint32_t cls = (ins >> 25) & 7;
  switch (cls) {
    case 0: {
      if ((ins & 0x0FFFFFD0) == 0x012FFF10) { // BX / BLX reg
        uint32_t t = REG(ins & 15);
        if (ins & 0x20) R[14] = pc + 4;
        PC = t & ~1u; return;
      }
      if ((ins & 0x0FFF0FF0) == 0x016F0F10) { uint32_t v = R[ins & 15]; R[(ins >> 12) & 15] = v ? __builtin_clz(v) : 32; return; }
      if ((ins & 0x0F0000F0) == 0x00000090) { // multiplies
        uint32_t op = (ins >> 20) & 15, rd = (ins >> 16) & 15, ra = (ins >> 12) & 15, rs = (ins >> 8) & 15, rm = ins & 15;
        switch (op >> 1) {
          case 0: case 1: {
            uint32_t r = R[rm] * R[rs]; if (op & 2) r += R[ra];
            R[rd] = r; if (op & 1) { cpu.n = r >> 31; cpu.z = r == 0; } return;
          }
          case 3: R[rd] = R[ra] - R[rm] * R[rs]; return;
          case 2: { uint64_t r = (uint64_t)R[rm] * R[rs] + R[ra] + R[rd]; R[ra] = (uint32_t)r; R[rd] = (uint32_t)(r >> 32); return; }
          case 4: case 5: {
            uint64_t r = (uint64_t)R[rm] * R[rs];
            if (op & 2) r += ((uint64_t)R[rd] << 32) | R[ra];
            R[ra] = (uint32_t)r; R[rd] = (uint32_t)(r >> 32);
            if (op & 1) { cpu.n = R[rd] >> 31; cpu.z = r == 0; } return;
          }
          default: {
            int64_t r = (int64_t)(int32_t)R[rm] * (int32_t)R[rs];
            if (op & 2) r += (int64_t)(((uint64_t)R[rd] << 32) | R[ra]);
            R[ra] = (uint32_t)r; R[rd] = (uint32_t)((uint64_t)r >> 32);
            if (op & 1) { cpu.n = R[rd] >> 31; cpu.z = r == 0; } return;
          }
        }
      }
      if ((ins & 0x0F900090) == 0x01000080) { // signed halfword multiplies
        uint32_t op = (ins >> 21) & 3, rd = (ins >> 16) & 15, ra = (ins >> 12) & 15, rs = (ins >> 8) & 15, rm = ins & 15;
        int32_t x = (ins & 0x20) ? (int32_t)R[rm] >> 16 : (int16_t)R[rm];
        int32_t y = (ins & 0x40) ? (int32_t)R[rs] >> 16 : (int16_t)R[rs];
        switch (op) {
          case 0: R[rd] = (uint32_t)(x * y) + R[ra]; return;
          case 3: R[rd] = (uint32_t)(x * y); return;
          case 1: {
            int64_t r = ((int64_t)(int32_t)R[rm] * y) >> 16;
            R[rd] = (uint32_t)r + ((ins & 0x20) ? 0 : R[ra]); return;
          }
          default: {
            int64_t r = (int64_t)(((uint64_t)R[rd] << 32) | R[ra]) + (int64_t)x * y;
            R[ra] = (uint32_t)r; R[rd] = (uint32_t)((uint64_t)r >> 32); return;
          }
        }
      }
      if ((ins & 0x90) == 0x90 && (ins & 0x60)) { // extra load/store
        uint32_t P = (ins >> 24) & 1, U = (ins >> 23) & 1, I = (ins >> 22) & 1, W = (ins >> 21) & 1, L = (ins >> 20) & 1;
        uint32_t rn = (ins >> 16) & 15, rd = (ins >> 12) & 15, sh = (ins >> 5) & 3;
        uint32_t off = I ? ((ins >> 4) & 0xF0) | (ins & 15) : R[ins & 15];
        uint32_t base = REG(rn);
        uint32_t idx = U ? base + off : base - off;
        uint32_t a = P ? idx : base;
        if (L) {
          uint32_t v;
          if (sh == 1) v = rd16(a); else if (sh == 2) v = (uint32_t)(int32_t)(int8_t)rd8(a); else v = (uint32_t)(int32_t)(int16_t)rd16(a);
          if (!P || W) R[rn] = idx;
          R[rd] = v;
        } else {
          if (sh == 1) { wr16(a, (uint16_t)R[rd]); if (!P || W) R[rn] = idx; }
          else if (sh == 2) { uint32_t v0 = rd32(a), v1 = rd32(a + 4); if (!P || W) R[rn] = idx; R[rd] = v0; R[rd + 1] = v1; } // LDRD
          else { wr32(a, R[rd]); wr32(a + 4, R[rd + 1]); if (!P || W) R[rn] = idx; } // STRD
        }
        return;
      }
      if ((ins & 0x0F900000) == 0x01000000 && !(ins & 0x00100000)) {
        if ((ins & 0x0FBF0FFF) == 0x010F0000) { R[(ins >> 12) & 15] = (cpu.n << 31) | (cpu.z << 30) | (cpu.c << 29) | (cpu.v << 28) | 0x10; return; }
        if ((ins & 0x0FB0FFF0) == 0x0120F000) { uint32_t v = R[ins & 15]; if (ins & 0x80000) { cpu.n = v >> 31; cpu.z = (v >> 30) & 1; cpu.c = (v >> 29) & 1; cpu.v = (v >> 28) & 1; } return; }
        die("misc insn %08x @%08x", ins, pc);
      }
      uint32_t sc; uint32_t op2 = shift_op(ins, pc, &sc);
      data_proc(ins, pc, op2, sc); return;
    }
    case 1: {
      if ((ins & 0x0FF00000) == 0x03000000) { R[(ins >> 12) & 15] = ((ins >> 4) & 0xF000) | (ins & 0xFFF); return; }
      if ((ins & 0x0FF00000) == 0x03400000) { uint32_t rd = (ins >> 12) & 15; R[rd] = (R[rd] & 0xFFFF) | ((((ins >> 4) & 0xF000) | (ins & 0xFFF)) << 16); return; }
      if ((ins & 0x0FB00000) == 0x03200000) return; // MSR imm / NOP hints
      uint32_t rot = ((ins >> 8) & 15) * 2, imm = ins & 0xFF;
      uint32_t op2 = ror(imm, rot), sc = rot ? op2 >> 31 : cpu.c;
      data_proc(ins, pc, op2, sc); return;
    }
    case 3:
      if (ins & 0x10) { // media
        if ((ins & 0xFFF000F0) == 0xE7F000F0) { hle_hook(pc); return; }
        uint32_t rd = (ins >> 12) & 15, rm = ins & 15;
        if ((ins & 0x0FE00070) == 0x07E00050) { uint32_t lsb = (ins >> 7) & 31, w = ((ins >> 16) & 31) + 1; R[rd] = (R[rm] >> lsb) & (w == 32 ? 0xFFFFFFFFu : (1u << w) - 1); return; }
        if ((ins & 0x0FE00070) == 0x07A00050) { uint32_t lsb = (ins >> 7) & 31, w = ((ins >> 16) & 31) + 1; R[rd] = (uint32_t)((int32_t)(R[rm] << (32 - lsb - w)) >> (32 - w)); return; }
        if ((ins & 0x0FE00070) == 0x07C00010) {
          uint32_t lsb = (ins >> 7) & 31, msb = (ins >> 16) & 31, w = msb - lsb + 1;
          uint32_t mask = (w == 32 ? 0xFFFFFFFFu : (1u << w) - 1) << lsb;
          uint32_t src = rm == 15 ? 0 : R[rm] << lsb;
          R[rd] = (R[rd] & ~mask) | (src & mask); return;
        }
        if ((ins & 0x0F8000F0) == 0x06800070) {
          uint32_t op = (ins >> 20) & 7, rn = (ins >> 16) & 15;
          uint32_t v = ror(R[rm], ((ins >> 10) & 3) * 8), add = rn == 15 ? 0 : R[rn];
          switch (op) {
            case 2: v = (uint32_t)(int32_t)(int8_t)v; break;
            case 3: v = (uint32_t)(int32_t)(int16_t)v; break;
            case 6: v &= 0xFF; break;
            case 7: v &= 0xFFFF; break;
            default: die("extend %08x @%08x", ins, pc);
          }
          R[rd] = v + add; return;
        }
        if ((ins & 0x0FFF0FF0) == 0x06BF0F30) { R[rd] = __builtin_bswap32(R[rm]); return; }
        if ((ins & 0x0FFF0FF0) == 0x06BF0FB0) { uint32_t v = R[rm]; R[rd] = ((v & 0xFF00FF) << 8) | ((v >> 8) & 0xFF00FF); return; }
        die("media insn %08x @%08x", ins, pc);
      }
      // fallthrough
    case 2: {
      uint32_t P = (ins >> 24) & 1, U = (ins >> 23) & 1, B = (ins >> 22) & 1, W = (ins >> 21) & 1, L = (ins >> 20) & 1;
      uint32_t rn = (ins >> 16) & 15, rd = (ins >> 12) & 15, off;
      if (cls == 2) off = ins & 0xFFF; else { uint32_t sc; off = shift_op(ins & ~0x10u, pc, &sc); }
      uint32_t base = REG(rn);
      uint32_t idx = U ? base + off : base - off;
      uint32_t a = P ? idx : base;
      if (L) {
        uint32_t v = B ? rd8(a) : rd32(a);
        if (!P || W) R[rn] = idx;
        if (rd == 15) PC = v & ~1u; else R[rd] = v;
      } else {
        uint32_t v = rd == 15 ? pc + 8 : R[rd];
        if (B) wr8(a, (uint8_t)v); else wr32(a, v);
        if (!P || W) R[rn] = idx;
      }
      return;
    }
    case 4: {
      uint32_t P = (ins >> 24) & 1, U = (ins >> 23) & 1, W = (ins >> 21) & 1, L = (ins >> 20) & 1;
      uint32_t rn = (ins >> 16) & 15, list = ins & 0xFFFF;
      uint32_t cnt = __builtin_popcount(list), base = R[rn];
      uint32_t a = U ? base : base - cnt * 4;
      if (P == U) a += 4;
      uint32_t nb = U ? base + cnt * 4 : base - cnt * 4;
      if (L) {
        if (W) R[rn] = nb;
        for (int i = 0; i < 15; i++) if (list & (1u << i)) { R[i] = rd32(a); a += 4; }
        if (list & 0x8000) PC = rd32(a) & ~1u;
      } else {
        for (int i = 0; i < 16; i++) if (list & (1u << i)) { wr32(a, i == 15 ? pc + 8 : R[i]); a += 4; }
        if (W) R[rn] = nb;
      }
      return;
    }
    case 5: {
      int32_t off = ((int32_t)(ins << 8) >> 6);
      if (ins & 0x01000000) R[14] = pc + 4;
      PC = pc + 8 + off; return;
    }
    default:
      if (((ins >> 8) & 14) == 10) { vfp(ins, pc); return; }
      die("coproc/svc insn %08x @%08x", ins, pc);
  }
}

void arm_exec(uint32_t ins, uint32_t pc) { uint32_t c = ins >> 28; if (c == 14 || cond_ok(c)) step(ins, pc); }

uint64_t insn_count;

void cpu_run(void) {
  for (;;) {
    uint32_t pc = PC;
    if (pc >= TRAP_BASE) {
      if (pc == RET_MAGIC) return;
      hle_trap(pc);
      continue;
    }
    // inner loop: no trap checks until a jump leaves the code range
    do {
      uint32_t ins = rd32(pc);
      PC = pc + 4;
      insn_count++;
      uint32_t c = ins >> 28;
      if (c == 14 || cond_ok(c)) step(ins, pc);
      else if (c == 15) { /* unconditional space: PLD etc. -> nop */ }
      pc = PC;
    } while (pc < TRAP_BASE);
  }
}

uint32_t cpu_call(uint32_t fn, int argc, ...) {
  va_list ap; va_start(ap, argc);
  uint32_t save_lr = R[14], save_pc = PC, save_sp = R[13];
  uint32_t save4[8]; for (int i = 0; i < 8; i++) save4[i] = R[4 + i];
  uint32_t args[12];
  for (int i = 0; i < argc; i++) args[i] = va_arg(ap, uint32_t);
  va_end(ap);
  R[13] = (R[13] - 64) & ~7u;
  if (argc > 4) { R[13] -= ((argc - 4) * 4 + 7) & ~7u; for (int i = 4; i < argc; i++) wr32(R[13] + (i - 4) * 4, args[i]); }
  for (int i = 0; i < argc && i < 4; i++) R[i] = args[i];
  R[14] = RET_MAGIC; PC = fn;
  cpu_run();
  uint32_t ret = R[0];
  R[14] = save_lr; PC = save_pc; R[13] = save_sp;
  for (int i = 0; i < 8; i++) R[4 + i] = save4[i];
  return ret;
}
