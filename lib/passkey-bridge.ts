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

export const PASSKEY_ACTIONS = new Set(['passkey_probe', 'passkey_list', 'passkey_signal', 'passkey_create', 'passkey_get']);

/** Actions answered at once, with no prompt and no slot: what Kokos could
 * offer (probe, list) and the Signal API. Each is budgeted per tab. */
const QUICK_ACTIONS = new Set(['passkey_probe', 'passkey_list', 'passkey_signal']);

// After the user turns a request down in Kokos, the next one from the same tab
// is refused without asking for a moment, so a page cannot loop the prompt.
export const DENIED_COOLDOWN_MS = 10_000;

// How long the app may take from the moment a request is sent, waiting behind
// another request of the same site included. Below the host's 90 s and the port
// manager's 100 s, so nothing is signed or stored once those have given up.
export const APP_DEADLINE_MS = 85_000;

/** Most probes and lists one tab may send per PROBE_WINDOW_MS, hits and
 * misses alike. */
export const PROBE_BUDGET = 10;
export const PROBE_WINDOW_MS = 60_000;
/** Most Signal API calls one tab may send per PROBE_WINDOW_MS: a site sends a
 * few after a sign-in or on a settings page. */
export const SIGNAL_BUDGET = 10;

/** A create/get in flight. */
interface OpenRequest {
  origin: string;
  /** Names the request to the app in a later passkey_cancel. Made here, so a
   * page cannot name another page's request. */
  cancelId: string;
  /** The page's own id for it, as the content script reports a cancel. */
  reqId: string;
  sent: boolean;
  cancelled: boolean;
}

interface TabState {
  /** Its create/get in flight (one at a time per tab). */
  open: OpenRequest | null;
  /** Ids of requests cancelled before they got the slot. */
  cancelledEarly: Set<string>;
  /** Times of its recent probes and lists. */
  probes: number[];
  /** Times of its recent signals. */
  signals: number[];
  /** When Kokos last answered 'denied' there. */
  deniedAt: number | null;
  /** The tab is gone: a request still in the checks stops there. */
  closed: boolean;
}

/** What is known about each tab that asked; dropped when the tab closes. */
export type PasskeyState = Map<number, TabState>;

export function newPasskeyState(): PasskeyState {
  return new Map();
}

function tabState(state: PasskeyState, tabId: number): TabState {
  let tab = state.get(tabId);
  if (!tab) {
    tab = { open: null, cancelledEarly: new Set(), probes: [], signals: [], deniedAt: null, closed: false };
    state.set(tabId, tab);
  }
  return tab;
}

