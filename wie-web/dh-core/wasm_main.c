#include "hle.h"
#include <string.h>
#include <stdlib.h>
#define IMP(n) __attribute__((import_module("env"), import_name(#n)))
#define EXP(n) __attribute__((export_name(#n)))
IMP(js_log) void js_log(const char *s);
IMP(js_time) double js_time(void);
IMP(js_saved) void js_saved(const char *name, const uint8_t *d, uint32_t n);
IMP(js_call) uint32_t js_call(const char *name, const char *str, uint32_t a0, uint32_t a1, uint32_t a2, uint32_t a3);
IMP(js_font) void js_font(uint32_t size, int *out);                 // out: ascent, descent, height
IMP(js_text) int js_text(uint32_t size, const char *s, int len, uint8_t *buf, int cap, int *wh); // returns advance

void plat_log(const char *s) { js_log(s); }
double plat_time_ms(void) { return js_time(); }
void plat_file_saved(const char *name, const uint8_t *d, uint32_t n) { js_saved(name, d, n); }
uint32_t plat_gl(const char *name, uint32_t *a) { (void)name; (void)a; return 0; }

static struct { uint32_t obj, size; } fonts[64]; static int nfonts;
#define MAXTEXT 4096
static struct { char s[44]; uint8_t len, size; } texts[MAXTEXT]; static int ntexts;
static uint32_t text_intern(const char *s, int len, uint32_t size) {
  if (len <= 0 || len > 44) return 0xffff;
  for (int i = 0; i < ntexts; i++) if (texts[i].len == len && texts[i].size == size && !memcmp(texts[i].s, s, (size_t)len)) return (uint32_t)i;
  if (ntexts >= MAXTEXT) return 0xffff;
  memcpy(texts[ntexts].s, s, (size_t)len); texts[ntexts].len = (uint8_t)len; texts[ntexts].size = (uint8_t)size;
  return (uint32_t)ntexts++;
}
static uint8_t textbuf[512 * 64];
static uint32_t S(const char *n) { return hle_sym(n); }
uint32_t plat_java(const char *cls, const char *name, const char *sig, uint32_t obj, uint32_t *a) {
  if (!strcmp(cls, "com/bicore/Font")) {
    if (!strcmp(name, "<init>")) {
      if (nfonts < 64) { fonts[nfonts].obj = obj; fonts[nfonts].size = a[0]; nfonts++; }
      int m[3]; js_font(a[0], m);
      cpu_call(S("Java_com_bicore_Font_setFontData"), 6, g_env, obj, (uint32_t)m[0], (uint32_t)m[1], (uint32_t)m[2], (uint32_t)m[2]);
      return 0;
    }
    if (!strcmp(name, "getStringData")) {
      uint32_t size = 12; for (int i = nfonts - 1; i >= 0; i--) if (fonts[i].obj == obj) { size = fonts[i].size; break; }
      int len; const char *s = j_string(a[0], &len); int wh[2] = {0, 0};
      int adv = js_text(size, s, len, textbuf, (int)sizeof textbuf, wh);
      if (wh[0] <= 0 || wh[1] <= 0) { wh[0] = 1; wh[1] = 1; textbuf[0] = 0; }
      uint32_t b = j_new_bytes(textbuf, wh[0] * wh[1]);
      uint32_t tid = text_intern(s, len, size);
      uint32_t r = cpu_call(S("Java_com_bicore_Font_setStringData"), 8, g_env, obj, (uint32_t)adv, (uint32_t)wh[1], 0, (uint32_t)wh[0], (uint32_t)wh[1], b);
      hle_glyph_tag(tid);
      return r;
    }
    return 0;
  }
  const char *ret = strrchr(sig, ')') + 1;
  if (!strcmp(ret, "Ljava/lang/String;")) {
    if (!strcmp(name, "GetLanguageCode")) return j_new_string("ko", -1);
    if (!strcmp(name, "GetCountryCode")) return j_new_string("KR", -1);
    if (!strcmp(name, "GetModelType")) return j_new_string("iPhone", -1);
    if (!strcmp(name, "GetPhoneNumber")) return j_new_string("01000000000", -1);
    return j_new_string("866150004500431", -1);
  }
  if (ret[0] == 'L') return 0; // TextView / EditText controls: none
  const char *str = !strncmp(sig, "(Ljava/lang/String;", 19) ? j_string(a[0], 0) : 0;
  return js_call(name, str, a[0], a[1], a[2], a[3]);
}

static uint32_t fb, W, H, started;
static uint32_t rgba[1024 * 640];
static uint32_t lut[65536];
#define J(n) S("Java_com_bicore_NativeFuntion_" n)

