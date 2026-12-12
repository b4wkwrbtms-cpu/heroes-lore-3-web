// Native test harness (2011 슈퍼사커): runs the core on a computer with the 32-bit engine library and the apk's
// assets and writes frames as PPM.
// Build with build_native.sh. Paths: Z4_LIB (libgameDSO.so), Z4_ASSETS (the apk's assets/ folder, with a
// trailing slash), Z4_OUT (folder for frames and saves). Usage: z4native frames [script], where the
// script has lines "frame t x y" (tap), "frame d|m|u x y" (touch down, move, up), "frame s" (screenshot).
// Checks: SUMS=1 prints a checksum of every frame; AOT=n picks what runs translated or native (1 translated
// functions, 2 division helpers, 4 drawing routines); MOTION=f draws an in-between frame f/1024 of the way
// after every frame that moved (PAINTSHOT=frame writes a few of them); FX=1 turns on the hit reports.
#include "base.h"
#include <stdio.h>
int printf(const char *, ...);
int puts(const char *);
typedef struct _IO_FILE FILE;
FILE *fopen(const char *, const char *);
int fclose(FILE *);
size_t fread(void *, size_t, size_t, FILE *);
size_t fwrite(const void *, size_t, size_t, FILE *);
int fseek(FILE *, long, int);
long ftell(FILE *);
int fprintf(FILE *, const char *, ...);
int snprintf(char *, size_t, const char *, ...);
void *malloc(size_t);
int atoi(const char *);
unsigned long strtoul(const char *, char **, int);
char *getenv(const char *);
void exit(int);
extern FILE *stdout;
int fflush(FILE *);

int load_library(const u8 *elf, u32 len);
int app_start(int w, int h);
int app_frame(void);
void app_event(int type, int p1, int p2, int p3);
u16 *screen(void);
extern u32 scr_w, scr_h, frame_count;
void set_trace_imports(int on);
void set_trace_java(int on);

static double now_ms = 1700000000000.0;
static const char *asset_root = "assets/";
static const char *out_dir = ".";
static int quiet;

void host_log(const char *s, int len) {
  if (quiet) return;
  printf("[log] %.*s\n", len, s);
}
static long now_calls;
double host_now(void) { now_calls++; now_ms += 0.05; return now_ms; }
void host_file_saved(const char *path, int plen, const void *data, int len) {
  printf("[save] %.*s (%d bytes)\n", plen, path, len);
  char p[512];
  int base = snprintf(p, sizeof p, "%s/savefs/", out_dir);
  snprintf(p + base, sizeof p - base, "%.*s", plen, path);
  for (char *c = p + base; *c; c++) if (*c == '/') *c = '_';
  FILE *f = fopen(p, "wb");
  if (f) { fwrite(data, 1, len, f); fclose(f); }
}
void host_file_deleted(const char *path, int plen) { printf("[delete] %.*s\n", plen, path); }
int host_event(int kind, int a, int b, int c) {
  printf("[event] %d %d %d %d\n", kind, a, b, c);
  return 0;
}
int host_asset(const char *name, int nlen, void *dst, int cap) {
  char path[512];
  snprintf(path, sizeof path, "%s%.*s", asset_root, nlen, name);
  FILE *f = fopen(path, "rb");
  if (!f) return -1;
  fseek(f, 0, 2);
  long n = ftell(f);
  if (dst) {
    fseek(f, 0, 0);
    fread(dst, 1, n < cap ? n : cap, f);
  }
  fclose(f);
  return (int)n;
}
void host_sound(int op, int id, int vol, int loop) {
  if (!quiet) printf("[sound] op %d id %d vol %d loop %d\n", op, id, vol, loop);
}
static float text_size = 12;
int host_text(int op, int a, int b, void *buf, int len) {
  (void)b; (void)buf; (void)len;
  switch (op) {
  case 1: {
    if (getenv("TEXT")) {
      char out[1024]; char *ip = (char *)buf, *op_ = out; size_t il = len, ol = sizeof out - 1;
      typedef void *iconv_t; iconv_t iconv_open(const char *, const char *); size_t iconv(iconv_t, char **, size_t *, char **, size_t *); int iconv_close(iconv_t);
      iconv_t cd = iconv_open("UTF-8", a == 2 ? "EUC-KR" : a == 3 ? "UTF-16LE" : "UTF-8");
      iconv(cd, &ip, &il, &op_, &ol); iconv_close(cd); *op_ = 0;
      printf("[text] %s\n", out);
    }
    return 0;
  }
  case 2: __builtin_memcpy(&text_size, &a, 4); return 0;
  case 7: return (11 << 16) | 3;
  case 12: { int v; __builtin_memcpy(&v, &text_size, 4); return v; }
  case 13: return (int)text_size;
  case 14: return (int)text_size;
  default: return 0;
  }
}

static void write_ppm(const char *path) {
  u16 *s = screen();
  if (!s) return;
  FILE *f = fopen(path, "wb");
  fprintf(f, "P6\n%u %u\n255\n", scr_w, scr_h);
  for (u32 i = 0; i < scr_w * scr_h; i++) {
    u16 p = s[i];
    u8 rgb[3] = {(u8)(((p >> 11) & 31) * 255 / 31), (u8)(((p >> 5) & 63) * 255 / 63), (u8)((p & 31) * 255 / 31)};
    fwrite(rgb, 1, 3, f);
  }
  fclose(f);
}

