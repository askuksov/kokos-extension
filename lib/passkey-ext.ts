// WebAuthn extensions Kokos answers, and the binary codec passkey-main uses
// for the app's base64url fields. Pure functions: passkey-main runs them in the
// page's MAIN world, the tests run them in node.
//
// - credProps: `{ rk: true }` on create (every Kokos passkey is discoverable).
// - prf: `eval` / `evalByCredential` inputs go to the app, which derives the
//   results from the passkey's own secret. A passkey without one answers with
//   no results, as a security key without hmac-secret would.
//
// Any other extension (largeBlob, appid…) sends the request to the browser,
// which can return its result. So does a prf request the spec says to refuse
// (evalByCredential on create, or with no allowCredentials, or keyed by an id
// the list does not hold): the browser then throws the standard error.

const SUPPORTED = new Set(['credProps', 'prf']);

/** True when Kokos can answer every extension the request carries. */
export function onlySupportedExtensions(ext: unknown): boolean {
  if (ext === undefined || ext === null) return true;
  if (typeof ext !== 'object') return false;
  return Object.keys(ext).every((k) => SUPPORTED.has(k));
}

function isBufferSource(v: unknown): v is BufferSource {
  return ArrayBuffer.isView(v) || Object.prototype.toString.call(v) === '[object ArrayBuffer]';
}

/** base64url of a BufferSource, without padding. */
export function b64u(src: BufferSource): string {
  // ArrayBuffer.isView, not instanceof: a buffer made in another frame has
  // another realm's ArrayBuffer.
  const bytes = ArrayBuffer.isView(src)
    ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
    : new Uint8Array(src as ArrayBuffer);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The bytes of a base64url string (padding tolerated). */
export function buf(v: unknown): ArrayBuffer {
  const s = String(v ?? '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

/** A credential id the way the app writes it: base64url of its bytes. */
function canonicalId(id: string): string {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(id)) throw new SyntaxError('evalByCredential: not base64url');
  return b64u(buf(id));
}

/** `{ first, second? }` with base64url strings; throws on anything else. */
function inputs(v: unknown): { first: string; second?: string } {
  const o = v as { first?: unknown; second?: unknown } | null;
  if (typeof o !== 'object' || o === null || !isBufferSource(o.first)) throw new TypeError('prf: first must be a BufferSource');
  const out: { first: string; second?: string } = { first: b64u(o.first) };
  if (o.second !== undefined) {
    if (!isBufferSource(o.second)) throw new TypeError('prf: second must be a BufferSource');
    out.second = b64u(o.second);
  }
  return out;
}

/** The `prf` the app reads for a create(): `{ eval? }`, or null when the page
 * did not ask. Throws where the browser must answer instead. */
export function prfForCreate(ext: unknown): Record<string, unknown> | null {
  const prf = (ext as { prf?: unknown } | null | undefined)?.prf;
  if (prf === undefined) return null;
  if (typeof prf !== 'object' || prf === null) throw new TypeError('prf: not an object');
  const p = prf as { eval?: unknown; evalByCredential?: unknown };
  // The spec answers NotSupportedError: there is no credential yet.
  if (p.evalByCredential !== undefined) throw new TypeError('prf: evalByCredential on create');
  return p.eval === undefined ? {} : { eval: inputs(p.eval) };
}

/** The `prf` the app reads for a get(): `{ eval?, evalByCredential? }` keyed
 * by base64url credential id, or null when the page did not ask. `allow` is
 * the request's allowCredentials as base64url. Throws where the browser must
 * answer instead. */
export function prfForGet(ext: unknown, allow: string[]): Record<string, unknown> | null {
  const prf = (ext as { prf?: unknown } | null | undefined)?.prf;
  if (prf === undefined) return null;
  if (typeof prf !== 'object' || prf === null) throw new TypeError('prf: not an object');
  const p = prf as { eval?: unknown; evalByCredential?: unknown };
  const out: Record<string, unknown> = {};
  if (p.eval !== undefined) out.eval = inputs(p.eval);
  if (p.evalByCredential !== undefined) {
    if (typeof p.evalByCredential !== 'object' || p.evalByCredential === null) throw new TypeError('prf: evalByCredential');
    const entries = Object.entries(p.evalByCredential as Record<string, unknown>);
    if (entries.length > 0) {
      // Spec: NotSupportedError without an allow list, SyntaxError for an id
      // that is not base64url or not in it.
      if (allow.length === 0) throw new TypeError('prf: evalByCredential without allowCredentials');
      const listed = new Set(allow.map(canonicalId));
      const by: Record<string, unknown> = {};
      for (const [id, v] of entries) {
        const key = canonicalId(id);
        if (!listed.has(key)) throw new SyntaxError('prf: evalByCredential names an id not in allowCredentials');
        by[key] = inputs(v);
      }
      out.evalByCredential = by;
    }
  }
  return out;
}

type PrfResultsWire = { first?: unknown; second?: unknown };

/** The page's extension results from the app's answer: what
 * `getClientExtensionResults()` returns and what `toJSON()` lists. On create
 * `prf.enabled` is always there (false when the app did not say true, as from
 * an older app); on get it is not, as the spec defines it for create only.
 * Results that do not decode are left out rather than failing a request the
 * user already approved. */
export function extensionResults(
  app: Record<string, unknown>,
  opts: { credProps?: boolean; prf?: boolean; create?: boolean },
): { results: Record<string, unknown>; json: Record<string, unknown> } {
  const results: Record<string, unknown> = {};
  const json: Record<string, unknown> = {};
  if (opts.credProps) {
    results.credProps = { rk: true };
    json.credProps = { rk: true };
  }
  if (opts.prf) {
    const raw = (app.prf ?? {}) as { enabled?: unknown; results?: PrfResultsWire };
    const r: Record<string, unknown> = {};
    const j: Record<string, unknown> = {};
    if (opts.create) {
      const enabled = raw.enabled === true;
      r.enabled = enabled;
      j.enabled = enabled;
    }
    const res = raw.results;
    if (res && typeof res.first === 'string') {
      try {
        const second = typeof res.second === 'string' ? { second: buf(res.second) } : {};
        r.results = { first: buf(res.first), ...second };
        j.results = { first: res.first, ...(typeof res.second === 'string' ? { second: res.second } : {}) };
      } catch { /* not base64: no results */ }
    }
    results.prf = r;
    json.prf = j;
  }
  return { results, json };
}

/** A fresh copy of extension results: ArrayBuffers are copied, so a page that
 * changes one does not change the next call's. */
export function copyResults(r: Record<string, unknown>): Record<string, unknown> {
  const prf = r.prf as { enabled?: boolean; results?: { first: ArrayBuffer; second?: ArrayBuffer } } | undefined;
  if (!prf) return { ...r };
  const out: Record<string, unknown> = { ...prf };
  if (prf.results) {
    out.results = {
      first: prf.results.first.slice(0),
      ...(prf.results.second ? { second: prf.results.second.slice(0) } : {}),
    };
  }
  return { ...r, prf: out };
}
