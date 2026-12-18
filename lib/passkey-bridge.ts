// Background side of passkeys: the only way a passkey request reaches the app.
// The page's MAIN-world hook hands it to the passkey-bridge content script,
// which sends { type: 'passkey-request', action, payload } here. Nothing the
// page says about where it is counts: the origin is the browser-set
// sender.origin, the request must come from the top frame of a tab on a site
// the user enabled, with passkeys turned on and the host permission still
// granted. Any doubt answers 'denied' (fail closed). The generic nmh-request
// bridge refuses passkey actions (message-bridge.ts).
// Chrome-free (deps injected), like unlock-bridge.ts.

import type { NmhResponse } from './nmh-client';

export const PASSKEY_ACTIONS = new Set(['passkey_probe', 'passkey_create', 'passkey_get']);

// After the user turns a request down in Kokos, the next one from the same tab
// is refused without asking for a moment, so a page cannot loop the prompt.
export const DENIED_COOLDOWN_MS = 10_000;

/** Most probes one tab may send per PROBE_WINDOW_MS, hits and misses alike. */
export const PROBE_BUDGET = 10;
export const PROBE_WINDOW_MS = 60_000;

export interface PasskeyState {
  /** Tabs with a create/get in flight (one at a time per tab). */
  busyTabs: Set<number>;
  /** Tab -> times of its recent probes. */
  probes: Map<number, number[]>;
  /** Tab -> when Kokos last answered 'denied' there. */
  deniedAt: Map<number, number>;
}

export function newPasskeyState(): PasskeyState {
  return { busyTabs: new Set(), deniedAt: new Map(), probes: new Map() };
}

export interface PasskeyDeps {
  ownId: string;
  request(origin: string, action: string, payload: object): Promise<NmhResponse>;
  passkeysEnabled(): Promise<boolean>;
  isEnabled(url: string): Promise<boolean>;
  /** chrome.permissions.contains for the origin's host pattern. */
  hasHostPermission(origin: string): Promise<boolean>;
  /** Asks the app to unlock for this page (unlock-bridge.ts). */
  unlock(url: string): Promise<NmhResponse>;
  now(): number;
  state: PasskeyState;
}

export interface PasskeySenderLike {
  id?: string;
  url?: string;
  origin?: string;
  frameId?: number;
  tab?: { id?: number };
}

interface PasskeyRequestMsg {
  type: 'passkey-request';
  action: string;
  payload: Record<string, unknown>;
  /** The user picked Kokos while it was locked: unlock first. */
  unlock?: boolean;
}

function err(code: string, message: string): NmhResponse {
  return { id: 'passkey', ok: false, error: { code, message } };
}

function isPasskeyMsg(msg: unknown): msg is PasskeyRequestMsg {
  if (typeof msg !== 'object' || msg === null) return false;
  const m = msg as Record<string, unknown>;
  return m.type === 'passkey-request'
    && typeof m.action === 'string'
    && typeof m.payload === 'object' && m.payload !== null && !Array.isArray(m.payload);
}

/** https, or http on localhost only (the app refuses the rest too; this is
 * the second line). */
export function securePageOrigin(origin: string | undefined): string | null {
  if (!origin) return null;
  let u: URL;
  try { u = new URL(origin); } catch { return null; }
  if (u.origin !== origin) return null;
  const host = u.hostname;
  const localhost = host === 'localhost' || host.endsWith('.localhost');
  if (u.protocol === 'https:' || (u.protocol === 'http:' && localhost)) return origin;
  return null;
}

/** Every check that does not depend on the app. Returns the trusted origin
 * and tab, or the refusal. */
