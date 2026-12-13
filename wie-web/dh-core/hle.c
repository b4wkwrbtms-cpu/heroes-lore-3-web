// HLE layer: ELF loader, libc/JNI/GL import emulation for libdhunter.so
#include "hle.h"
#include <string.h>
#include <stdlib.h>
#include <stdarg.h>
#include <math.h>
#ifdef NATIVE
#include <zlib.h>
#else
#include "inflate.h"
#endif

#define R cpu.r
#define A0 R[0]
#define A1 R[1]
#define A2 R[2]
#define A3 R[3]
#define STK(i) rd32(R[13] + (i) * 4)
#define GP(a) ((char *)(mem + (a)))

uint32_t g_env, g_vm;
static uint32_t so_base = 0x00010000;
static uint32_t heap_start, heap_end, heap_top;
static uint32_t errno_addr, tm_addr, scratch_addr;
int hle_trace = 0;

// ---------------------------------------------------------------- formatting
typedef struct { int mode; uint32_t idx; uint32_t ptr; va_list *ap; } ArgSrc; // mode 0: regs+stack idx, 1: guest va ptr, 2: host va_list
static uint32_t arg32(ArgSrc *s) {
  if (s->mode == 2) return va_arg(*s->ap, uint32_t);
  if (s->mode == 1) { uint32_t v = rd32(s->ptr); s->ptr += 4; return v; }
  uint32_t i = s->idx++;
  return i < 4 ? R[i] : rd32(R[13] + (i - 4) * 4);
}
static double argf(ArgSrc *s) {
  if (s->mode == 2) return va_arg(*s->ap, double);
  uint64_t lo, hi;
  if (s->mode == 1) s->ptr = (s->ptr + 7) & ~7u; else s->idx = (s->idx + 1) & ~1u;
  lo = arg32(s); hi = arg32(s);
  uint64_t u = lo | (hi << 32); double d; memcpy(&d, &u, 8); return d;
}
static int fmt_core(char *out, int cap, const char *f, ArgSrc *s) {
  int n = 0;
#define PUT(ch) do { if (n < cap - 1) out[n] = (ch); n++; } while (0)
  for (; *f; f++) {
    if (*f != '%') { PUT(*f); continue; }
    f++;
    int left = 0, zero = 0, plus = 0, width = 0, prec = -1;
    for (;; f++) { if (*f == '-') left = 1; else if (*f == '0') zero = 1; else if (*f == '+') plus = 1; else if (*f == ' ' || *f == '#') ; else break; }
    if (*f == '*') { width = (int)arg32(s); f++; } else while (*f >= '0' && *f <= '9') width = width * 10 + (*f++ - '0');
    if (*f == '.') { f++; prec = 0; if (*f == '*') { prec = (int)arg32(s); f++; } else while (*f >= '0' && *f <= '9') prec = prec * 10 + (*f++ - '0'); }
    while (*f == 'l' || *f == 'h' || *f == 'z') f++;
    char tmp[64]; const char *body = tmp; int len = 0; char sign = 0;
    switch (*f) {
      case 'd': case 'i': case 'u': case 'x': case 'X': case 'p': {
        uint32_t v = arg32(s); int base = (*f == 'x' || *f == 'X' || *f == 'p') ? 16 : 10;
        if ((*f == 'd' || *f == 'i')) { if ((int32_t)v < 0) { sign = '-'; v = (uint32_t)-(int32_t)v; } else if (plus) sign = '+'; }
        const char *dg = *f == 'X' ? "0123456789ABCDEF" : "0123456789abcdef";
        char *p = tmp + sizeof tmp;
        if (v == 0 && prec != 0) *--p = '0';
        while (v) { *--p = dg[v % base]; v /= base; }
        len = (int)(tmp + sizeof tmp - p);
        while (len < prec) { *--p = '0'; len++; }
        body = p; if (prec >= 0) zero = 0; break;
      }
      case 'c': tmp[0] = (char)arg32(s); len = 1; break;
      case 's': {
        if (s->mode == 2) body = va_arg(*s->ap, const char *); else { uint32_t a = arg32(s); body = a ? GP(a) : "(null)"; }
        if (!body) body = "(null)";
        len = (int)strlen(body); if (prec >= 0 && len > prec) len = prec; zero = 0; break;
      }
      case 'f': case 'g': case 'e': {
        double d = argf(s); if (prec < 0) prec = 6;
        if (d < 0) { sign = '-'; d = -d; }
        double rnd = 0.5; for (int i = 0; i < prec; i++) rnd /= 10; d += rnd;
        uint64_t ip = (uint64_t)d; double fp = d - (double)ip;
        char *p = tmp + 24; char *e = p;
        if (!ip) *--p = '0'; while (ip) { *--p = '0' + (char)(ip % 10); ip /= 10; }
        if (prec) { *e++ = '.'; for (int i = 0; i < prec && e < tmp + 62; i++) { fp *= 10; int dgt = (int)fp; *e++ = '0' + (char)dgt; fp -= dgt; } }
        body = p; len = (int)(e - p); break;
      }
      case '%': tmp[0] = '%'; len = 1; break;
      default: tmp[0] = '%'; tmp[1] = *f; len = 2; if (!*f) { f--; len = 1; } break;
    }
    int total = len + (sign ? 1 : 0);
    if (!left && !zero) for (int i = total; i < width; i++) PUT(' ');
    if (sign) PUT(sign);
    if (!left && zero) for (int i = total; i < width; i++) PUT('0');
    for (int i = 0; i < len; i++) PUT(body[i]);
    if (left) for (int i = total; i < width; i++) PUT(' ');
  }
  if (cap > 0) out[n < cap ? n : cap - 1] = 0;
  return n;
}
int h_vsnprintf(char *out, int cap, const char *fmt, va_list ap) {
  va_list c; va_copy(c, ap); ArgSrc s = {2, 0, 0, &c}; int n = fmt_core(out, cap, fmt, &s); va_end(c); return n;
}
void logf_(const char *fmt, ...) { char b[1024]; va_list ap; va_start(ap, fmt); h_vsnprintf(b, sizeof b, fmt, ap); va_end(ap); plat_log(b); }

// ---------------------------------------------------------------- symbols
typedef struct { uint32_t addr, size; const char *name; } Sym;
static Sym *syms; static int nsyms;
static const uint8_t *so_file; static uint32_t dynsym_off, dynstr_off, dynsym_cnt;

const char *hle_addr_name(uint32_t addr, uint32_t *off) {
  const char *best = "?"; uint32_t bo = 0xffffffff;
  for (int i = 0; i < nsyms; i++) if (addr >= syms[i].addr && addr - syms[i].addr < bo && addr - syms[i].addr < syms[i].size + 16) { bo = addr - syms[i].addr; best = syms[i].name; }
  if (off) *off = bo; return best;
}
uint32_t hle_sym(const char *name) {
  for (uint32_t i = 0; i < dynsym_cnt; i++) {
    const uint8_t *s = so_file + dynsym_off + i * 16; uint32_t nm, val; uint16_t shndx;
    memcpy(&nm, s, 4); memcpy(&val, s + 4, 4); memcpy(&shndx, s + 14, 2);
    if (shndx && !strcmp((const char *)so_file + dynstr_off + nm, name)) return so_base + val;
  }
  return 0;
}

void die(const char *fmt, ...) {
  char b[512]; va_list ap; va_start(ap, fmt); h_vsnprintf(b, sizeof b, fmt, ap); va_end(ap);
  uint32_t o1, o2; const char *n1 = hle_addr_name(R[15], &o1), *n2 = hle_addr_name(R[14], &o2);
  logf_("FATAL: %s | pc=%x (%s+%x) lr=%x (%s+%x) sp=%x", b, R[15], n1, o1, R[14], n2, o2, R[13]);
  for (int i = 0; i < 24; i++) { uint32_t w = rd32(R[13] + i * 4); if (w > so_base && w < so_base + 0x100000) { uint32_t o; const char *n = hle_addr_name(w, &o); logf_("  stk[%d] %x %s+%x", i, w, n, o); } }
  abort();
}

// ---------------------------------------------------------------- guest heap
#define NBINS 96
static uint32_t bins[NBINS];
static int bin_of(uint32_t n, uint32_t *rounded) {
  if (n <= 1024) { uint32_t r = (n + 15) & ~15u; if (!r) r = 16; *rounded = r; return (int)(r / 16) - 1; }
  int b = 64; uint32_t r = 2048;
  while (r < n) { r <<= 1; b++; }
  // split each power of two in 2 to limit waste
  if (r - (r >> 2) >= n) { *rounded = r - (r >> 2); return 64 + (b - 64) * 2; }
  *rounded = r; return 64 + (b - 64) * 2 + 1;
}
#ifdef PROBE
#include <setjmp.h>
jmp_buf probe_jb; int probing;
#endif
uint32_t g_malloc(uint32_t n) {
#ifdef PROBE
  if (n > (48u << 20) && probing) longjmp(probe_jb, 1);
#endif
  if (n > (48u << 20)) { logf_("malloc(%u) refused", n); return 0; }
  uint32_t r; int b = bin_of(n, &r);
  if (b >= NBINS) die("malloc too big %u", n);
  uint32_t p = bins[b];
  if (p) { bins[b] = rd32(p); }
  else {
    if (heap_top + r + 8 > heap_end) { logf_("guest heap exhausted (%u)", n); return 0; }
    p = heap_top + 8; heap_top += r + 8;
  }
  wr32(p - 8, r); wr32(p - 4, (uint32_t)b);
  return p;
}
void g_free(uint32_t p) {
  if (!p) return;
  if (p < heap_start || p >= heap_top) { logf_("bad free %x", p); return; }
  uint32_t b = rd32(p - 4); wr32(p, bins[b]); bins[b] = p;
}
static uint32_t g_realloc(uint32_t p, uint32_t n) {
  if (!p) return g_malloc(n);
  uint32_t old = rd32(p - 8);
  if (n <= old) return p;
  uint32_t q = g_malloc(n); if (!q) return 0;
  memcpy(mem + q, mem + p, old); g_free(p); return q;
}
static uint32_t g_strdup(const char *s) { uint32_t n = (uint32_t)strlen(s) + 1; uint32_t p = g_malloc(n); memcpy(mem + p, s, n); return p; }

