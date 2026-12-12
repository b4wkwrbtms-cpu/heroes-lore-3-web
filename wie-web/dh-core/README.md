# dh-core

데몬헌터 플레이어(`/demonhunter/`)의 에뮬레이터 소스. wie와는 별개인 독립 코드다.

- `arm.c` — ARMv7(ARM 모드 + VFP) 인터프리터
- `hle.c` — ELF 로더, libc/JNI 흉내, 가상 파일, 보스 드롭 훅(풀세트 드롭, 주울 때 +2)
- `inflate.c` — 이어 받기 되는 inflate
- `wasm_main.c` — 브라우저 쪽과 주고받는 창구
- `wl/` — wasm용 최소 libc

빌드: `sh build.sh` → `dh.wasm`을 `../public/demonhunter/`로 복사. 게임 APK는 저장소에 넣지 않는다(앱에서 직접 고른다).