EXP(dh_malloc) void *dh_malloc(uint32_t n) { return malloc(n); }
EXP(dh_free) void dh_free(void *p) { free(p); }
EXP(dh_add_file) void dh_add_file(const char *name, const uint8_t *d, uint32_t n) { vfs_add(name, d, n); }
EXP(dh_boot) void dh_boot(const uint8_t *so, uint32_t n, int devw, int devh) {
  for (uint32_t p = 0; p < 65536; p++) { uint32_t r = p >> 11, g = (p >> 5) & 63, b = p & 31; lut[p] = 0xFF000000u | ((b << 3 | b >> 2) << 16) | ((g << 2 | g >> 4) << 8) | (r << 3 | r >> 2); }
  hle_init((64u << 20) - 64);
  hle_load_so(so, n);
  cpu_call(S("JNI_OnLoad"), 2, g_vm, 0);
  cpu_call(J("nativeSetResourceDirectory"), 3, g_env, 0, j_new_string("/data/app/base.apk", -1));
  cpu_call(J("nativeSetDocumentDirectory"), 3, g_env, 0, j_new_string("/data/doc", -1));
  cpu_call(J("nativeSetDeviceResolution"), 4, g_env, 0, (uint32_t)devw, (uint32_t)devh);
  cpu_call(J("nativeResize"), 4, g_env, 0, (uint32_t)devw, (uint32_t)devh);
  fb = j_new_bytes(0, 1024 * 640 * 2); j_pin(fb);
  W = 480; H = 320; j_gc();
}
static uint16_t scratch[1024 * 640];
static int32_t txtlist[600 * 9]; static int txtcount; static int hires_text = 1;
EXP(dh_frame) uint32_t *dh_frame(void) {
  int len; uint8_t *fbp = j_bytes(fb, &len);
  hle_fb = hires_text ? (uint32_t)(fbp - mem) : 0; hle_fb_w = (int)W; hle_fb_h = (int)H; hle_txt_begin();
  cpu_call(S("Java_com_bicore_graphic_BitmapSurfaceView_FillBuffer"), 5, g_env, 0, fb, W, H);
  uint32_t n = W * H;
  memcpy(scratch, fbp, n * 2);
  txtcount = hires_text ? hle_txt_resolve((uint8_t *)scratch, txtlist, 600) : 0;
  for (uint32_t i = 0; i < n; i++) rgba[i] = lut[scratch[i]];
  int w2 = (int16_t)cpu_call(S("Java_com_bicore_graphic_BitmapSurfaceView_GetGameWidth"), 2, g_env, 0);
  int h2 = (int16_t)cpu_call(S("Java_com_bicore_graphic_BitmapSurfaceView_GetGameHeight"), 2, g_env, 0);
  if (w2 > 0 && h2 > 0 && w2 <= 1024 && h2 <= 640 && ((uint32_t)w2 != W || (uint32_t)h2 != H)) { W = (uint32_t)w2; H = (uint32_t)h2; txtcount = 0; }
  started = 1; hle_frame_end(); j_gc();
  return rgba;
}
EXP(dh_text_count) int dh_text_count(void) { return txtcount; }
EXP(dh_text_list) int32_t *dh_text_list(void) { return txtlist; }
EXP(dh_text_ptr) const char *dh_text_ptr(int id) { return id >= 0 && id < ntexts ? texts[id].s : 0; }
EXP(dh_text_len) int dh_text_len(int id) { return id >= 0 && id < ntexts ? texts[id].len : 0; }
EXP(dh_text_size) int dh_text_size(int id) { return id >= 0 && id < ntexts ? texts[id].size : 0; }
int hle_cur_map(void); int hle_quest_ids(int32_t *out, int max);
static int32_t quest_ids[32];
EXP(dh_cur_map) int dh_cur_map(void) { return started ? hle_cur_map() : -1; }
EXP(dh_quest_count) int dh_quest_count(void) { return started ? hle_quest_ids(quest_ids, 32) : 0; }
EXP(dh_quest_list) int32_t *dh_quest_list(void) { return quest_ids; }
void hle_test_pend(uint32_t id);
// 시험용: 보스가 떨어뜨린 것과 같은 처리(+2, 최고 옵션)로 장비 하나를 인벤토리에 넣는다
EXP(dh_test_give) int dh_test_give(uint32_t id) {
  if (!started) return 0;
  uint32_t pl = cpu_call(S("IGM_GetPlayerGObject"), 1, 0); if (!pl) return 0;
  uint32_t pd = rd32(pl + 0x40), out = g_malloc(16); hle_test_pend(id);
  uint32_t it = cpu_call(S("IItem_Load"), 1, id);
  uint32_t r = cpu_call(S("IEO_Player_AcqItem2"), 5, pd, it, 1, 1, out);
  cpu_call(S("IItem_Delete"), 1, it); g_free(out); j_gc();
  return (int)r;
}
EXP(dh_set_pad) void dh_set_pad(int px) { hle_pad_shift = px; }
EXP(dh_set_pad_r) void dh_set_pad_r(int px) { hle_pad_shift_r = px; }
EXP(dh_set_hires) void dh_set_hires(int on) { hires_text = on; }
EXP(dh_width) uint32_t dh_width(void) { return W; }
EXP(dh_height) uint32_t dh_height(void) { return H; }
EXP(dh_event) void dh_event(uint32_t type, uint32_t a, uint32_t b, uint32_t c, uint32_t d) {
  if (!started) return;
  cpu_call(J("nativeHandleEvent"), 7, g_env, 0, type, a, b, c, d); hle_frame_end(); j_gc();
}
EXP(dh_pause) void dh_pause(int on) { if (started) { cpu_call(on ? J("nativePauseClet") : J("nativeResumeClet"), 2, g_env, 0); j_gc(); } }
EXP(dh_lang) void dh_lang(uint32_t code) { if (!started) return; cpu_call(S("IGM_SetLanguageCode"), 1, code); cpu_call(S("IGOpt_SaveConfig"), 0); j_gc(); }
EXP(dh_boss_sets) int dh_boss_sets(void) { return hle_boss_sets; }
EXP(dh_heap) uint32_t dh_heap(void) { return hle_heap_used(); }