// ---------------------------------------------------------------- VFS
typedef struct { char name[200]; uint8_t *data; uint32_t size, cap; int used; } VFile;
#define MAXF 256
static VFile vf[MAXF];
typedef struct { int file; uint32_t pos; int wr, used, eof; } VOpen;
#define MAXO 64
static VOpen vo[MAXO];

static const char *norm(const char *n) { while (n[0] == '/' && n[1] == '/') n++; return n; }
static int vfs_find(const char *name) {
  name = norm(name);
  for (int i = 0; i < MAXF; i++) if (vf[i].used && !strcmp(vf[i].name, name)) return i;
  return -1;
}
static int vfs_create(const char *name) {
  name = norm(name);
  int i = vfs_find(name);
  if (i >= 0) { vf[i].size = 0; return i; }
  for (i = 0; i < MAXF; i++) if (!vf[i].used) { memset(&vf[i], 0, sizeof vf[i]); strncpy(vf[i].name, name, sizeof vf[i].name - 1); vf[i].used = 1; return i; }
  die("vfs full"); return -1;
}
void vfs_add(const char *name, const uint8_t *data, uint32_t size) {
  int i = vfs_create(name);
  vf[i].data = realloc(vf[i].data, size ? size : 1); memcpy(vf[i].data, data, size); vf[i].size = vf[i].cap = size;
}
static uint32_t v_open(const char *name, const char *mode) {
  int fi = vfs_find(name), wr = 0;
  if (mode[0] == 'w') { fi = vfs_create(name); wr = 1; }
  else if (mode[0] == 'a') { if (fi < 0) fi = vfs_create(name); wr = 1; }
  else if (fi < 0) { if (hle_trace) logf_("fopen MISS %s (%s)", name, mode); wr32(errno_addr, 2); return 0; }
  if (strchr(mode, '+')) wr = wr ? wr : 2;
  for (int i = 1; i < MAXO; i++) if (!vo[i].used) {
    vo[i].used = 1; vo[i].file = fi; vo[i].pos = mode[0] == 'a' ? vf[fi].size : 0; vo[i].wr = wr; vo[i].eof = 0;
    uint32_t g = g_malloc(16); wr32(g, (uint32_t)i); wr32(g + 4, 0x46494C45);
    if (hle_trace) logf_("fopen %s (%s) -> %x", name, mode, g);
    return g;
  }
  die("too many open files"); return 0;
}
static VOpen *v_get(uint32_t g) {
  if (!g || g < heap_start || g >= heap_top || rd32(g + 4) != 0x46494C45) return 0;
  uint32_t i = rd32(g); return i < MAXO && vo[i].used ? &vo[i] : 0;
}
static uint32_t v_read(VOpen *o, uint8_t *dst, uint32_t n) {
  VFile *f = &vf[o->file];
  if (o->pos >= f->size) { o->eof = 1; return 0; }
  if (n > f->size - o->pos) { n = f->size - o->pos; o->eof = 1; }
  memcpy(dst, f->data + o->pos, n); o->pos += n; return n;
}
static uint32_t v_write(VOpen *o, const uint8_t *src, uint32_t n) {
  VFile *f = &vf[o->file];
  if (o->pos + n > f->cap) { f->cap = (o->pos + n) * 2 + 4096; f->data = realloc(f->data, f->cap); }
  if (o->pos > f->size) memset(f->data + f->size, 0, o->pos - f->size);
  memcpy(f->data + o->pos, src, n); o->pos += n; if (o->pos > f->size) f->size = o->pos;
  o->wr |= 4; return n;
}
static void v_close(uint32_t g) {
  VOpen *o = v_get(g); if (!o) return;
  if (o->wr & 4) plat_file_saved(vf[o->file].name, vf[o->file].data, vf[o->file].size);
  o->used = 0; wr32(g + 4, 0); g_free(g);
}
static void fill_stat(uint32_t st, uint32_t size, int dir) {
  memset(mem + st, 0, 104);
  wr32(st + 16, dir ? 040755 : 0100644); wr32(st + 20, 1);
  wr32(st + 48, size); wr32(st + 56, 4096); wr32(st + 64, (size + 511) / 512);
  wr32(st + 72, 1500000000); wr32(st + 80, 1500000000); wr32(st + 88, 1500000000);
}

// ---------------------------------------------------------------- Java objects
enum { J_CLASS = 1, J_STRING, J_BYTES, J_OBJ };
typedef struct { int type; uint32_t gptr; int len; int pinned; char name[64]; } JObj;
#define MAXJ 4096
static JObj jo[MAXJ]; static int jo_next = 1;
static uint32_t j_alloc(int type) {
  for (int k = 0; k < MAXJ; k++) { int i = jo_next; jo_next = jo_next + 1 >= MAXJ ? 1 : jo_next + 1; if (!jo[i].type) { memset(&jo[i], 0, sizeof jo[i]); jo[i].type = type; return (uint32_t)i; } }
  die("java object table full"); return 0;
}
static JObj *j_get(uint32_t h) { return h > 0 && h < MAXJ && jo[h].type ? &jo[h] : 0; }
void j_pin(uint32_t h) { JObj *o = j_get(h); if (o) o->pinned = 1; }
void j_gc(void) { for (int i = 1; i < MAXJ; i++) if (jo[i].type && jo[i].type != J_CLASS && !jo[i].pinned) { if (jo[i].gptr) g_free(jo[i].gptr); jo[i].type = 0; } }
uint32_t hle_heap_used(void) { return heap_top - heap_start; }
static void j_release(uint32_t h) { JObj *o = j_get(h); if (!o || o->type == J_CLASS || o->pinned) return; if (o->gptr) g_free(o->gptr); o->type = 0; }
uint32_t j_new_string(const char *b, int len) {
  if (len < 0) len = (int)strlen(b);
  uint32_t h = j_alloc(J_STRING); jo[h].gptr = g_malloc((uint32_t)len + 1); memcpy(mem + jo[h].gptr, b, (size_t)len); mem[jo[h].gptr + len] = 0; jo[h].len = len; return h;
}
const char *j_string(uint32_t h, int *len) { JObj *o = j_get(h); if (!o) { if (len) *len = 0; return ""; } if (len) *len = o->len; return GP(o->gptr); }
uint32_t j_new_bytes(const uint8_t *d, int len) {
  uint32_t h = j_alloc(J_BYTES); jo[h].gptr = g_malloc((uint32_t)len + 1); if (d) memcpy(mem + jo[h].gptr, d, (size_t)len); else memset(mem + jo[h].gptr, 0, (size_t)len); jo[h].len = len; return h;
}
uint8_t *j_bytes(uint32_t h, int *len) { JObj *o = j_get(h); if (!o) { if (len) *len = 0; return 0; } if (len) *len = o->len; return mem + o->gptr; }
static uint32_t j_class(const char *name) {
  for (int i = 1; i < MAXJ; i++) if (jo[i].type == J_CLASS && !strcmp(jo[i].name, name)) return (uint32_t)i;
  uint32_t h = j_alloc(J_CLASS); strncpy(jo[h].name, name, 63); return h;
}
typedef struct { char cls[64], name[48], sig[256]; int nargs; } JMeth;
#define MAXM 256
static JMeth jm[MAXM]; static int njm;
static int sig_nargs(const char *s) {
  int n = 0; if (*s == '(') s++;
  while (*s && *s != ')') { while (*s == '[') s++; if (*s == 'L') while (*s && *s != ';') s++; if (*s == 'J' || *s == 'D') n++; n++; s++; }
  return n;
}
static uint32_t j_method(uint32_t cls, const char *name, const char *sig) {
  JObj *c = j_get(cls); const char *cn = c ? c->name : "?";
  for (int i = 0; i < njm; i++) if (!strcmp(jm[i].cls, cn) && !strcmp(jm[i].name, name) && !strcmp(jm[i].sig, sig)) return (uint32_t)i + 1;
  if (njm >= MAXM) die("method table full");
  strncpy(jm[njm].cls, cn, 63); strncpy(jm[njm].name, name, 47); strncpy(jm[njm].sig, sig, 255); jm[njm].nargs = sig_nargs(sig);
  return (uint32_t)++njm;
}