export interface PasskeyDeps {
  ownId: string;
  request(origin: string, action: string, payload: object): Promise<NmhResponse>;
  /** Takes back a request sent to the app. Goes over a connection of its own:
   * the one the request used waits for its answer. */
  cancel(origin: string, cancelId: string): void;
  newId(): string;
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
  /** The page's id of the request, named again in a passkey-cancel. */
  reqId?: unknown;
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
 * and the tab's state, or the refusal. */
async function admit(sender: PasskeySenderLike | undefined, deps: PasskeyDeps): Promise<{ origin: string; url: string; tab: TabState } | NmhResponse> {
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
  // Taken before the first wait, so a tab closed during the checks is noticed.
  const tab = tabState(deps.state, tabId);
  try {
    if (!(await deps.passkeysEnabled())) return err('denied', 'passkeys are turned off');
    if (!(await deps.isEnabled(url))) return err('denied', 'Kokos is not enabled on this site');
    if (!(await deps.hasHostPermission(origin))) return err('denied', 'no permission for this site');
  } catch {
    return err('denied', 'could not check this site');
  }
  if (tab.closed) return err('cancelled', 'the tab is closed');
  return { origin, url, tab };
}

/** Routes `{ type: 'passkey-request' }`; null for other messages. */
export async function routePasskeyMessage(msg: unknown, sender: PasskeySenderLike | undefined, deps: PasskeyDeps): Promise<NmhResponse | null> {
  if (!isPasskeyMsg(msg)) return null;
  if (!PASSKEY_ACTIONS.has(msg.action)) return err('bad_request', 'not a passkey action');
  const admitted = await admit(sender, deps);
  if ('ok' in admitted) return admitted;
  const { origin, url, tab } = admitted;

  const payload = pickPayload(msg.action, msg.payload);
  if (!payload) return err('bad_request', 'passkey request too large');
  // The page never chooses where it is: the background sets it.
  payload.origin = origin;
  payload.crossOrigin = false;

  // A signal is the site's own bookkeeping, not a request to the user: the
  // cooldown after a refusal does not hold it back.
  if (msg.action === 'passkey_signal') {
    const now = deps.now();
    const recent = tab.signals.filter((t) => now - t < PROBE_WINDOW_MS);
    if (recent.length >= SIGNAL_BUDGET) return err('denied', 'too many passkey signals');
    recent.push(now);
    tab.signals = recent;
    return deps.request(origin, msg.action, payload);
  }
  if (tab.deniedAt !== null && deps.now() - tab.deniedAt < DENIED_COOLDOWN_MS) {
    return err('denied', 'turned down a moment ago');
  }
  if (QUICK_ACTIONS.has(msg.action)) {
    const now = deps.now();
    const recent = tab.probes.filter((t) => now - t < PROBE_WINDOW_MS);
    if (recent.length >= PROBE_BUDGET) return err('denied', 'too many passkey requests');
    recent.push(now);
    tab.probes = recent;
    return deps.request(origin, msg.action, payload);
  }
  const reqId = typeof msg.reqId === 'string' ? msg.reqId : '';
  if (tab.cancelledEarly.delete(reqId)) return err('cancelled', 'the page gave the request up');
  // The content script sends one at a time per page, so a request still open
  // here belongs to a page that gave it up or is gone.
  cancelOpen(deps, tab);
  const open: OpenRequest = { origin, cancelId: deps.newId(), reqId, sent: false, cancelled: false };
  tab.open = open;
  try {
    if (msg.unlock === true) {
      const unlocked = await deps.unlock(url);
      if (open.cancelled) return err('cancelled', 'the page gave the request up');
      if (!unlocked.ok) {
        if (unlocked.error?.code === 'denied') tab.deniedAt = deps.now();
        return unlocked;
      }
    }
    payload.cancel_id = open.cancelId;
    payload.deadline_ms = deps.now() + APP_DEADLINE_MS;
    open.sent = true;
    const resp = await deps.request(origin, msg.action, payload);
    if (open.cancelled) return err('cancelled', 'the page gave the request up');
    if (!resp.ok && resp.error?.code === 'denied') tab.deniedAt = deps.now();
    return resp;
  } finally {
    if (tab.open === open) tab.open = null;
  }
}

/** Takes back the tab's open request: its app prompt closes, and nothing is
 * signed or stored for a page that no longer waits. */
function cancelOpen(deps: PasskeyDeps, tab: TabState): void {
  const open = tab.open;
  if (!open) return;
  tab.open = null;
  open.cancelled = true;
  if (open.sent) deps.cancel(open.origin, open.cancelId);
}

/** Handles `{ type: 'passkey-cancel', reqId }`: the page aborted the request,
 * timed it out or is going away. Touches the sender's own tab only. */
export function routePasskeyCancel(msg: unknown, sender: PasskeySenderLike | undefined, deps: PasskeyDeps): void {
  const reqId = (msg as { reqId?: unknown } | null)?.reqId;
  if (typeof reqId !== 'string' || !reqId) return;
  const tabId = sender?.tab?.id;
  if (!sender || sender.id !== deps.ownId || typeof tabId !== 'number' || sender.frameId !== 0) return;
  const tab = deps.state.get(tabId);
  if (!tab) return;
  if (tab.open?.reqId === reqId) cancelOpen(deps, tab);
  // Still in the checks above: remembered until it asks for its slot.
  else tab.cancelledEarly.add(reqId);
}

// The request fields the app reads, per action; nothing else from the page is
// passed on.
const FIELDS: Record<string, string[]> = {
  passkey_probe: ['purpose', 'rpId', 'userVerification'],
  passkey_list: ['rpId', 'allowCredentials', 'userVerification'],
  passkey_signal: ['kind', 'rpId', 'credentialId', 'userId', 'allAcceptedCredentialIds', 'name', 'displayName'],
  passkey_create: ['rp', 'user', 'challenge', 'pubKeyCredParams', 'excludeCredentials', 'authenticatorSelection', 'attestation', 'prf'],
  passkey_get: ['rpId', 'challenge', 'allowCredentials', 'userVerification', 'passkeyId', 'prf'],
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

/** Takes back a closed tab's request and forgets the tab. */
export function forgetTab(deps: PasskeyDeps, tabId: number): void {
  const tab = deps.state.get(tabId);
  if (!tab) return;
  cancelOpen(deps, tab);
  tab.closed = true;
  deps.state.delete(tabId);
}
