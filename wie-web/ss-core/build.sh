#!/bin/sh
# Builds the WebAssembly core (clang with the wasm32 target and wasm-ld): ./build.sh out.wasm
set -e
cd "$(dirname "$0")"
FLAGS="--target=wasm32 $CFLAGS -O2 -nostdlib -ffreestanding -fno-builtin -mbulk-memory -mnontrapping-fptoint -msign-ext -ffp-contract=off -Wall -Wno-unused-function -Wno-misleading-indentation -Wno-unused-label"
LINK="-Wl,--no-entry -Wl,-z,stack-size=2097152 -Wl,--strip-all"
clang $FLAGS $LINK -o "${1:-sscore.wasm}" cpu.c util.c fs.c jni.c hle.c cow.c