// call kinds: 0 = varargs after (env,obj,mid), 1 = va_list in r3, 2 = jvalue array in r3
static uint32_t j_invoke(int kind, int is_new) {
  uint32_t obj = A1, mid = A2;
  if (!mid || mid > (uint32_t)njm) die("bad methodID %u", mid);
  JMeth *m = &jm[mid - 1];
  uint32_t a[16]; int n = m->nargs > 16 ? 16 : m->nargs;
  for (int i = 0; i < n; i++) {
    if (kind == 0) a[i] = i == 0 ? A3 : STK(i - 1);
    else if (kind == 1) a[i] = rd32(A3 + (uint32_t)i * 4);
    else a[i] = rd32(A3 + (uint32_t)i * 8);
  }
  for (int i = n; i < 16; i++) a[i] = 0;
  // built-ins on java.lang.String
  if (!strcmp(m->cls, "java/lang/String")) {
    if (!strcmp(m->name, "<init>")) { int len; uint8_t *b = j_bytes(a[0], &len); return j_new_string((const char *)b, len); }
    if (!strcmp(m->name, "getBytes")) { int len; const char *s = j_string(obj, &len); return j_new_bytes((const uint8_t *)s, len); }
  }
  if (is_new) { uint32_t h = j_alloc(J_OBJ); strncpy(jo[h].name, m->cls, 63); plat_java(m->cls, m->name, m->sig, h, a); return h; }
  return plat_java(m->cls, m->name, m->sig, obj, a);
}

static void jni_trap(uint32_t idx) {
  uint32_t ret = 0;
  switch (idx) {
    case 4: ret = 0x10006; break;
    case 6: ret = j_class(GP(A1)); break;                       // FindClass
    case 15: case 228: ret = 0; break;                          // ExceptionOccurred / Check
    case 16: case 17: break;
    case 19: case 20: case 26: ret = 0; break;
    case 21: case 226: j_pin(A1); ret = A1; break;              // NewGlobalRef
    case 25: ret = A1; break;
    case 22: case 227: { JObj *o = j_get(A1); if (o) o->pinned = 0; break; }
    case 23: j_release(A1); break;                              // DeleteLocalRef
    case 28: ret = j_invoke(0, 1); break;                       // NewObject
    case 29: ret = j_invoke(1, 1); break;
    case 30: ret = j_invoke(2, 1); break;
    case 31: { JObj *o = j_get(A1); ret = j_class(o && o->type == J_STRING ? "java/lang/String" : o && o->type == J_OBJ ? o->name : "java/lang/Object"); break; }
    case 33: case 113: ret = j_method(A1, GP(A2), GP(A3)); break; // Get(Static)MethodID
    case 34: case 37: case 49: case 61: case 114: case 117: case 129: case 141: ret = j_invoke(0, 0); break;
    case 35: case 38: case 50: case 62: case 115: case 118: case 130: case 142: ret = j_invoke(1, 0); break;
    case 36: case 39: case 51: case 63: case 116: case 119: case 131: case 143: ret = j_invoke(2, 0); break;
    case 167: ret = j_new_string(GP(A1), -1); break;            // NewStringUTF
    case 168: case 164: { int l; j_string(A1, &l); ret = (uint32_t)l; break; }
    case 169: { JObj *o = j_get(A1); if (A2) wr8(A2, 0); ret = o ? o->gptr : 0; break; } // GetStringUTFChars
    case 170: break;
    case 171: { JObj *o = j_get(A1); ret = o ? (uint32_t)o->len : 0; break; }
    case 176: ret = j_new_bytes(0, (int)A1); break;             // NewByteArray
    case 184: case 222: { JObj *o = j_get(A1); if (A2) wr8(A2, 0); ret = o ? o->gptr : 0; break; }
    case 192: case 223: break;
    case 200: { JObj *o = j_get(A1); if (o) memcpy(mem + STK(0), mem + o->gptr + A2, A3); break; } // GetByteArrayRegion
    case 208: { JObj *o = j_get(A1); if (o) memcpy(mem + o->gptr + A2, mem + STK(0), A3); break; } // SetByteArrayRegion
    case 215: ret = 0; break;
    case 219: wr32(A1, g_vm); ret = 0; break;                   // GetJavaVM
    default: die("unimplemented JNI function #%u", idx);
  }
  R[0] = ret;
}
static void vm_trap(uint32_t idx) {
  switch (idx) {
    case 4: case 7: wr32(A1, g_env); R[0] = 0; break;           // AttachCurrentThread
    case 6: wr32(A1, g_env); R[0] = 0; break;                   // GetEnv
    case 5: R[0] = 0; break;
    default: die("unimplemented JavaVM function #%u", idx);
  }
}

// ---------------------------------------------------------------- zlib glue
#ifdef NATIVE
typedef struct { uint32_t g; z_stream z; int used; } ZS;
static ZS zs[16];
static ZS *z_find(uint32_t g, int create) {
  for (int i = 0; i < 16; i++) if (zs[i].used && zs[i].g == g) return &zs[i];
  if (create) for (int i = 0; i < 16; i++) if (!zs[i].used) { memset(&zs[i], 0, sizeof zs[i]); zs[i].used = 1; zs[i].g = g; return &zs[i]; }
  return 0;
}
static uint32_t z_inflate_init(uint32_t g, int wbits) { ZS *z = z_find(g, 1); return (uint32_t)inflateInit2(&z->z, wbits); }
static uint32_t z_inflate(uint32_t g, int flush) {
  ZS *z = z_find(g, 0); if (!z) return (uint32_t)-2;
  uint32_t ain = rd32(g + 4), aout = rd32(g + 16);
  z->z.next_in = mem + rd32(g); z->z.avail_in = ain; z->z.next_out = mem + rd32(g + 12); z->z.avail_out = aout;
  int r = inflate(&z->z, flush);
  uint32_t cin = ain - z->z.avail_in, cout = aout - z->z.avail_out;
  wr32(g, rd32(g) + cin); wr32(g + 4, z->z.avail_in); wr32(g + 8, rd32(g + 8) + cin);
  wr32(g + 12, rd32(g + 12) + cout); wr32(g + 16, z->z.avail_out); wr32(g + 20, rd32(g + 20) + cout);
  return (uint32_t)r;
}
static uint32_t z_inflate_end(uint32_t g) { ZS *z = z_find(g, 0); if (z) { inflateEnd(&z->z); z->used = 0; } return 0; }
static uint32_t z_crc32(uint32_t crc, uint32_t buf, uint32_t len) { return buf ? (uint32_t)crc32(crc, mem + buf, len) : (uint32_t)crc32(0, 0, 0); }
#else
static uint32_t z_inflate_init(uint32_t g, int wbits) { return inf_init(g, wbits); }
static uint32_t z_inflate(uint32_t g, int flush) { return inf_run(g, flush); }
static uint32_t z_inflate_end(uint32_t g) { return inf_end(g); }
static uint32_t z_crc32(uint32_t crc, uint32_t buf, uint32_t len) { return inf_crc32(crc, buf ? mem + buf : 0, len); }
#endif

// ---------------------------------------------------------------- libc imports
typedef void (*ImpFn)(void);
typedef struct { const char *name; ImpFn fn; } Imp;
static void ret64(double d) { uint64_t u; memcpy(&u, &d, 8); R[0] = (uint32_t)u; R[1] = (uint32_t)(u >> 32); }
static double arg_d01(void) { uint64_t u = R[0] | ((uint64_t)R[1] << 32); double d; memcpy(&d, &u, 8); return d; }

