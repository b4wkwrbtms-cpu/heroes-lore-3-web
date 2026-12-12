#include <string.h>
#include <stdlib.h>
#include <stdint.h>
void *memcpy(void *d, const void *s, size_t n) { return __builtin_memcpy(d, s, n); }
void *memmove(void *d, const void *s, size_t n) { return __builtin_memmove(d, s, n); }
void *memset(void *d, int c, size_t n) { return __builtin_memset(d, c, n); }
int memcmp(const void *a, const void *b, size_t n) { const unsigned char *x = a, *y = b; for (; n; n--, x++, y++) if (*x != *y) return *x - *y; return 0; }
void *memchr(const void *s, int c, size_t n) { const unsigned char *p = s; for (; n; n--, p++) if (*p == (unsigned char)c) return (void *)p; return 0; }
size_t strlen(const char *s) { const char *p = s; while (*p) p++; return (size_t)(p - s); }
char *strcpy(char *d, const char *s) { char *r = d; while ((*d++ = *s++)); return r; }
char *strncpy(char *d, const char *s, size_t n) { size_t i = 0; for (; i < n && s[i]; i++) d[i] = s[i]; for (; i < n; i++) d[i] = 0; return d; }
char *strcat(char *d, const char *s) { strcpy(d + strlen(d), s); return d; }
int strcmp(const char *a, const char *b) { while (*a && *a == *b) a++, b++; return (unsigned char)*a - (unsigned char)*b; }
int strncmp(const char *a, const char *b, size_t n) { for (; n; n--, a++, b++) { if (*a != *b) return (unsigned char)*a - (unsigned char)*b; if (!*a) return 0; } return 0; }
char *strchr(const char *s, int c) { for (;; s++) { if (*s == (char)c) return (char *)s; if (!*s) return 0; } }
char *strrchr(const char *s, int c) { const char *r = 0; for (;; s++) { if (*s == (char)c) r = s; if (!*s) return (char *)r; } }
char *strstr(const char *h, const char *n) { size_t l = strlen(n); for (; *h; h++) if (!strncmp(h, n, l)) return (char *)h; return l ? 0 : (char *)h; }
unsigned long strtoul(const char *s, char **e, int base) {
  while (*s == ' ') s++;
  if (base == 0) { base = 10; if (s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) { base = 16; s += 2; } }
  else if (base == 16 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) s += 2;
  unsigned long v = 0;
  for (;; s++) { int d = *s >= '0' && *s <= '9' ? *s - '0' : *s >= 'a' && *s <= 'z' ? *s - 'a' + 10 : *s >= 'A' && *s <= 'Z' ? *s - 'A' + 10 : 99; if (d >= base) break; v = v * (unsigned long)base + (unsigned long)d; }
  if (e) *e = (char *)s; return v;
}
int atoi(const char *s) { while (*s == ' ') s++; int neg = 0; if (*s == '-') { neg = 1; s++; } else if (*s == '+') s++; int v = 0; while (*s >= '0' && *s <= '9') v = v * 10 + (*s++ - '0'); return neg ? -v : v; }

// tiny host allocator: size-class free lists over memory.grow
extern unsigned char __heap_base;
static uintptr_t brk_;
#define HB 40
static void *hbins[HB];
static int hbin(size_t n, size_t *r) { size_t s = 32; int b = 0; while (s < n) { s <<= 1; b++; } *r = s; return b; }
void *malloc(size_t n) {
  size_t r; int b = hbin(n + 8, &r);
  if (hbins[b]) { void **p = hbins[b]; hbins[b] = *p; ((uint32_t *)p)[-1] = (uint32_t)b; return p; }
  if (!brk_) brk_ = ((uintptr_t)&__heap_base + 15) & ~(uintptr_t)15;
  uintptr_t p = brk_ + 8; brk_ += r;
  size_t have = __builtin_wasm_memory_size(0) * 65536;
  if (brk_ > have) { size_t pages = (brk_ - have + 65535) / 65536; if (__builtin_wasm_memory_grow(0, pages) == (size_t)-1) return 0; }
  ((uint32_t *)p)[-1] = (uint32_t)b; return (void *)p;
}
void free(void *p) { if (!p) return; int b = (int)((uint32_t *)p)[-1]; *(void **)p = hbins[b]; hbins[b] = p; }
void *calloc(size_t a, size_t b) { void *p = malloc(a * b); if (p) memset(p, 0, a * b); return p; }
void *realloc(void *p, size_t n) {
  if (!p) return malloc(n);
  size_t cap = ((size_t)32 << ((uint32_t *)p)[-1]) - 8;
  if (n <= cap) return p;
  void *q = malloc(n); if (!q) return 0; memcpy(q, p, cap); free(p); return q;
}
__attribute__((import_module("env"), import_name("js_abort"))) void js_abort(void);
void abort(void) { js_abort(); __builtin_trap(); }
