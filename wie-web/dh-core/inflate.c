// Small resumable inflate (raw deflate / zlib-wrapped), z_stream-compatible front end on guest memory.
#include "arm.h"
#include "inflate.h"
#include <stdlib.h>
#include <string.h>

typedef struct { uint16_t count[16]; uint16_t symbol[288]; } Huff;
typedef struct {
  int used; uint32_t g;
  uint8_t *ib; uint32_t ilen, icap, ipos; uint32_t bitbuf; int bitcnt;
  uint8_t *ob; uint32_t olen, ocap, ocopied;
  int state, final, hdr; uint32_t rem; int under;
  Huff lc, dc;
} Inf;
static Inf infs[8];
enum { S_START, S_STORED, S_CODES, S_DONE };

static Inf *find(uint32_t g) { for (int i = 0; i < 8; i++) if (infs[i].used && infs[i].g == g) return &infs[i]; return 0; }

static uint32_t bits(Inf *s, int n) {
  while (s->bitcnt < n) {
    if (s->ipos >= s->ilen) { s->under = 1; return 0; }
    s->bitbuf |= (uint32_t)s->ib[s->ipos++] << s->bitcnt; s->bitcnt += 8;
  }
  uint32_t v = s->bitbuf & ((1u << n) - 1);
  s->bitbuf >>= n; s->bitcnt -= n; return v;
}
static int decode(Inf *s, const Huff *h) {
  int code = 0, first = 0, index = 0;
  for (int len = 1; len <= 15; len++) {
    code |= (int)bits(s, 1); if (s->under) return -1;
    int count = h->count[len];
    if (code - count < first) return h->symbol[index + (code - first)];
    index += count; first += count; first <<= 1; code <<= 1;
  }
  return -2;
}
static void construct(Huff *h, const uint8_t *length, int n) {
  uint16_t offs[16];
  for (int i = 0; i < 16; i++) h->count[i] = 0;
  for (int i = 0; i < n; i++) h->count[length[i]]++;
  offs[1] = 0; for (int i = 1; i < 15; i++) offs[i + 1] = offs[i] + h->count[i];
  for (int i = 0; i < n; i++) if (length[i]) h->symbol[offs[length[i]]++] = (uint16_t)i;
  h->count[0] = 0;
}
static void out_byte(Inf *s, uint8_t b) {
  if (s->olen >= s->ocap) { s->ocap = s->ocap ? s->ocap * 2 : 65536; s->ob = realloc(s->ob, s->ocap); }
  s->ob[s->olen++] = b;
}
static const uint16_t lbase[29] = {3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258};
static const uint8_t lext[29] = {0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0};
static const uint16_t dbase[30] = {1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577};
static const uint8_t dext[30] = {0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13};

static int read_dynamic(Inf *s) {
  static const uint8_t order[19] = {16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15};
  uint8_t lengths[320];
  int nlen = (int)bits(s, 5) + 257, ndist = (int)bits(s, 5) + 1, ncode = (int)bits(s, 4) + 4;
  if (s->under) return 0;
  memset(lengths, 0, 19);
  for (int i = 0; i < ncode; i++) lengths[order[i]] = (uint8_t)bits(s, 3);
  if (s->under) return 0;
  Huff cl; construct(&cl, lengths, 19);
  int idx = 0;
  while (idx < nlen + ndist) {
    int sym = decode(s, &cl); if (s->under) return 0; if (sym < 0) return -1;
    if (sym < 16) lengths[idx++] = (uint8_t)sym;
    else {
      int len = 0, rep;
      if (sym == 16) { if (!idx) return -1; len = lengths[idx - 1]; rep = 3 + (int)bits(s, 2); }
      else if (sym == 17) rep = 3 + (int)bits(s, 3);
      else rep = 11 + (int)bits(s, 7);
      if (s->under) return 0;
      if (idx + rep > nlen + ndist) return -1;
      while (rep--) lengths[idx++] = (uint8_t)len;
    }
  }
  construct(&s->lc, lengths, nlen); construct(&s->dc, lengths + nlen, ndist);
  return 1;
}