static void i_log(void) { char b[512]; ArgSrc s = {0, 3, 0, 0}; fmt_core(b, sizeof b, GP(A2), &s); logf_("[%s] %s", GP(A1), b); R[0] = 0; }
static void i_zero(void) { R[0] = 0; }
static void i_neg1(void) { R[0] = (uint32_t)-1; }
static void i_abort(void) { die("guest called abort/exit/cxa"); }
static void i_errno(void) { R[0] = errno_addr; }
static void i_malloc(void) { R[0] = g_malloc(A0); }
static void i_calloc(void) { uint32_t n = A0 * A1; uint32_t p = g_malloc(n); if (p) memset(mem + p, 0, n); R[0] = p; }
static void i_realloc(void) { R[0] = g_realloc(A0, A1); }
static void i_free(void) { g_free(A0); }
static void i_memcpy(void) { memmove(mem + A0, mem + A1, A2); }
static void i_memset(void) { memset(mem + A0, (int)A1, A2); }
static void i_memcmp(void) { R[0] = (uint32_t)memcmp(mem + A0, mem + A1, A2); }
static void i_memchr(void) { void *p = memchr(mem + A0, (int)A1, A2); R[0] = p ? (uint32_t)((uint8_t *)p - mem) : 0; }
static void i_strlen(void) { R[0] = (uint32_t)strlen(GP(A0)); }
static void i_strcpy(void) { strcpy(GP(A0), GP(A1)); }
static void i_strncpy(void) { strncpy(GP(A0), GP(A1), A2); }
static void i_strcat(void) { strcat(GP(A0), GP(A1)); }
static void i_strcmp(void) { R[0] = (uint32_t)strcmp(GP(A0), GP(A1)); }
static void i_strncmp(void) { R[0] = (uint32_t)strncmp(GP(A0), GP(A1), A2); }
static int lc(int c) { return c >= 'A' && c <= 'Z' ? c + 32 : c; }
static void i_strcasecmp(void) { const uint8_t *a = mem + A0, *b = mem + A1; while (*a && lc(*a) == lc(*b)) a++, b++; R[0] = (uint32_t)(lc(*a) - lc(*b)); }
static void i_strrchr(void) { char *p = strrchr(GP(A0), (int)A1); R[0] = p ? (uint32_t)((uint8_t *)p - mem) : 0; }
static void i_strdup(void) { R[0] = g_strdup(GP(A0)); }
static void i_atoi(void) { R[0] = (uint32_t)atoi(GP(A0)); }
static void i_strtoul(void) { char *e; uint32_t v = (uint32_t)strtoul(GP(A0), &e, (int)A2); if (A1) wr32(A1, (uint32_t)((uint8_t *)e - mem)); R[0] = v; }
static void i_strerror(void) { strcpy(GP(scratch_addr), "error"); R[0] = scratch_addr; }
static void i_sprintf(void) { ArgSrc s = {0, 2, 0, 0}; R[0] = (uint32_t)fmt_core(GP(A0), 1 << 20, GP(A1), &s); }
static void i_snprintf(void) { ArgSrc s = {0, 3, 0, 0}; R[0] = (uint32_t)fmt_core(GP(A0), (int)A1, GP(A2), &s); }
static void i_vsprintf(void) { ArgSrc s = {1, 0, A2, 0}; uint32_t o = A0; R[0] = (uint32_t)fmt_core(GP(A0), 1 << 20, GP(A1), &s); if (hle_trace > 1) logf_("  vsprintf -> %s", GP(o)); }
static void i_floor(void) { ret64(floor(arg_d01())); }
static void i_ceil(void) { ret64(ceil(arg_d01())); }
static void i_time(void) { uint32_t t = (uint32_t)(plat_time_ms() / 1000.0); if (A0) wr32(A0, t); R[0] = t; }
static void i_gettimeofday(void) { double ms = plat_time_ms(); uint32_t s = (uint32_t)(ms / 1000.0); wr32(A0, s); wr32(A0 + 4, (uint32_t)((ms - s * 1000.0) * 1000.0)); R[0] = 0; }
static void i_localtime(void) {
  uint32_t t = rd32(A0) + 9 * 3600; // KST
  uint32_t days = t / 86400, rem = t % 86400;
  int y = 1970; for (;;) { int dy = (y % 4 == 0 && (y % 100 || y % 400 == 0)) ? 366 : 365; if (days < (uint32_t)dy) break; days -= (uint32_t)dy; y++; }
  static const int md[12] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  int leap = (y % 4 == 0 && (y % 100 || y % 400 == 0)), mo = 0, yd = (int)days;
  for (;; mo++) { int d = md[mo] + (mo == 1 && leap); if (days < (uint32_t)d) break; days -= (uint32_t)d; }
  uint32_t a = tm_addr; memset(mem + a, 0, 48);
  wr32(a, rem % 60); wr32(a + 4, rem / 60 % 60); wr32(a + 8, rem / 3600); wr32(a + 12, days + 1); wr32(a + 16, (uint32_t)mo); wr32(a + 20, (uint32_t)(y - 1900));
  wr32(a + 24, (uint32_t)((t / 86400 + 4) % 7)); wr32(a + 28, (uint32_t)yd);
  R[0] = a;
}
static void i_mktime(void) {
  uint32_t a = A0; int y = (int)rd32(a + 20) + 1900, mo = (int)rd32(a + 16);
  static const int cum[12] = {0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334};
  int64_t days = (int64_t)(y - 1970) * 365 + (y - 1969) / 4 - (y - 1901) / 100 + (y - 1601) / 400 + cum[mo % 12] + (int)rd32(a + 12) - 1;
  if (mo > 1 && (y % 4 == 0 && (y % 100 || y % 400 == 0))) days++;
  R[0] = (uint32_t)(days * 86400 + (int)rd32(a + 8) * 3600 + (int)rd32(a + 4) * 60 + (int)rd32(a) - 9 * 3600);
}
static void i_fopen(void) { R[0] = v_open(GP(A0), GP(A1)); }
static void i_fclose(void) { v_close(A0); R[0] = 0; }
static void i_fread(void) { VOpen *o = v_get(A3); uint32_t sz = A1, n = A2; if (!o || !sz) { R[0] = 0; return; } R[0] = v_read(o, mem + A0, sz * n) / sz; }
static void i_fwrite(void) { VOpen *o = v_get(A3); uint32_t sz = A1, n = A2; if (!o || !sz) { R[0] = 0; return; } R[0] = v_write(o, mem + A0, sz * n) / sz; }
static void i_fseek(void) {
  VOpen *o = v_get(A0); if (!o) { R[0] = (uint32_t)-1; return; }
  int32_t off = (int32_t)A1; uint32_t base = A2 == 0 ? 0 : A2 == 1 ? o->pos : vf[o->file].size;
  o->pos = base + (uint32_t)off; o->eof = 0; R[0] = 0;
}
static void i_ftell(void) { VOpen *o = v_get(A0); R[0] = o ? o->pos : (uint32_t)-1; }
static void i_fileno(void) { VOpen *o = v_get(A0); R[0] = o ? 100 + (uint32_t)(o - vo) : (uint32_t)-1; }
static void i_fstat(void) { uint32_t i = A0 - 100; if (i < MAXO && vo[i].used) { fill_stat(A1, vf[vo[i].file].size, 0); R[0] = 0; } else R[0] = (uint32_t)-1; }
static void i_stat(void) {
  int fi = vfs_find(GP(A0));
  if (fi >= 0) { fill_stat(A1, vf[fi].size, 0); R[0] = 0; return; }
  const char *p = GP(A0); size_t l = strlen(p);
  if (l && (p[l - 1] == '/' || !strchr(p, '.'))) { fill_stat(A1, 0, 1); R[0] = 0; return; }
  wr32(errno_addr, 2); R[0] = (uint32_t)-1;
}
static void i_remove(void) { int fi = vfs_find(GP(A0)); if (fi >= 0) { vf[fi].used = 0; plat_file_saved(vf[fi].name, 0, 0); R[0] = 0; } else R[0] = (uint32_t)-1; }
static void i_rename(void) {
  int fi = vfs_find(GP(A0)); if (fi < 0) { R[0] = (uint32_t)-1; return; }
  int old = vfs_find(GP(A1)); if (old >= 0) vf[old].used = 0;
  plat_file_saved(vf[fi].name, 0, 0);
  strncpy(vf[fi].name, norm(GP(A1)), sizeof vf[fi].name - 1); plat_file_saved(vf[fi].name, vf[fi].data, vf[fi].size); R[0] = 0;
}
static void i_clearerr(void) { VOpen *o = v_get(A0); if (o) o->eof = 0; }
static void i_inflateInit2(void) { R[0] = z_inflate_init(A0, (int)A1); }
static void i_inflate(void) { R[0] = z_inflate(A0, (int)A1); }
static void i_inflateEnd(void) { R[0] = z_inflate_end(A0); }
static void i_crc32(void) { R[0] = z_crc32(A0, A1, A2); }
static uint32_t dl_trap(const char *name);
static void i_dlopen(void) { R[0] = 0x444C; }
static void i_dlsym(void) { R[0] = dl_trap(GP(A1)); }
static void i_pthread_create(void) { logf_("pthread_create(fn=%x %s) ignored", A2, hle_addr_name(A2, 0)); R[0] = 0; }
static void i_qsort(void) {
  uint32_t base = A0, n = A1, sz = A2, cmp = A3; if (n < 2 || !sz) return;
  uint8_t *tmp = malloc(sz); uint32_t t = g_malloc(sz);
  for (uint32_t gap = n / 2; gap; gap = gap == 2 ? 1 : gap * 5 / 11) {
    for (uint32_t i = gap; i < n; i++) {
      memcpy(mem + t, mem + base + i * sz, sz);
      uint32_t j = i;
      while (j >= gap && (int32_t)cpu_call(cmp, 2, base + (j - gap) * sz, t) > 0) { memcpy(mem + base + j * sz, mem + base + (j - gap) * sz, sz); j -= gap; }
      memcpy(mem + base + j * sz, mem + t, sz);
    }
  }
  g_free(t); free(tmp);
}
static void i_stack_chk_fail(void) { die("stack check failed"); }
static void i_gl(void);

static const Imp imps[] = {
  {"__android_log_print", i_log}, {"__errno", i_errno}, {"__stack_chk_fail", i_stack_chk_fail},
  {"__cxa_begin_cleanup", i_abort}, {"__cxa_call_unexpected", i_abort}, {"__cxa_type_match", i_abort}, {"abort", i_abort}, {"exit", i_abort},
  {"__gnu_Unwind_Find_exidx", i_zero}, {"__swbuf", i_zero},
  {"malloc", i_malloc}, {"calloc", i_calloc}, {"realloc", i_realloc}, {"free", i_free},
  {"memcpy", i_memcpy}, {"memmove", i_memcpy}, {"memset", i_memset}, {"memcmp", i_memcmp}, {"memchr", i_memchr},
  {"strlen", i_strlen}, {"strcpy", i_strcpy}, {"strncpy", i_strncpy}, {"strcat", i_strcat}, {"strcmp", i_strcmp}, {"strncmp", i_strncmp},
  {"strcasecmp", i_strcasecmp}, {"strrchr", i_strrchr}, {"strdup", i_strdup}, {"atoi", i_atoi}, {"strtoul", i_strtoul}, {"strerror", i_strerror},
  {"sprintf", i_sprintf}, {"snprintf", i_snprintf}, {"vsprintf", i_vsprintf}, {"floor", i_floor}, {"ceil", i_ceil},
  {"time", i_time}, {"gettimeofday", i_gettimeofday}, {"localtime", i_localtime}, {"mktime", i_mktime},
  {"fopen", i_fopen}, {"fclose", i_fclose}, {"fread", i_fread}, {"fwrite", i_fwrite}, {"fseek", i_fseek}, {"fseeko", i_fseek}, {"ftell", i_ftell}, {"ftello", i_ftell},
  {"fileno", i_fileno}, {"fstat", i_fstat}, {"stat", i_stat}, {"remove", i_remove}, {"rename", i_rename}, {"clearerr", i_clearerr},
  {"fdopen", i_zero}, {"close", i_zero}, {"mkdir", i_zero}, {"rmdir", i_zero}, {"chmod", i_zero}, {"umask", i_zero}, {"mkstemp", i_neg1},
  {"inflateInit2_", i_inflateInit2}, {"inflate", i_inflate}, {"inflateEnd", i_inflateEnd}, {"crc32", i_crc32},
  {"deflateInit2_", i_neg1}, {"deflate", i_neg1}, {"deflateEnd", i_zero}, {"zError", i_strerror},
  {"dlopen", i_dlopen}, {"dlsym", i_dlsym}, {"dlclose", i_zero}, {"pthread_create", i_pthread_create}, {"qsort", i_qsort},
  {"socket", i_neg1}, {"connect", i_neg1}, {"bind", i_neg1}, {"send", i_neg1}, {"sendto", i_neg1}, {"recv", i_neg1}, {"select", i_neg1},
  {"setsockopt", i_neg1}, {"shutdown", i_neg1}, {"gethostbyname", i_zero}, {"inet_addr", i_neg1}, {"inet_ntoa", i_strerror},
};
#define NIMPS ((int)(sizeof imps / sizeof imps[0]))

