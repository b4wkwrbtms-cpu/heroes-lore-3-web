#pragma once
#include <stddef.h>
void *malloc(size_t); void *calloc(size_t, size_t); void *realloc(void *, size_t); void free(void *);
int atoi(const char *); unsigned long strtoul(const char *, char **, int); void abort(void) __attribute__((noreturn));