static int run(Inf *s) {
  for (;;) {
    if (s->state == S_DONE) return 0;
    uint32_t c_ipos = s->ipos, c_bb = s->bitbuf; int c_bc = s->bitcnt; uint32_t c_olen = s->olen;
    s->under = 0;
#define ROLLBACK() do { s->ipos = c_ipos; s->bitbuf = c_bb; s->bitcnt = c_bc; s->olen = c_olen; } while (0)
    if (s->hdr) { bits(s, 16); if (s->under) { ROLLBACK(); return 0; } s->hdr = 0; continue; }
    if (s->state == S_START) {
      int fin = (int)bits(s, 1), type = (int)bits(s, 2);
      if (s->under) { ROLLBACK(); return 0; }
      if (type == 0) {
        s->bitbuf = 0; s->bitcnt = 0;
        uint32_t len = bits(s, 16); bits(s, 16);
        if (s->under) { ROLLBACK(); return 0; }
        s->bitbuf = 0; s->bitcnt = 0; s->rem = len; s->state = S_STORED;
      } else if (type == 1) {
        uint8_t l[288]; int i = 0;
        for (; i < 144; i++) l[i] = 8; for (; i < 256; i++) l[i] = 9; for (; i < 280; i++) l[i] = 7; for (; i < 288; i++) l[i] = 8;
        construct(&s->lc, l, 288); for (i = 0; i < 30; i++) l[i] = 5; construct(&s->dc, l, 30);
        s->state = S_CODES;
      } else if (type == 2) {
        int r = read_dynamic(s);
        if (r < 0) return -3;
        if (!r) { ROLLBACK(); return 0; }
        s->state = S_CODES;
      } else return -3;
      s->final = fin;
      continue;
    }
    if (s->state == S_STORED) {
      uint32_t n = s->ilen - s->ipos; if (n > s->rem) n = s->rem;
      for (uint32_t i = 0; i < n; i++) out_byte(s, s->ib[s->ipos++]);
      s->rem -= n;
      if (s->rem) return 0;
      s->state = s->final ? S_DONE : S_START;
      continue;
    }
    // S_CODES
    for (;;) {
      c_ipos = s->ipos; c_bb = s->bitbuf; c_bc = s->bitcnt; c_olen = s->olen;
      int sym = decode(s, &s->lc);
      if (s->under) { ROLLBACK(); return 0; }
      if (sym < 0) return -3;
      if (sym < 256) { out_byte(s, (uint8_t)sym); continue; }
      if (sym == 256) { s->state = s->final ? S_DONE : S_START; break; }
      sym -= 257; if (sym >= 29) return -3;
      uint32_t len = lbase[sym] + bits(s, lext[sym]);
      int ds = decode(s, &s->dc);
      if (s->under) { ROLLBACK(); return 0; }
      if (ds < 0 || ds >= 30) return -3;
      uint32_t dist = dbase[ds] + bits(s, dext[ds]);
      if (s->under) { ROLLBACK(); return 0; }
      if (dist > s->olen) return -3;
      while (len--) out_byte(s, s->ob[s->olen - dist]);
    }
  }
}

uint32_t inf_init(uint32_t g, int wbits) {
  Inf *s = find(g);
  if (!s) for (int i = 0; i < 8; i++) if (!infs[i].used) { s = &infs[i]; break; }
  if (!s) return (uint32_t)-4;
  uint8_t *ib = s->used ? s->ib : 0, *ob = s->used ? s->ob : 0; uint32_t icap = s->used ? s->icap : 0, ocap = s->used ? s->ocap : 0;
  memset(s, 0, sizeof *s); s->used = 1; s->g = g; s->ib = ib; s->ob = ob; s->icap = icap; s->ocap = ocap;
  s->hdr = wbits > 0; s->state = S_START;
  wr32(g + 8, 0); wr32(g + 20, 0);
  return 0;
}
uint32_t inf_end(uint32_t g) { Inf *s = find(g); if (s) { free(s->ib); free(s->ob); s->ib = s->ob = 0; s->used = 0; } return 0; }
uint32_t inf_run(uint32_t g, int flush) {
  (void)flush; Inf *s = find(g); if (!s) return (uint32_t)-2;
  uint32_t ain = rd32(g + 4), aout = rd32(g + 16);
  // compact + append input
  if (s->ipos) { memmove(s->ib, s->ib + s->ipos, s->ilen - s->ipos); s->ilen -= s->ipos; s->ipos = 0; }
  if (ain) {
    if (s->ilen + ain > s->icap) { s->icap = (s->ilen + ain) * 2; s->ib = realloc(s->ib, s->icap); }
    memcpy(s->ib + s->ilen, mem + rd32(g), ain); s->ilen += ain;
    wr32(g, rd32(g) + ain); wr32(g + 4, 0); wr32(g + 8, rd32(g + 8) + ain);
  }
  int r = run(s);
  if (r < 0) return (uint32_t)r;
  uint32_t n = s->olen - s->ocopied; if (n > aout) n = aout;
  if (n) {
    memcpy(mem + rd32(g + 12), s->ob + s->ocopied, n); s->ocopied += n;
    wr32(g + 12, rd32(g + 12) + n); wr32(g + 16, aout - n); wr32(g + 20, rd32(g + 20) + n);
  }
  // trim delivered output, keep 32K window
  if (s->ocopied > 262144) { uint32_t drop = s->ocopied - 32768; memmove(s->ob, s->ob + drop, s->olen - drop); s->olen -= drop; s->ocopied -= drop; }
  if (s->state == S_DONE && s->ocopied == s->olen) return 1;
  if (n) return 0;
  return ain ? 0 : (uint32_t)-5;
}

static uint32_t crctab[256];
uint32_t inf_crc32(uint32_t crc, const uint8_t *buf, uint32_t len) {
  if (!buf) return 0;
  if (!crctab[1]) for (uint32_t i = 0; i < 256; i++) { uint32_t c = i; for (int k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320u ^ (c >> 1) : c >> 1; crctab[i] = c; }
  crc = ~crc; while (len--) crc = crctab[(crc ^ *buf++) & 255] ^ (crc >> 8); return ~crc;
}