// trap index layout: [0, 0x400) libc imports, [0x400, 0x800) GL by name, [0x1000..) JNI, [0x2000..) JavaVM
#define T_GL 0x400
#define T_JNI 0x1000
#define T_VM 0x2000
static char gl_names[256][28]; static int ngl;
static uint32_t dl_trap(const char *name) {
  for (int i = 0; i < ngl; i++) if (!strcmp(gl_names[i], name)) return TRAP_BASE + (uint32_t)(T_GL + i) * 4;
  if (ngl >= 256) die("too many gl names");
  strncpy(gl_names[ngl], name, 27);
  return TRAP_BASE + (uint32_t)(T_GL + ngl++) * 4;
}
static uint32_t import_trap(const char *name) {
  if (name[0] == 'g' && name[1] == 'l' && name[2] >= 'A' && name[2] <= 'Z') return dl_trap(name);
  for (int i = 0; i < NIMPS; i++) if (!strcmp(imps[i].name, name)) return TRAP_BASE + (uint32_t)i * 4;
  logf_("WARNING: unresolved import %s", name);
  return TRAP_BASE + 0x3FF * 4;
}

static uint32_t acq_return(void);
static uint32_t txt_return(void);
void hle_trap(uint32_t pc) {
  uint32_t idx = (pc - TRAP_BASE) >> 2, lr = R[14];
  if (idx == 0x3F0) { R[15] = acq_return() & ~1u; return; }
  if (idx == 0x3F1) { R[15] = txt_return() & ~1u; return; }
  if (idx < (uint32_t)NIMPS) { if (hle_trace > 1) logf_("call %s(%x,%x,%x,%x)", imps[idx].name, A0, A1, A2, A3); imps[idx].fn(); }
  else if (idx >= T_GL && idx < (uint32_t)(T_GL + ngl)) {
    uint32_t a[8] = {A0, A1, A2, A3, STK(0), STK(1), STK(2), STK(3)};
    R[0] = plat_gl(gl_names[idx - T_GL], a);
  }
  else if (idx >= T_JNI && idx < T_JNI + 240) jni_trap(idx - T_JNI);
  else if (idx >= T_VM && idx < T_VM + 16) vm_trap(idx - T_VM);
  else die("bad trap %x", pc);
  R[15] = lr & ~1u;
}

// ---------------------------------------------------------------- game hooks (boss drops)
// Story bosses carry a drop group "id:w:a:b:c:d:e|id:w:..." (one full gear set for their level tier) and
// normally drop ONE entry of it. Hook: drop the whole set, and give each piece +2 when it is picked up.
int hle_pad_shift, hle_pad_shift_r;
typedef struct { uint32_t addr, orig; void (*fn)(void); } Hook;
static Hook hooks[24]; static int nhooks;
static uint16_t pend_id[64]; static uint8_t pend_n[64];
static struct { uint32_t item, lr; uint8_t bytes[152]; } restore[8]; static int nrestore;
#define T_ACQRET 0x3F0
int hle_boss_sets, hle_boss_plus, hle_boss_up = 9;
static void pend_add(uint32_t id) {
  for (int i = 0; i < 64; i++) if (pend_n[i] && pend_id[i] == id) { if (pend_n[i] < 250) pend_n[i]++; return; }
  for (int i = 0; i < 64; i++) if (!pend_n[i]) { pend_id[i] = (uint16_t)id; pend_n[i] = 1; return; }
}
void hle_test_pend(uint32_t id) { pend_add(id); }
static int pend_take(uint32_t id) { for (int i = 0; i < 64; i++) if (pend_n[i] && pend_id[i] == id) { pend_n[i]--; return 1; } return 0; }
// parse the boss group out of a drop definition; returns number of entries, fills out[][] with "id:a:b:c:d:e"
int hle_parse_boss_set(const char *def, char out[][48], uint32_t *ids, int max) {
  int n = 0; const char *p = def;
  while (*p && n < max) {
    const char *e = p; while (*e && *e != '|' && *e != '-' && *e != '#') e++;
    int colons = 0, ok = e > p; for (const char *q = p; q < e; q++) { if (*q == ':') colons++; else if (*q < '0' || *q > '9') ok = 0; }
    if (ok && colons == 6 && e - p < 44) {
      const char *c1 = p; while (*c1 != ':') c1++;           // end of id
      const char *c2 = c1 + 1; while (*c2 != ':') c2++;      // end of weight
      uint32_t id = (uint32_t)atoi(p); int dup = 0;
      for (int i = 0; i < n; i++) if (ids[i] == id) dup = 1;
      if (!dup) { int l = 0; for (const char *q = p; q < c1; q++) out[n][l++] = *q; for (const char *q = c2; q < e; q++) out[n][l++] = *q; out[n][l] = 0; ids[n++] = id; }
    }
    p = *e ? e + 1 : e;
  }
  return n;
}
static void boss_drop_hook(void) {
  uint32_t save[16]; memcpy(save, R, sizeof save);
  uint32_t arr = R[0], istr = rd32(R[13] + 0x4c);
  uint32_t fGet = hle_sym("ISTR_GetPtr"), fNew = hle_sym("ISTR_New2"), fAdd = hle_sym("IA_AddItem"), fCnt = hle_sym("IA_GetCount"), fAt = hle_sym("IA_Get");
  if (arr && istr && fGet && fNew && fAdd && fCnt && fAt) {
    uint32_t defp = cpu_call(fGet, 1, istr);
    static char set[12][48]; uint32_t ids[12];
    int n = defp ? hle_parse_boss_set(GP(defp), set, ids, 12) : 0;
    if (n >= 2) {
      uint32_t cnt = cpu_call(fCnt, 1, arr), buf = g_malloc(64);
      for (int i = 0; i < n; i++) {
        int have = 0;
        for (uint32_t k = 0; k < cnt && !have; k++) { uint32_t s = cpu_call(fAt, 2, arr, k); uint32_t sp_ = s ? cpu_call(fGet, 1, s) : 0; if (sp_ && (uint32_t)atoi(GP(sp_)) == ids[i]) have = 1; }
        if (!have) { strcpy(GP(buf), set[i]); uint32_t ns = cpu_call(fNew, 1, buf); cpu_call(fAdd, 2, arr, ns); }
        pend_add(ids[i]);
      }
      g_free(buf); hle_boss_sets++;
    }
  }
  memcpy(R, save, sizeof save);
}
// Best options for a boss-dropped piece: epic grade, all three option slots filled with top-level souls at max value.
// Which soul fits which equipment is decided by the game's own IsMountSoul.
static struct { int ok; uint8_t cat, max; } soulinfo[30];   // Lv4 soul table ids 5120..5149
static int soul_loaded;
static void load_souls(void) {
  uint32_t fLoad = hle_sym("IItem_Load"), fDel = hle_sym("IItem_Delete"); soul_loaded = 1;
  if (!fLoad || !fDel) return;
  for (int i = 0; i < 30; i++) {
    uint32_t it = cpu_call(fLoad, 1, 5120 + i);
    if (it && rd8(it) == 3 && rd16(it + 2) == 5120 + i) { soulinfo[i].ok = 1; soulinfo[i].cat = rd8(it + 78); soulinfo[i].max = rd8(it + 0x51); }
    if (it) cpu_call(fDel, 1, it);
  }
}
static void best_options(uint32_t it) {
  static const uint16_t p_sword[] = {5120, 5130, 5123, 5131, 5132, 5124, 5140, 0}, p_gun[] = {5121, 5130, 5123, 5131, 5132, 5124, 5142, 0};
  static const uint16_t p_magic[] = {5122, 5130, 5123, 5126, 5132, 5125, 5144, 0}, p_armor[] = {5134, 5141, 5136, 5135, 5138, 5133, 5137, 0};
  static const uint16_t p_acc[] = {5130, 5148, 5149, 5140, 5141, 5146, 0};
  uint32_t fMount = hle_sym("IEO_Player_IsMountSoul"), fReg = hle_sym("IRegSoul_Get");
  if (!fMount || !fReg) return;
  if (!soul_loaded) load_souls();
  int type = (int8_t)rd8(it + 4); if (type < 0 || type > 6) return;
  int magic = (int16_t)rd16(it + 74 + 7 * 2) > (int16_t)rd16(it + 74 + 5 * 2) && (int16_t)rd16(it + 74 + 7 * 2) > (int16_t)rd16(it + 74 + 6 * 2);
  const uint16_t *pref = type == 2 ? (magic ? p_magic : p_sword) : type == 4 ? (magic ? p_magic : p_gun) : type == 6 ? p_acc : p_armor;
  uint32_t fake = g_malloc(96); memset(mem + fake, 0, 96);
  uint16_t pick[3]; int n = 0;
  for (int pass = 0; pass < 2 && n < 3; pass++) {
    for (int k = 0; n < 3 && (pass ? k < 30 : pref[k] != 0); k++) {
      uint16_t id = pass ? (uint16_t)(5120 + k) : pref[k]; int idx = id - 5120, dup = 0;
      if (idx < 0 || idx >= 30 || !soulinfo[idx].ok) continue;
      for (int j = 0; j < n; j++) if (pick[j] == id) dup = 1;
      if (dup) continue;
      wr8(fake + 78, soulinfo[idx].cat);
      if (cpu_call(fMount, 2, it, fake)) pick[n++] = id;
    }
  }
  g_free(fake);
  if (!n) return;
  wr8(it + 5, 3);
  for (int i = 0; i < 3; i++) {
    uint32_t reg = i < n ? cpu_call(fReg, 1, pick[i]) : 0;
    wr32(it + 0x84 + (uint32_t)i * 4, reg); wr16(it + 144 + (uint32_t)i * 2, i < n && reg ? soulinfo[pick[i] - 5120].max : 0);
  }
}
static void acq_hook(void) {
  uint32_t it = R[1];
  // a soul bought in the local shop: give it the highest value it can roll
  if ((R[14] == so_base + 0x7e7f4 || R[14] == so_base + 0x7e910) && it > heap_start && it < heap_top && rd8(it) == 3 && rd8(it + 0x51) >= rd8(it + 0x50)) {
    if (hle_trace) logf_("shop soul %d value %d -> %d (range %d..%d)", rd16(it + 2), rd16(it + 82), rd8(it + 0x51), rd8(it + 0x50), rd8(it + 0x51));
    wr16(it + 82, rd8(it + 0x51));
  }
  if (it > heap_start && it < heap_top && rd8(it) == 1 && nrestore < 8 && pend_take(rd16(it + 2))) {
    uint32_t save[16]; memcpy(save, R, sizeof save);
    restore[nrestore].item = it; memcpy(restore[nrestore].bytes, mem + it, 152); restore[nrestore].lr = save[14]; nrestore++;
    if (rd8(it + 0x6c) < hle_boss_up + 1) wr8(it + 0x6c, (uint8_t)(hle_boss_up + 1));   // upgrade count is stored as count+1
    best_options(it);
    memcpy(R, save, sizeof save);
    if (rd8(it + 5) == 3 && rd32(it + 0x84)) R[3] = 0;   // options are already set: skip the game's random roll
    R[14] = TRAP_BASE + T_ACQRET * 4;             // come back to us when AcqItem2 returns, to undo the template change
    hle_boss_plus++;
  }
}
void hle_frame_end(void) { }

