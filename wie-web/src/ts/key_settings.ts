import { loadGamePreference, storeGamePreference } from "./game_preferences";

/** One thing a keyboard key can do: the key it sends (as the keyboard map names it) and how the pad labels it. */
export interface KeyAction {
  key: string;
  label: string;
}

/** The keyboard map (`KeyboardEvent.code` → key) the player chose for this game, or the defaults. */
export const loadKeyMap = (appId: string, defaults: Record<string, string>): Record<string, string> => {
  try {
    const stored: unknown = JSON.parse(loadGamePreference(appId, "keys", "null"));
    if (stored && typeof stored === "object" && Object.values(stored).every(value => typeof value === "string")) {
      return { ...(stored as Record<string, string>) };
    }
  } catch {
    // A malformed stored map falls back to the defaults.
  }
  return { ...defaults };
};

/** Name of a keyboard key as printed on it (`KeyA` → A, `ArrowUp` → ↑). */
export const keyName = (code: string): string =>
  ({ Space: "Space", Enter: "Enter", NumpadEnter: "Enter", Backspace: "Back", ShiftLeft: "Shift", ShiftRight: "Shift",
    ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Escape: "Esc" })[code]
    ?? code.replace(/^(Key|Digit)/, "").replace(/^Numpad/, "Num ");

/**
 * The key settings window: each action with its keys. Choosing an action and pressing a key gives the action that
 * key alone (the key leaves any other action); Esc cancels. Changes apply at once and are kept for this game.
 */
export const openKeySettings = (
  dialog: HTMLDialogElement,
  appId: string,
  actions: KeyAction[],
  keyMap: Record<string, string>,
  defaults: Record<string, string>,
  changed: () => void,
) => {
  const list = dialog.querySelector(".key-settings-list") as HTMLElement;
  const reset = dialog.querySelector(".key-settings-reset") as HTMLButtonElement;
  let waiting: { action: KeyAction; button: HTMLButtonElement } | undefined;

  const store = () => {
    storeGamePreference(appId, "keys", JSON.stringify(keyMap));
    changed();
  };
  const render = () => {
    waiting = undefined;
    list.replaceChildren(...actions.map(action => {
      const row = document.createElement("div");
      row.className = "key-settings-row";
      const label = document.createElement("span");
      label.textContent = action.label;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "key-settings-key";
      const codes = Object.keys(keyMap).filter(code => keyMap[code] === action.key);
      button.textContent = codes.length ? [...new Set(codes.map(keyName))].join(" / ") : "없음";
      button.addEventListener("click", () => {
        render();
        waiting = { action, button: list.querySelectorAll<HTMLButtonElement>(".key-settings-key")[actions.indexOf(action)] };
        waiting.button.textContent = "키를 누르세요…";
        waiting.button.classList.add("waiting");
      });
      row.append(label, button);
      return row;
    }));
  };
  const abort = new AbortController();
  dialog.addEventListener("keydown", event => {
    if (!waiting) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.code === "Escape" || !event.code) {
      render();
      return;
    }
    for (const code of Object.keys(keyMap)) if (keyMap[code] === waiting.action.key) delete keyMap[code];
    keyMap[event.code] = waiting.action.key;
    store();
    render();
  }, { capture: true, signal: abort.signal });
  reset.addEventListener("click", () => {
    for (const code of Object.keys(keyMap)) delete keyMap[code];
    Object.assign(keyMap, defaults);
    store();
    render();
  }, { signal: abort.signal });
  dialog.addEventListener("close", () => abort.abort(), { once: true });
  render();
  dialog.showModal();
};
