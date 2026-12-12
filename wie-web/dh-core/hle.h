#pragma once
#include "arm.h"

// ---- platform layer (native harness or JS) ----
void plat_log(const char *s);
double plat_time_ms(void);
void plat_file_saved(const char *name, const uint8_t *data, uint32_t size);
// GL call forwarded with raw args (guest pointers are offsets into mem)
uint32_t plat_gl(const char *name, uint32_t *a);
// Java static method call from native. args are raw jvalues (32-bit each). returns raw value.
uint32_t plat_java(const char *cls, const char *name, const char *sig, uint32_t obj, uint32_t *a);

// ---- core API ----
void hle_init(uint32_t mem_bytes);
void hle_load_so(const uint8_t *file, uint32_t size);
uint32_t hle_sym(const char *name);              // exported symbol address (0 if none)
const char *hle_addr_name(uint32_t addr, uint32_t *off);
void vfs_add(const char *name, const uint8_t *data, uint32_t size); // copies
uint32_t g_malloc(uint32_t n);
void g_free(uint32_t p);

// java object helpers
uint32_t j_new_string(const char *bytes, int len);  // returns handle
const char *j_string(uint32_t h, int *len);
uint32_t j_new_bytes(const uint8_t *data, int len); // byte[] handle
uint8_t *j_bytes(uint32_t h, int *len);
extern uint32_t g_env, g_vm;
void j_pin(uint32_t h);
void j_gc(void);
uint32_t hle_heap_used(void);
void hle_frame_end(void);
extern int hle_pad_shift, hle_pad_shift_r;
extern uint32_t hle_fb; extern int hle_fb_w, hle_fb_h;
void hle_txt_begin(void);
void hle_glyph_tag(uint32_t id);
int hle_txt_resolve(uint8_t *frame, int32_t *out, int max);
int hle_parse_boss_set(const char *def, char out[][48], uint32_t *ids, int max);
extern int hle_boss_sets, hle_boss_plus;

void logf_(const char *fmt, ...);
int h_vsnprintf(char *out, int cap, const char *fmt, __builtin_va_list ap);