// ---- hi-res text: record every glyph draw (with the pixels before/after), so the host can tell which
// text is still visible at the end of the frame, erase the low-res copy and redraw it sharp on top.
uint32_t hle_fb; int hle_fb_w, hle_fb_h;
typedef struct { int32_t id, x, y, color, alpha, cl, ct, cr, cb, rx, ry, rw, rh; uint32_t pre, post; int vis; } TxtDraw;
#define MAXTXT 600
static TxtDraw txt[MAXTXT]; static int ntxt, txt_cur = -1; static uint32_t txt_lr;
static uint8_t *txt_arena; static uint32_t txt_used;
#define TXT_ARENA (3u << 20)
#define T_TXTRET 0x3F1
static void rect_copy(uint8_t *dst, const uint8_t *fbp, const TxtDraw *t) {
  for (int r = 0; r < t->rh; r++) memcpy(dst + r * t->rw * 2, fbp + ((t->ry + r) * hle_fb_w + t->rx) * 2, (size_t)t->rw * 2);
}
// glyph pointer -> text id (the glyph struct itself must stay untouched: the game uses all of its fields)
#define GMAP 8192
static uint32_t gmap_key[GMAP]; static uint16_t gmap_val[GMAP];
void hle_glyph_tag(uint32_t id) {
  uint32_t var = rd32(so_base + 0xfee7c + 0x5e0); if (var < so_base || var >= heap_top) return;
  uint32_t g = rd32(var); if (!g) return;
  uint32_t h = (g >> 3) & (GMAP - 1);
  for (int i = 0; i < GMAP; i++, h = (h + 1) & (GMAP - 1)) if (!gmap_key[h] || gmap_key[h] == g) { gmap_key[h] = g; gmap_val[h] = (uint16_t)id; return; }
}
static int glyph_id(uint32_t g) {
  uint32_t h = (g >> 3) & (GMAP - 1);
  for (int i = 0; i < GMAP; i++, h = (h + 1) & (GMAP - 1)) { if (!gmap_key[h]) return -1; if (gmap_key[h] == g) return gmap_val[h] == 0xffff ? -1 : gmap_val[h]; }
  return -1;
}
static void txt_hook(void) {
  uint32_t g = R[0]; txt_cur = -1;
  int gid = hle_fb && g ? glyph_id(g) : -1;
  if (gid < 0 || ntxt >= MAXTXT) return;
  if (!txt_arena) txt_arena = malloc(TXT_ARENA);
  TxtDraw *t = &txt[ntxt];
  t->id = gid; t->x = (int32_t)R[2]; t->y = (int32_t)R[3] - (int32_t)R[1];
  t->color = (int32_t)(STK(0) & 0xffff); t->alpha = (int32_t)STK(1);
  t->cl = (int32_t)STK(2); t->ct = (int32_t)STK(3); t->cr = (int32_t)STK(4); t->cb = (int32_t)STK(5);
  int x0 = t->x, y0 = t->y, x1 = t->x + (int32_t)rd32(g + 4), y1 = t->y + (int32_t)rd32(g + 8);
  if (x0 < t->cl) x0 = t->cl; if (y0 < t->ct) y0 = t->ct; if (x1 > t->cr + 1) x1 = t->cr + 1; if (y1 > t->cb + 1) y1 = t->cb + 1;
  if (x0 < 0) x0 = 0; if (y0 < 0) y0 = 0; if (x1 > hle_fb_w) x1 = hle_fb_w; if (y1 > hle_fb_h) y1 = hle_fb_h;
  if (x1 <= x0 || y1 <= y0) return;
  t->rx = x0; t->ry = y0; t->rw = x1 - x0; t->rh = y1 - y0; t->vis = 0;
  uint32_t need = (uint32_t)(t->rw * t->rh * 2);
  if (txt_used + need * 2 > TXT_ARENA) return;
  t->pre = txt_used; t->post = txt_used + need; txt_used += need * 2;
  rect_copy(txt_arena + t->pre, mem + hle_fb, t);
  txt_cur = ntxt++; txt_lr = R[14]; R[14] = TRAP_BASE + T_TXTRET * 4;
}
static uint32_t txt_return(void) { if (txt_cur >= 0) rect_copy(txt_arena + txt[txt_cur].post, mem + hle_fb, &txt[txt_cur]); txt_cur = -1; return txt_lr; }
void hle_txt_begin(void) { ntxt = 0; txt_used = 0; txt_cur = -1; }
// work on a copy of the frame: newest draw first; a draw whose pixels are untouched since it was made is "visible"
int hle_txt_resolve(uint8_t *frame, int32_t *out, int max) {
  for (int i = ntxt - 1; i >= 0; i--) {
    TxtDraw *t = &txt[i]; int same = 1;
    for (int r = 0; r < t->rh && same; r++) same = !memcmp(txt_arena + t->post + r * t->rw * 2, frame + ((t->ry + r) * hle_fb_w + t->rx) * 2, (size_t)t->rw * 2);
    t->vis = same;
    if (same) for (int r = 0; r < t->rh; r++) memcpy(frame + ((t->ry + r) * hle_fb_w + t->rx) * 2, txt_arena + t->pre + r * t->rw * 2, (size_t)t->rw * 2);
  }
  int n = 0;
  for (int i = 0; i < ntxt && n < max; i++) if (txt[i].vis) { memcpy(out + n * 9, &txt[i], 9 * sizeof(int32_t)); n++; }
  return n;
}
static uint32_t acq_return(void) { if (nrestore <= 0) die("acq return underflow"); nrestore--; memcpy(mem + restore[nrestore].item, restore[nrestore].bytes, 152); return restore[nrestore].lr; }
void hle_hook(uint32_t pc) {
  for (int i = 0; i < nhooks; i++) if (hooks[i].addr == pc) { uint32_t orig = hooks[i].orig; hooks[i].fn(); arm_exec(orig, pc); return; }
  die("unknown hook at %x", pc);
}
static void pad_hook(void) { R[9] += (uint32_t)hle_pad_shift; R[11] += (uint32_t)hle_pad_shift; }
static void pad_r_hook(void) { R[1] -= (uint32_t)hle_pad_shift_r; R[10] -= (uint32_t)hle_pad_shift_r; R[8] -= (uint32_t)hle_pad_shift_r; }
// growth rules: exp x2.5 (monster kills and quest rewards), +5 stat points and +10 skill points per level
int hle_free_shop = 1, hle_wing_toggle = 1, hle_buff_forever = 1;
int hle_exp_x10 = 25, hle_stat_per_lv = 10, hle_skill_per_lv = 10;
static void exp_hook(void) { if ((int32_t)R[3] > 0) R[3] = (uint32_t)((int32_t)R[3] * hle_exp_x10 / 10); }
static void qexp_hook(void) { if ((int32_t)R[4] > 0) R[4] = (uint32_t)((int32_t)R[4] * hle_exp_x10 / 10); }
static void install_hook2(uint32_t addr, uint32_t expect, uint32_t run, void (*fn)(void));
// local shop tables in the game's data, reached through the GOT: display item, price, item given, count (19 entries each).
// They are replaced by larger tables of our own so that the list can be longer.
#define GOT_BASE 0xfee7c
#define SHOP_DP 0x10074c
#define SHOP_MONEY 0x100774
#define SHOP_ITEM 0x10079c
#define SHOP_CNT 0x1007c4
#define SHOP_MAX 64
static int shop_cash; static uint16_t shop_keep[3][19]; static uint32_t shop_tbl;
static void shop_cash_hook(void) { shop_cash = 1; R[0] = 48; }
static void shop_cubic_hook(void) { shop_cash = 0; }
static void shop_list_hook(void) {
  static const uint16_t pack_dp[6] = {5633, 5634, 5635, 5636, 5849, 5850}, pack_n[6] = {20, 45, 70, 95, 170, 250};
  if (!shop_tbl) {
    for (int i = 0; i < 19; i++) { shop_keep[0][i] = rd16(so_base + SHOP_DP + 2 * i); shop_keep[1][i] = rd16(so_base + SHOP_ITEM + 2 * i); shop_keep[2][i] = rd16(so_base + SHOP_CNT + 2 * i); }
    shop_tbl = g_malloc(4 * SHOP_MAX * 2);
    wr32(so_base + GOT_BASE + 0x984, shop_tbl); wr32(so_base + GOT_BASE + 0x734, shop_tbl + SHOP_MAX * 2);
    wr32(so_base + GOT_BASE + 0x4c8, shop_tbl + SHOP_MAX * 4); wr32(so_base + GOT_BASE + 0x1298, shop_tbl + SHOP_MAX * 6);
  }
  uint32_t dp = shop_tbl, money = shop_tbl + SHOP_MAX * 2, item = shop_tbl + SHOP_MAX * 4, cnt = shop_tbl + SHOP_MAX * 6; int n = 0;
#define SHOP_ADD(d, it, c) do { wr16(dp + 2 * n, (uint16_t)(d)); wr16(item + 2 * n, (uint16_t)(it)); wr16(cnt + 2 * n, (uint16_t)(c)); wr16(money + 2 * n, 0); n++; } while (0)
  if (shop_cash) { for (int i = 0; i < 6; i++) SHOP_ADD(pack_dp[i], 5632, pack_n[i]); }
  else {
    for (int i = 0; i < 19; i++) SHOP_ADD(shop_keep[0][i], shop_keep[1][i], i >= 15 ? 100 : shop_keep[2][i]);   // potions: 100 per purchase
    for (int id = 5120; id <= 5149; id++) SHOP_ADD(id, id, 1);                                                  // every top-tier soul
    for (int id = 5376; id <= 5378; id++) SHOP_ADD(id, id, 1);
  }
  wr32(so_base + 0x7de64, 0xe3560000 | (uint32_t)n);   // number of entries listed
}
static void shop_soul_label_hook(void) { uint32_t it = R[0]; if (it > heap_start && it < heap_top && rd8(it) == 3 && rd8(it + 0x51) >= rd8(it + 0x50)) wr16(it + 82, rd8(it + 0x51)); }
// quest guide: where the player is and which quests are open (read-only)
int hle_cur_map(void) {
  uint32_t G = rd32(so_base + GOT_BASE + 0x4f4); if (!G || G >= heap_top) return -1;
  uint32_t map = rd32(G + 0x98); if (map <= heap_start || map >= heap_top) return -1;
  return (int16_t)rd16(map);
}
int hle_quest_ids(int32_t *out, int max) {
  uint32_t fp = hle_sym("IGM_GetPlayerGObject"), fc = hle_sym("IA_GetCount"), fg = hle_sym("IA_Get"); if (!fp || !fc || !fg) return 0;
  uint32_t save[16]; memcpy(save, R, sizeof save); int n = 0;
  uint32_t pl = cpu_call(fp, 1, 0);
  if (pl > heap_start && pl < heap_top) {
    uint32_t pd = rd32(pl + 0x40), arr = pd > heap_start && pd < heap_top ? rd32(pd + 0x3a8) : 0;
    if (arr > heap_start && arr < heap_top) {
      int c = (int)cpu_call(fc, 1, arr);
      for (int i = 0; i < c && n < max; i++) { uint32_t q = cpu_call(fg, 2, arr, i); if (q > heap_start && q < heap_top) out[n++] = rd16(q); }
    }
  }
  memcpy(R, save, sizeof save); return n;
}
// wing mode (the gauge skill): usable any time, stays on until its button is pressed again
static int wing_off;
static void wing_tick_hook(void) { int t = (int16_t)R[5]; if (wing_off) { if (t <= 0) wing_off = 0; } else if (t < 4) R[5] = (uint32_t)(t + 300); }
static void wing_btn_hook(void) { uint32_t pd = R[10]; if ((int16_t)rd16(pd + 0x3ea) > 0) { wr16(pd + 0x3ea, 1); wing_off = 1; R[1] = 0; } }
// buffs (def/regen/crit/atk/move/shield up) never run out: give back the tick the timer is about to take
static void buff_hook(void) {
  uint32_t save[16]; memcpy(save, R, sizeof save);
  uint32_t arr = R[0], fCnt = hle_sym("IA_GetCount"), fAt = hle_sym("IA_Get");
  if (arr && fCnt && fAt) {
    uint32_t n = cpu_call(fCnt, 1, arr);
    for (uint32_t i = 0; i < n && i < 32; i++) {
      uint32_t e = cpu_call(fAt, 2, arr, i); if (!e) continue;
      uint8_t ty = rd8(e); int t = (int16_t)rd16(e + 4);
      if ((ty <= 1 || (ty >= 4 && ty <= 7) || ty == 21) && t > 0 && t < 30000) wr16(e + 4, (uint16_t)(t + 1));
    }
  }
  memcpy(R, save, sizeof save);
}
// run = the instruction executed after the handler (normally the one that was replaced)
static void install_hook2(uint32_t addr, uint32_t expect, uint32_t run, void (*fn)(void)) {
  if (rd32(addr) != expect || nhooks >= 24) { logf_("hook at %x skipped (code differs)", addr); return; }
  hooks[nhooks].addr = addr; hooks[nhooks].orig = run; hooks[nhooks].fn = fn; nhooks++;
  wr32(addr, 0xE7F000F0);
}
static void install_hook(uint32_t addr, uint32_t expect, void (*fn)(void)) { install_hook2(addr, expect, expect, fn); }