async function admit(sender: PasskeySenderLike | undefined, deps: PasskeyDeps): Promise<{ origin: string; url: string; tabId: number } | NmhResponse> {
  if (!sender || sender.id !== deps.ownId) return err('denied', 'unknown sender');
  const tabId = sender.tab?.id;
  if (typeof tabId !== 'number' || sender.frameId !== 0) return err('denied', 'top frame of a tab only');
  const url = sender.url;
  // Chrome reports sender.origin; where it is missing, the origin of the
  // browser-set sender.url (top frame, so never about:blank or srcdoc).
  let pageOrigin = sender.origin;
  if (!pageOrigin && url) {
    try { pageOrigin = new URL(url).origin; } catch { pageOrigin = undefined; }
  }
  const origin = securePageOrigin(pageOrigin);
  if (!origin || !url) return err('denied', 'not a secure page');
  try {
    if (!(await deps.passkeysEnabled())) return err('denied', 'passkeys are turned off');
    if (!(await deps.isEnabled(url))) return err('denied', 'Kokos is not enabled on this site');
    if (!(await deps.hasHostPermission(origin))) return err('denied', 'no permission for this site');
  } catch {
    return err('denied', 'could not check this site');
  }
  return { origin, url, tabId };
}

/** Routes `{ type: 'passkey-request' }`; null for other messages. */
export async function routePasskeyMessage(msg: unknown, sender: PasskeySenderLike | undefined, deps: PasskeyDeps): Promise<NmhResponse | null> {
  if (!isPasskeyMsg(msg)) return null;
  if (!PASSKEY_ACTIONS.has(msg.action)) return err('bad_request', 'not a passkey action');
  const admitted = await admit(sender, deps);
  if ('ok' in admitted) return admitted;
  const { origin, url, tabId } = admitted;

  const payload = pickPayload(msg.action, msg.payload);
  if (!payload) return err('bad_request', 'passkey request too large');
  // The page never chooses where it is: the background sets it.
  payload.origin = origin;
  payload.crossOrigin = false;

  const s = deps.state;
  const denied = s.deniedAt.get(tabId);
  if (denied !== undefined && deps.now() - denied < DENIED_COOLDOWN_MS) {
    return err('denied', 'turned down a moment ago');
  }
  if (msg.action === 'passkey_probe') {
    const now = deps.now();
    const recent = (s.probes.get(tabId) ?? []).filter((t) => now - t < PROBE_WINDOW_MS);
    if (recent.length >= PROBE_BUDGET) return err('denied', 'too many passkey requests');
    recent.push(now);
    s.probes.set(tabId, recent);
    return deps.request(origin, msg.action, payload);
  }
  if (s.busyTabs.has(tabId)) return err('denied', 'another passkey request is open on this tab');
  s.busyTabs.add(tabId);
  try {
    if (msg.unlock === true) {
      const unlocked = await deps.unlock(url);
      if (!unlocked.ok) {
        if (unlocked.error?.code === 'denied') s.deniedAt.set(tabId, deps.now());
        return unlocked;
      }
    }
    const resp = await deps.request(origin, msg.action, payload);
    if (!resp.ok && resp.error?.code === 'denied') s.deniedAt.set(tabId, deps.now());
    return resp;
  } finally {
    s.busyTabs.delete(tabId);
  }
}

// The request fields the app reads, per action; nothing else from the page is
// passed on.
const FIELDS: Record<string, string[]> = {
  passkey_probe: ['purpose', 'rpId', 'userVerification'],
  passkey_create: ['rp', 'user', 'challenge', 'pubKeyCredParams', 'excludeCredentials', 'authenticatorSelection', 'attestation'],
  passkey_get: ['rpId', 'challenge', 'allowCredentials', 'userVerification'],
};

// A WebAuthn request is a few kilobytes; anything far larger is not one.
const MAX_PAYLOAD_CHARS = 64 * 1024;

/** The allow-listed copy of a page's request, or null when it is too large. */
export function pickPayload(action: string, raw: Record<string, unknown>): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const k of FIELDS[action] ?? []) {
    if (k in raw) out[k] = raw[k];
  }
  let size: number;
  try { size = JSON.stringify(out).length; } catch { return null; }
  return size <= MAX_PAYLOAD_CHARS ? out : null;
}

/** Forgets a closed tab. */
export function forgetTab(state: PasskeyState, tabId: number): void {
  state.busyTabs.delete(tabId);
  state.deniedAt.delete(tabId);
  state.probes.delete(tabId);
}