u32 find_symbol(const char *);
typedef void (*sighandler_t)(int);
sighandler_t signal(int, sighandler_t);
unsigned alarm(unsigned);
extern u32 trace_pcs[8];
// TRACE=sym1,sym2 (or lib offsets in hex): logs r0-r3 (and r0 as a string when it looks like one)
void trace_hit(u32 pc) {
  char s[64];
  int n = 0;
  if (R[0] >= LOAD_BASE && R[0] < 0x08000000) for (; n < 63; n++) { u8 c = rd8(R[0] + n); if (c < 32 || c > 126) break; s[n] = (char)c; }
  s[n] = 0;
  printf("[trace] lib+%x r0=%x r1=%x r2=%x r3=%x lr=lib+%x %s\n", pc - LOAD_BASE, R[0], R[1], R[2], R[3], (R[14] & ~1u) - LOAD_BASE, n > 2 ? s : "");
  if (getenv("TRACE_MEM") && R[0] > 0x1000 && R[0] < GUEST_SIZE) {
    printf("   [r0]");
    for (int k = 0; k < 12; k++) printf(" %08x", rd32(R[0] + k * 4));
    printf("\n");
  }
}
static void on_sig(int sig) {
  printf("signal %d: pc=%08x (lib+%x) lr=%08x sp=%08x\n", sig, cpu_pc, cpu_pc - LOAD_BASE, R[14], R[13]);
  fflush(stdout);
  exit(1);
}
// Usage: ssnative frames [script]. SS_LIB (the 32-bit libgameDSO.so), SS_ASSETS (assets/ with a slash),
// SS_OUT (a folder for frames). Script lines: "frame t x y" tap, "frame d|m|u x y" touch down/move/up,
// "frame e type p1 p2" any event, "frame s" a shot.
int main(int argc, char **argv) {
  signal(2, on_sig);
  signal(14, on_sig);
  if (getenv("WATCHDOG")) alarm(atoi(getenv("WATCHDOG")));
  const char *lib = getenv("SS_LIB") ? getenv("SS_LIB") : "libgameDSO.so";
  if (getenv("SS_ASSETS")) asset_root = getenv("SS_ASSETS");
  if (getenv("SS_OUT")) out_dir = getenv("SS_OUT");
  int frames = argc > 1 ? atoi(argv[1]) : 300;
  int w = getenv("W") ? atoi(getenv("W")) : 480, h = getenv("H") ? atoi(getenv("H")) : 320;
  int shot_every = getenv("SHOT") ? atoi(getenv("SHOT")) : 50;
  quiet = getenv("QUIET") != 0;
  FILE *f = fopen(lib, "rb");
  if (!f) { puts("no library"); return 1; }
  fseek(f, 0, 2);
  long n = ftell(f);
  fseek(f, 0, 0);
  u8 *elf = malloc(n);
  fread(elf, 1, n, f);
  fclose(f);
  if (getenv("TRACE_IMPORTS")) set_trace_imports(1);
  if (getenv("TRACE_JAVA")) set_trace_java(1);
  if (load_library(elf, (u32)n)) { puts("load failed"); return 1; }
  { void aot_enable(int); aot_enable(getenv("AOT") ? atoi(getenv("AOT")) : 3); }
  if (getenv("TRACE")) {
    char buf[512];
    snprintf(buf, sizeof buf, "%s", getenv("TRACE"));
    int k = 0;
    for (char *t = buf; t && *t && k < 8;) {
      char *c = t;
      while (*c && *c != ',') c++;
      char save = *c;
      *c = 0;
      u32 a = (t[0] >= '0' && t[0] <= '9') ? LOAD_BASE + (u32)strtoul(t, 0, 16) : find_symbol(t);
      if (a) trace_pcs[k++] = a & ~1u;
      else printf("no symbol %s\n", t);
      t = save ? c + 1 : 0;
    }
  }
  if (app_start(w, h)) { puts("start failed"); return 1; }
  FILE *script = argc > 2 ? fopen(argv[2], "r") : 0;
  int next = -1, ax = 0, ay = 0, az = 0;
  char act = 0, line[128];
  if (script && fgets(line, sizeof line, script)) sscanf(line, "%d %c %d %d %d", &next, &act, &ax, &ay, &az);
  double t0 = 0;
  for (int i = 0; i < frames; i++) {
    while (script && i == next) {
      if (!quiet) printf("frame %d: %c %d %d\n", i, act, ax, ay);
      if (act == 't') { app_event(23, ax, ay, 0); app_frame(); now_ms += 33; app_event(24, ax, ay, 0); }
      else if (act == 'd') app_event(23, ax, ay, 0);
      else if (act == 'm') app_event(25, ax, ay, 0);
      else if (act == 'u') app_event(24, ax, ay, 0);
      else if (act == 'e') app_event(ax, ay, az, 0);
      else if (act == 's') { char p[512]; snprintf(p, sizeof p, "%s/shot_%04d.ppm", out_dir, i); write_ppm(p); }
      next = -1;
      if (fgets(line, sizeof line, script)) sscanf(line, "%d %c %d %d %d", &next, &act, &ax, &ay, &az);
    }
    now_ms += 33;
    if (app_frame()) { printf("halted at frame %d\n", i); break; }
    if (shot_every && i % shot_every == shot_every - 1) {
      char p[512];
      snprintf(p, sizeof p, "%s/f%05d.ppm", out_dir, i + 1);
      write_ppm(p);
    }
  }
  (void)t0;
  printf("done: %u frames shown, %llu instructions, screen %ux%u\n", frame_count, cpu_insns, scr_w, scr_h);
  return 0;
}
