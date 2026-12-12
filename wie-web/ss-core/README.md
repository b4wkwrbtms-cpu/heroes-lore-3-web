# ss-core

The engine behind `wie-web/public/ss2011/`, the iPhone player for 2011 슈퍼사커 (Gamevil, Android).

The Android release keeps the game in `lib/arm64-v8a/libgameDSO.so`, a 64-bit runtime (Unicorn) that carries
the original 32-bit engine inside it as a whole ELF file (`engine_blob`, ARMv5 Thumb, the same Nexus2 engine
family as 제노니아4). The page takes that 32-bit engine out of the apk and this core runs it, with the
interpreter and Android layer forked from `z4-core`:

- `cpu.c`, `thumb2.inc`, `vfp.inc` — the ARM/Thumb interpreter of `z4-core` (division helpers run natively).
- `hle.c` — ELF loader, libc/GLES imports, the Java game loop. The checks of the Korean release that cannot pass
  here are made to pass the way the 64-bit runtime does it (`patch_library`): the carrier certification
  screen finishes at once, the program-name guard returns, the phone number check succeeds. Each patch is
  applied only when the code is the one it was read from. `handleCletEvent` takes four ints (type, x, y,
  pointer id; 23 press, 24 release, 25 move).
- `jni.c` — JNIEnv/JavaVM and the Java side. Java arrays are references the way old Dalvik passed them: the
  address of the array object with the elements at +16, because the game's kernel copies asset bytes straight
  from there (`MC_knlGetResource`). `showTitleComponent`/`hideTitleComponent` tell the page to show the title
  picture (res/drawable/title.png) over the game.
- `fs.c`, `util.c`, `cow.c` — file system (saves are mirrored to IndexedDB by the page), heaps, formatting.

The game's screen is 400x240, as the Android release creates it.

Build: `./build.sh ../public/ss2011/sscore.wasm`. Native test run: `./build_native.sh` then
`SS_LIB=engine.so SS_ASSETS=assets/ SS_OUT=out ./ssnative 600 script.txt` (see `native_main.c`).
