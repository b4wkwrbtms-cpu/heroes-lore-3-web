#pragma once
#include <stdint.h>
uint32_t inf_init(uint32_t g, int wbits);
uint32_t inf_run(uint32_t g, int flush);
uint32_t inf_end(uint32_t g);
uint32_t inf_crc32(uint32_t crc, const uint8_t *buf, uint32_t len);
