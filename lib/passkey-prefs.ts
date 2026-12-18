// Whether Kokos answers websites' passkey requests (beta, off by default).
// While it is off, the passkey scripts are not registered on any site, so pages
// see the browser's own navigator.credentials untouched (site-access.ts).
// Non-secret, in chrome.storage.local.

export const PASSKEYS_KEY = 'passkeysEnabled';

/** Missing or malformed reads as off: the feature is opt-in. */
export function passkeysOn(value: unknown): boolean {
  return value === true;
}

export async function loadPasskeysEnabled(): Promise<boolean> {
  const got = await chrome.storage.local.get(PASSKEYS_KEY);
  return passkeysOn((got as Record<string, unknown>)[PASSKEYS_KEY]);
}

export async function setPasskeysEnabled(on: boolean): Promise<void> {
  await chrome.storage.local.set({ [PASSKEYS_KEY]: on });
}

/** True when a storage change touches the switch. */
export function isPasskeysChange(changes: Record<string, unknown>, area: string): boolean {
  return area === 'local' && PASSKEYS_KEY in changes;
}
