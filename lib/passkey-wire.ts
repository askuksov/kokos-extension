// The page-side channel between passkey-main (MAIN world) and passkey-bridge
// (ISOLATED world): CustomEvents on `document` whose detail is a JSON string.
// Strings cross the world boundary unchanged in Chrome and in Firefox (Xray
// wrappers would hide an object's fields). The page can read and send these
// events too, which is fine: it can only ask for its own origin, and every
// check happens in the background and the app.

export const PK_REQ_EVENT = 'kokos-passkey-req';
export const PK_RES_EVENT = 'kokos-passkey-res';
export const PK_CANCEL_EVENT = 'kokos-passkey-cancel';
/** ISOLATED -> MAIN: the request arrived (`stage: 'ack'`), then reached the
 * app prompt (`stage: 'app'`). */
export const PK_STAGE_EVENT = 'kokos-passkey-stage';

/** MAIN -> ISOLATED.
 * - create / get: a modal request; the page waits for the answer;
 * - conditional: a get with `mediation: 'conditional'`, answered when the user
 *   picks a passkey in the username field's list (or never);
 * - signal: the WebAuthn Signal API, no answer. */
export type PkKind = 'create' | 'get' | 'conditional' | 'signal';

export interface PkAsk {
  id: string;
  kind: PkKind;
  payload: Record<string, unknown>;
}

const KINDS: ReadonlySet<string> = new Set<PkKind>(['create', 'get', 'conditional', 'signal']);

/** Where passkey-bridge leaves the conditional request for the username
 * field's list (content.ts). Both run in the extension's isolated world of the
 * top frame, which the page cannot see. */
export const PK_CONDITIONAL_KEY = '__kokosPasskeyConditional';

/** A passkey offered in the username field's list (no key, no credential id). */
export interface PkListItem {
  id: string;
  userName: string | null;
  userDisplayName: string | null;
  title: string;
}

/** How a pick in the list ended. */
export type PkPickOutcome = 'ok' | 'denied' | 'gone' | 'error';

/** The conditional request as the list sees it. */
export interface PkConditional {
  /** A conditional request is waiting. */
  pending(): boolean;
  /** Its passkeys, or the app's error (`locked` included). `request` names
   * the conditional request the list was drawn for. */
  list(): Promise<{ ok: true; items: PkListItem[]; request: string | null } | { ok: false; code: string }>;
  /** Signs in with the picked passkey; the app asks as for any sign-in.
   * 'gone' when `request` is no longer the page's conditional request: a row
   * from an older list never answers a newer request. */
  pick(id: string, request: string | null): Promise<PkPickOutcome>;
  /** Told when a conditional request starts or ends. */
  onChange(cb: () => void): void;
}

/** ISOLATED -> MAIN.
 * - ok: the app's answer, built into a credential by passkey-main;
 * - fallback: Kokos does not take it, the browser's own WebAuthn runs;
 * - error: the request ends with this DOMException name. */
export interface PkReply {
  id: string;
  outcome: 'ok' | 'fallback' | 'error';
  result?: Record<string, unknown>;
  error?: 'NotAllowedError' | 'InvalidStateError';
}

/** What the page sees for an app error code. A refusal in Kokos ends the
 * request; anything that means "Kokos cannot answer this" falls back to the
 * browser. After the app window took focus a fallback may fail in Firefox,
 * which the browser then reports itself. */
export function replyFor(code: string | undefined): Pick<PkReply, 'outcome' | 'error'> {
  switch (code) {
    case 'invalid_state': return { outcome: 'error', error: 'InvalidStateError' };
    case 'denied':
    case 'cancelled':
    case 'timeout':
    case 'bad_request':
    case 'internal':
      return { outcome: 'error', error: 'NotAllowedError' };
    default:
      // no_credential, not_supported, rp_id_invalid, locked, no_vault,
      // unknown_action (an older app), app_not_running, consent_required…
      return { outcome: 'fallback' };
  }
}

/** Parses a MAIN-world request; null when it is not one. */
export function parseAsk(raw: unknown): PkAsk | null {
  if (typeof raw !== 'string') return null;
  let m: Record<string, unknown>;
  try { m = JSON.parse(raw); } catch { return null; }
  if (typeof m !== 'object' || m === null) return null;
  if (typeof m.id !== 'string' || m.id.length === 0 || m.id.length > 100) return null;
  if (typeof m.kind !== 'string' || !KINDS.has(m.kind)) return null;
  if (typeof m.payload !== 'object' || m.payload === null || Array.isArray(m.payload)) return null;
  return { id: m.id, kind: m.kind as PkKind, payload: m.payload as Record<string, unknown> };
}

/** The `passkey_list` payload for a conditional request. Unlike the probe it
 * carries `allowCredentials`: the list goes to the extension, never to the
 * page, which learns nothing until the user picks a passkey. */
export function listPayload(ask: PkAsk): Record<string, unknown> {
  const p = ask.payload;
  return { rpId: p.rpId, allowCredentials: p.allowCredentials, userVerification: p.userVerification };
}

/** Parses a `passkey_list` answer's items; anything malformed is dropped. */
export function listItems(payload: unknown): PkListItem[] {
  const raw = (payload as { passkeys?: unknown } | null)?.passkeys;
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
  const out: PkListItem[] = [];
  for (const r of raw.slice(0, 50)) {
    const o = r as Record<string, unknown> | null;
    const id = str(o?.id);
    if (!id) continue;
    out.push({ id, userName: str(o?.userName), userDisplayName: str(o?.userDisplayName), title: str(o?.title) ?? '' });
  }
  return out;
}

/** The probe a request needs before anything is shown: whether a vault can
 * take a new passkey (create) or holds one for the site (get). The page's
 * allowCredentials are not sent: a page could otherwise test its account ids
 * one by one to learn who the visitor is. The probe says only whether Kokos
 * has any passkey for the site; the real request filters by the list. */
export function probePayload(ask: PkAsk): Record<string, unknown> {
  const p = ask.payload;
  if (ask.kind === 'create') {
    const rp = (p.rp ?? {}) as Record<string, unknown>;
    const sel = (p.authenticatorSelection ?? {}) as Record<string, unknown>;
    return { purpose: 'create', rpId: rp.id, userVerification: sel?.userVerification };
  }
  return { purpose: 'get', rpId: p.rpId, userVerification: p.userVerification };
}
