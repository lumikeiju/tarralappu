import { getAppSettings, saveAppSettings } from "../db/repo";
import { defaultAppSettings } from "../db/schema";
import type { AppSettings } from "../db/schema";
import { normalizeConcurrency } from "../queue/queue";

export const settings = $state<AppSettings>(defaultAppSettings());
export const settingsNotice = $state({ error: "" });

/** In-memory only — NEVER written to IndexedDB */
export const auth = $state({
  apiKey: null as string | null,
  revision: 0,
  storageWarning: ""
});
const KEY_NAME = "tarralappu:key";

export async function initSettings(): Promise<void> {
  const stored = await getAppSettings();
  if (stored) {
    Object.assign(settings, stored);
  }
  settings.concurrency = normalizeConcurrency(settings.concurrency);
  try {
    const storage = settings.apiKeyRemembered ? localStorage : sessionStorage;
    auth.apiKey = storage.getItem(KEY_NAME);
    auth.storageWarning = "";
  } catch {
    auth.apiKey = null;
    auth.storageWarning =
      "Key storage is unavailable. You can still connect for this page.";
  }
}

export function setApiKey(key: string | null, remember: boolean): void {
  auth.revision++;
  auth.apiKey = key;
  auth.storageWarning = "";
  settings.apiKeyRemembered = false;
  // Attempt both removals independently. A blocked session store must never
  // prevent an explicit disconnect from clearing a remembered key.
  for (const name of ["localStorage", "sessionStorage"] as const) {
    try {
      window[name].removeItem(KEY_NAME);
    } catch {
      auth.storageWarning =
        "Could not clear all saved keys. Check this site's storage in your browser.";
    }
  }
  if (key) {
    try {
      const storage = remember ? localStorage : sessionStorage;
      storage.setItem(KEY_NAME, key);
      settings.apiKeyRemembered = remember;
    } catch {
      auth.storageWarning =
        "The key is connected for this page only. Check your browser's storage permissions.";
    }
  }
  void persistSettings();
}

export function clearApiKey(): void {
  setApiKey(null, false);
}

export function setTheme(theme: "light" | "dark" | null): void {
  settings.theme = theme;
  void persistSettings();
}

export async function persistSettings(): Promise<void> {
  try {
    await saveAppSettings({ ...settings });
    settingsNotice.error = "";
  } catch {
    settingsNotice.error =
      "Browser settings could not be saved. Changes may be lost on reload.";
  }
}
