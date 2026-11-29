import { invoke, isTauri } from "@tauri-apps/api/core";
import * as Sentry from "@sentry/browser";
import { wasmIntegration } from "@sentry/wasm";

import { recordPageView } from "./analytics";
import { DEFAULT_DISPLAY_STYLE, HD_DISPLAY_STYLE, HqDisplay, hl3ComputerDisplayStyle, setCurrentDisplay } from "./display";
import { setBgmEngine } from "./midi";
import { loadGamePreference, storeGamePreference } from "./game_preferences";
import { isHeroesLore3 } from "./hl3";
import { runApp } from "./app";
import { initializeWie, type LibraryApp } from "./backend";
import { getLocale, initializeLocalization, t } from "./i18n";
import { initializeLibrary } from "./library";
import { isHeroesLore4, isZero, onComputer, padProfileFor } from "./pad_profile";
import { rustPanic } from "./panic";
import { initializeSettings } from "./settings";

const main = async () => {
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.ENVIRONMENT,
    release: process.env.SENTRY_RELEASE,
    integrations: [wasmIntegration()],
  });
  const native = isTauri();
  const backend = await initializeWie();
  document.documentElement.classList.add(backend.rendering === "native" ? "native" : "browser");
  const output = document.getElementById("player-output") as HTMLDivElement;
  let display: HqDisplay | undefined;
  if (backend.rendering === "canvas") {
    output.className = "canvas-wrapper";
    const canvas = document.createElement("canvas");
    canvas.id = "canvas";
    canvas.width = 240;
    canvas.height = 320;
    output.prepend(canvas);
    // Second canvas for the WebGL upscaler; the emulator keeps painting into #canvas.
    const screen = document.createElement("canvas");
    screen.id = "screen";
    screen.hidden = true;
    canvas.after(screen);
    display = new HqDisplay(canvas, screen);
    setCurrentDisplay(display);
  } else {
    output.className = "native-preparation";
    const keypadTopRow = document.querySelector(".button-container p")!;
    keypadTopRow.prepend(document.getElementById("back-to-library")!);
    keypadTopRow.append(document.getElementById("app-settings")!);
  }

  let presentationApp: LibraryApp | undefined;
  const smoothingSetting = document.getElementById("effect-smooth-setting");
  const smoothingSelect = document.getElementById("effect-smooth") as HTMLSelectElement | null;
  smoothingSelect?.addEventListener("change", () => {
    if (!presentationApp) return;
    storeGamePreference(presentationApp.id, "effect_smooth", smoothingSelect.value);
    display?.setStyle(hl3ComputerDisplayStyle(smoothingSelect.value));
  });
  const presentationOptions = [
    { id: "screen-quality", key: "screen_quality", fallback: "hq", alternate: "pixel", apply(value: string) {
      document.documentElement.dataset.screenQuality = value;
      display?.setEnabled(value === "hq");
    } },
    { id: "screen-fit", key: "screen_fit", fallback: "contain", alternate: "fill", apply(value: string) {
      document.documentElement.dataset.screenFit = value;
    } },
    { id: "bgm-engine", key: "bgm_engine", fallback: "fm", alternate: "gm", apply(value: string) {
      setBgmEngine(value === "gm" ? "gm" : "fm");
    } },
  ];
  const activatePresentation = (app?: LibraryApp) => {
    presentationApp = app;
    // 영웅서기3·제로·4 are drawn the way the 영웅서기5 player draws its game, 영웅서기3 with softer light (and on a
    // computer, its effects smoothed as far as the player chose).
    const hd = app && (isZero(app) || isHeroesLore4(app));
    const hl3Computer = !!app && isHeroesLore3(app.id) && !!padProfileFor(app).computer && onComputer();
    if (smoothingSetting) smoothingSetting.hidden = !hl3Computer;
    const smoothing = hl3Computer ? loadGamePreference(app.id, "effect_smooth", "strong") : "off";
    if (smoothingSelect) smoothingSelect.value = smoothing;
    const hl3 = app && isHeroesLore3(app.id) ? hl3ComputerDisplayStyle(smoothing) : undefined;
    display?.setStyle(hl3 ?? (hd ? HD_DISPLAY_STYLE : DEFAULT_DISPLAY_STYLE));
    for (const option of presentationOptions) {
      const select = document.getElementById(option.id) as HTMLSelectElement | null;
      const legacy = app && isHeroesLore3(app.id) ? `wie_${option.key}` : undefined;
      const stored = loadGamePreference(app?.id, option.key, option.fallback, legacy);
      const value = stored === option.alternate ? option.alternate : option.fallback;
      if (select) {
        select.value = value;
        select.disabled = !app;
      }
      option.apply(value);
    }
  };
  for (const option of presentationOptions) {
    const select = document.getElementById(option.id) as HTMLSelectElement | null;
    select?.addEventListener("change", () => {
      if (!presentationApp) return;
      const value = select.value === option.alternate ? option.alternate : option.fallback;
      storeGamePreference(presentationApp.id, option.key, value);
      option.apply(value);
    });
  }
  activatePresentation();

  if (native) {
    document.addEventListener("click", event => {
      const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-external-link]") : null;
      if (!link) return;
      event.preventDefault();
      void invoke("plugin:opener|open_url", { url: link.href }).catch(() => {});
    });
  }

  const libraryView = document.getElementById("library-view") as HTMLDivElement;
  const playerView = document.getElementById("player-view") as HTMLElement;
  const settings = await initializeSettings(backend);
  let pageLeaving = false;
  window.addEventListener("pagehide", () => { pageLeaving = true; });
  window.addEventListener("pageshow", () => {
    pageLeaving = false;
    if (!libraryView.hidden) recordPageView();
  });

  const routeToApp = async (app: LibraryApp) => {
    let failed = false;
    Sentry.setContext("emulated_app", { id: app.id, title: app.title, filename: app.filename });
    libraryView.hidden = true;
    playerView.hidden = false;
    activatePresentation(app);
    try {
      failed = await runApp(backend, app, settings);
      if (failed) window.alert(t("restartRequired"));
    } catch (error) {
      failed = true;
      const failure = rustPanic ?? error;
      const panicked = rustPanic !== undefined;
      const showError = () => {
        window.alert(native ? t("restartRequired") : String(failure));
        if (panicked && !native) window.location.reload();
      };
      if (Sentry.isEnabled()) {
        const eventId = Sentry.captureException(failure, {
          mechanism: { type: "wie", handled: !panicked },
          captureContext: { tags: { error_kind: panicked ? "panic" : "handled" } },
        });
        Sentry.showReportDialog({
          eventId,
          lang: getLocale(),
          onError: showError,
          ...(native ? { subtitle: t("restartRequired") } : panicked ? {
            subtitle: t("emulatorStopped"),
            onClose: () => window.location.reload(),
          } : {}),
        });
      } else {
        showError();
      }
    } finally {
      activatePresentation();
      Sentry.setContext("emulated_app", null);
      if (native && failed) {
        const warning = document.getElementById("player-warning") as HTMLElement;
        warning.textContent = t("restartRequired");
        warning.setAttribute("role", "alert");
        warning.hidden = false;
        playerView.querySelectorAll<HTMLButtonElement>("button").forEach(button => { button.disabled = true; });
      } else if (!rustPanic) {
        playerView.hidden = true;
        libraryView.hidden = false;
        if (!pageLeaving) recordPageView();
      }
    }
  };

  await initializeLibrary(backend, routeToApp, settings);

  const advertisingScripts = document.getElementById("advertising-scripts") as HTMLTemplateElement;
  try {
    const advertising = native
      ? await invoke<"adsense" | "adsense-test" | "sponsor">("initialize_advertising")
      : "sponsor";
    if (advertising === "sponsor") {
      document.querySelector(".adsbygoogle")!.remove();
      document.querySelector<HTMLElement>(".library-sponsor")!.hidden = false;
    } else {
      document.querySelector(".library-sponsor")!.remove();
      if (advertising === "adsense-test" || process.env.NODE_ENV !== "production") {
        document.querySelector<HTMLElement>(".adsbygoogle")!.dataset.adtest = "on";
      }
      document.head.append(document.importNode(advertisingScripts.content, true));
    }
  } catch (error) {
    Sentry.captureException(error);
    console.error("Advertising initialization failed", error);
    document.querySelector(".library-ad")!.remove();
  } finally {
    advertisingScripts.remove();
  }
};

const start = () => {
  initializeLocalization();
  const reloadKey = "wie:asset-reload";
  void main().then(() => {
    try {
      sessionStorage.removeItem(reloadKey);
    } catch {
      // Disabled session storage must not prevent startup.
    }
  }).catch(error => {
    if (error instanceof Error && (error.name === "ChunkLoadError" ||
      error instanceof WebAssembly.CompileError && /magic|\\0asm/.test(error.message))) {
      try {
        if (!sessionStorage.getItem(reloadKey)) {
          sessionStorage.setItem(reloadKey, "1");
          window.location.reload();
          return;
        }
      } catch {
        // Preserve the original error if a reload cannot be guarded.
      }
    }
    Sentry.captureException(error);
    window.alert(isTauri() ? t("restartRequired") : t("libraryOpenFailed", { error: String(error) }));
    console.error(t("libraryOpenFailed", { error: String(error) }), error);
  });
};

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start);
} else {
  start();
}
