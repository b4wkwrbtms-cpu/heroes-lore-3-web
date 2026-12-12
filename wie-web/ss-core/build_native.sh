#!/bin/sh
# Native test build (see native_main.c).
cd "$(dirname "$0")"
FLAGS="-DNATIVE $CFLAGS -O2 -fno-builtin -fno-strict-aliasing -ffp-contract=off -Wall -Wno-unused-function -Wno-misleading-indentation -Wno-unused-label"
clang $FLAGS -o ${1:-ssnative} cpu.c util.c fs.c jni.c hle.c cow.c native_main.c -lm