// ---------------------------------------------------------------- loader
void hle_init(uint32_t mem_bytes) {
  mem_size = mem_bytes;
  if (!mem) mem = calloc(1, mem_bytes);
  heap_start = heap_top = 0x00400000; heap_end = mem_bytes - 0x00200000;
  R[13] = mem_bytes - 0x1000;
  errno_addr = g_malloc(16); tm_addr = g_malloc(64); scratch_addr = g_malloc(256);
  // fake JNIEnv / JavaVM
  uint32_t tbl = g_malloc(240 * 4); for (uint32_t i = 0; i < 240; i++) wr32(tbl + i * 4, TRAP_BASE + (T_JNI + i) * 4);
  g_env = g_malloc(8); wr32(g_env, tbl);
  uint32_t vt = g_malloc(16 * 4); for (uint32_t i = 0; i < 16; i++) wr32(vt + i * 4, TRAP_BASE + (T_VM + i) * 4);
  g_vm = g_malloc(8); wr32(g_vm, vt);
}

void hle_load_so(const uint8_t *f, uint32_t size) {
  (void)size; so_file = f;
  uint32_t phoff, shoff; uint16_t phnum, shnum, shstr;
  memcpy(&phoff, f + 28, 4); memcpy(&shoff, f + 32, 4); memcpy(&phnum, f + 44, 2); memcpy(&shnum, f + 48, 2); memcpy(&shstr, f + 50, 2);
  uint32_t dyn = 0, dynsz = 0;
  for (int i = 0; i < phnum; i++) {
    const uint8_t *p = f + phoff + i * 32; uint32_t type, off, va, fsz, msz;
    memcpy(&type, p, 4); memcpy(&off, p + 4, 4); memcpy(&va, p + 8, 4); memcpy(&fsz, p + 16, 4); memcpy(&msz, p + 20, 4);
    if (type == 1) { memcpy(mem + so_base + va, f + off, fsz); memset(mem + so_base + va + fsz, 0, msz - fsz); }
    if (type == 2) { dyn = va; dynsz = msz; }
  }
  uint32_t rel = 0, relsz = 0, jmprel = 0, pltsz = 0, symtab = 0, strtab = 0, hash = 0;
  for (uint32_t o = 0; o < dynsz; o += 8) {
    uint32_t tag = rd32(so_base + dyn + o), val = rd32(so_base + dyn + o + 4);
    switch (tag) { case 17: rel = val; break; case 18: relsz = val; break; case 23: jmprel = val; break; case 2: pltsz = val; break; case 6: symtab = val; break; case 5: strtab = val; break; case 4: hash = val; break; }
  }
  dynsym_off = symtab; dynstr_off = strtab; dynsym_cnt = rd32(so_base + hash + 4);
  for (int pass = 0; pass < 2; pass++) {
    uint32_t tb = pass ? jmprel : rel, ts = pass ? pltsz : relsz;
    for (uint32_t o = 0; o < ts; o += 8) {
      uint32_t off = rd32(so_base + tb + o), info = rd32(so_base + tb + o + 4), type = info & 0xFF, si = info >> 8;
      uint32_t where = so_base + off;
      if (type == 23) { wr32(where, rd32(where) + so_base); continue; }
      const uint8_t *s = f + symtab + si * 16; uint32_t nm, val; uint16_t shndx;
      memcpy(&nm, s, 4); memcpy(&val, s + 4, 4); memcpy(&shndx, s + 14, 2);
      const char *name = (const char *)f + strtab + nm; uint32_t target;
      if (shndx) target = so_base + val;
      else if (!strcmp(name, "__stack_chk_guard")) { target = g_malloc(8); wr32(target, 0xDEADBEEF); }
      else if ((s[12] >> 4) == 2 && !val && !strlen(name)) target = 0;
      else target = import_trap(name);
      if (type == 2) wr32(where, rd32(where) + target);
      else if (type == 21 || type == 22) wr32(where, target);
      else die("unsupported reloc type %u", type);
    }
  }
  // full symbol table for diagnostics
  for (int i = 0; i < shnum; i++) {
    const uint8_t *sh = f + shoff + i * 40; uint32_t type, off, sz, link;
    memcpy(&type, sh + 4, 4); memcpy(&off, sh + 16, 4); memcpy(&sz, sh + 20, 4); memcpy(&link, sh + 24, 4);
    if (type != 2) continue;
    uint32_t stroff; memcpy(&stroff, f + shoff + link * 40 + 16, 4);
    syms = malloc(sizeof(Sym) * (sz / 16));
    for (uint32_t k = 0; k < sz / 16; k++) {
      const uint8_t *s = f + off + k * 16; uint32_t nm, val, ssz; uint16_t shndx;
      memcpy(&nm, s, 4); memcpy(&val, s + 4, 4); memcpy(&ssz, s + 8, 4); memcpy(&shndx, s + 14, 2);
      if (!shndx || (s[12] & 15) != 2) continue;
      syms[nsyms].addr = so_base + val; syms[nsyms].size = ssz; syms[nsyms].name = (const char *)f + stroff + nm; nsyms++;
    }
  }
  // move the on-screen direction pad to the right by hle_pad_shift game pixels (constants in TouchKeyPad_SetKeyPadScale)
  if (hle_pad_shift > 0 && hle_pad_shift <= 60 && rd32(so_base + 0x980c8) == 0xe3a0903c && rd32(so_base + 0x980cc) == 0xe3a0b01e &&
      rd32(so_base + 0x9810c) == 0xe3a01000 && rd32(so_base + 0x9814c) == 0xe3a01000 && rd32(so_base + 0x981a0) == 0xe3a01000) {
    uint32_t n = (uint32_t)hle_pad_shift;
    wr32(so_base + 0x980c8, 0xe3a09000 | (60 + n)); wr32(so_base + 0x980cc, 0xe3a0b000 | (30 + n));
    wr32(so_base + 0x9810c, 0xe3a01000 | n); wr32(so_base + 0x9814c, 0xe3a01000 | n); wr32(so_base + 0x981a0, 0xe3a01000 | n);
    install_hook(so_base + 0x98540, 0xeafffee6, pad_hook);   // keypad-size-option path: right/down button x are computed, add the shift there
  }
  // move the attack buttons (right side) to the left by hle_pad_shift_r: their base x sits in r1/r10/r8 at this point
  if (hle_pad_shift_r > 0 && hle_pad_shift_r <= 60) install_hook(so_base + 0x980e0, 0xe594002c, pad_r_hook);
  if (hle_exp_x10 != 10) {
    install_hook(so_base + 0x374a0, 0xe3530000, exp_hook);    // Monster_Run: r3 = exp for this kill, just before it is added
    install_hook(so_base + 0x47b44, 0xe5960188, qexp_hook);   // Player_GiveQuest: r4 = quest exp reward
  }
  if (rd32(so_base + 0x4cfcc) == 0xe28a1002 && hle_stat_per_lv > 0 && hle_stat_per_lv < 256) wr32(so_base + 0x4cfcc, 0xe28a1000 | (uint32_t)hle_stat_per_lv);   // level up: stat points
  if (rd32(so_base + 0x4cfe4) == 0xe2825001 && hle_skill_per_lv > 0 && hle_skill_per_lv < 256) wr32(so_base + 0x4cfe4, 0xe2825000 | (uint32_t)hle_skill_per_lv); // level up: skill points
  if (hle_free_shop && rd32(so_base + 0x7de64) == 0xe3560013 && rd16(so_base + 0x100774) == 60 && rd32(so_base + GOT_BASE + 0x984) == so_base + SHOP_DP && rd32(so_base + GOT_BASE + 0x1298) == so_base + SHOP_CNT) {
    // SHOP button: "cash shop" went to the (dead) billing server. Now both choices open the built-in local shop,
    // the cash one listing the cubic packs, the cubic one its 19 items; everything costs 0, potions come 100 at a time.
    install_hook2(so_base + 0x60c28, 0xebff43ce, 0xeaffffd2, shop_cash_hook);   // cash choice  -> continue at 0x60b78 (open local shop)
    install_hook(so_base + 0x60b74, 0xe3a00030, shop_cubic_hook);               // cubic choice
    install_hook(so_base + 0x7de04, 0xe3a0b007, shop_list_hook);                // just before the shop list is built
    install_hook(so_base + 0x7de3c, 0xe798100b, shop_soul_label_hook);               // listed souls show the value they will have
    if (rd32(so_base + 0x7e84c) == 0xebfeccc5) wr32(so_base + 0x7e84c, 0xea000010);   // after a purchase: no buy-log to the dead server, go straight to "purchase complete"
    if (!memcmp(mem + so_base + 0xf6304, "%s X 10", 8)) memcpy(mem + so_base + 0xf6304, "%s X100", 8);   // potion labels in the shop
    if (!memcmp(mem + so_base + 0xf630c, "%s X 2", 7)) memcpy(mem + so_base + 0xf630c, "%sX100", 7);
    if (rd32(so_base + 0x7da08) == 0x93a05001 && rd32(so_base + 0x7da0c) == 0x9a000002) { wr32(so_base + 0x7da08, 0xe3a05000); wr32(so_base + 0x7da0c, 0xea00035d); }   // cubic packs: no payment prompt, hand them over like any other item
  }
  if (hle_wing_toggle && rd32(so_base + 0x61dc8) == 0x1affffe1 && rd32(so_base + 0x61ddc) == 0x1affffdc && rd32(so_base + 0x4bfd0) == 0x1afffe20 && rd32(so_base + 0x61d50) == 0x0a00001d) {
    wr32(so_base + 0x61d50, 0xea00001d); wr32(so_base + 0x61dc8, 0xe1a00000); wr32(so_base + 0x61ddc, 0xe1a00000);   // wing button: shown without a full gauge, and while the mode is on
    wr32(so_base + 0x4bfd0, 0xe1a00000);                                        // activation no longer needs a full gauge
    install_hook(so_base + 0x4b070, 0xe18450bb, wing_tick_hook);                // the mode timer never reaches 0 by itself
    install_hook(so_base + 0x60f18, 0xe5ca13ec, wing_btn_hook);                 // pressing the button while it is on turns it off
  }
  if (hle_buff_forever) install_hook(so_base + 0x4bb34, 0xebff7233, buff_hook); // Player_Run: just before the buff timers tick
  // skill window: a skill can be raised with skill points alone (no character-level or prerequisite-skill check)
  if (rd32(so_base + 0x6f140) == 0xe1d130f0 && rd32(so_base + 0x6f144) == 0xe3022717) { wr32(so_base + 0x6f140, 0xe3a00001); wr32(so_base + 0x6f144, 0xe12fff1e); }
  // berserker mode (buff 21): no HP cut when it is cast, and potions stay usable while it is on
  if (hle_buff_forever && rd32(so_base + 0x5133c) == 0xebffa9cb && rd32(so_base + 0x4563c) == 0x1affffee) { wr32(so_base + 0x5133c, 0xe1a00000); wr32(so_base + 0x4563c, 0xe1a00000); }
  // boss drop hooks (only when this exact game build is loaded)
  install_hook(so_base + 0x332d0, 0xe59d802c, boss_drop_hook);   // Monster_DropItem: right after GetDropIdArray returns (r0 = drop array)
  install_hook(so_base + 0x47088, 0xe92d4ff0, acq_hook);
  install_hook(so_base + 0xa4a4c, 0xe92d0ff0, txt_hook);         // Glyph_DrawSelf entry         // Player_AcqItem2 entry (r1 = item)
}
