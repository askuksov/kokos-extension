// Runs in the page's MAIN world at document_start, top frame only, and only on
// sites where Kokos is enabled with passkeys turned on (site-access.ts).
// Replaces navigator.credentials.create/get for publicKey requests and hands
// them to passkey-bridge (ISOLATED world), which asks the user in the page
// (Kokos or another device) and then the app. When Kokos does not take the
// request, the browser's own WebAuthn runs as if Kokos were not here.
//
// A conditional get (passkeys in the username field's autofill) runs the
// browser's own and Kokos's side by side: whichever list the user picks from
// answers, and the other is called off. The Signal API calls reach the
// browser and Kokos both.
//
// Nothing here is trusted: the page owns this world and can read or call
// everything in it. It can only ever get a signature for its own origin: the
// background sets the origin from the browser, the app checks the rpId against
// it and builds clientDataJSON itself, and the user approves in the app.

import { PK_CANCEL_EVENT, PK_REQ_EVENT, PK_RES_EVENT, PK_STAGE_EVENT, type PkReply } from '../lib/passkey-wire';
import {
  b64u, buf, copyResults, extensionResults, onlySupportedExtensions, prfForCreate, prfForGet,
} from '../lib/passkey-ext';

// The longest wait for the user (overlay + app prompt), whatever the page asks.
const MAX_WAIT_MS = 180_000;
const DEFAULT_WAIT_MS = 120_000;
const MIN_WAIT_MS = 30_000;
// passkey-bridge acknowledges a request while the event is being dispatched.
// No acknowledgement means it is not there (the extension was turned off or
// updated under an open page): the browser's WebAuthn then runs.
const ACK_WAIT_MS = 1_000;

export default defineContentScript({
  registration: 'runtime',
  matches: [],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    // Cross-origin frames keep the browser's WebAuthn (not supported in v1).
    if (window.top !== window || !window.isSecureContext) return;
    const creds = navigator.credentials;
    if (!creds || typeof PublicKeyCredential === 'undefined') return;
    install(creds);
  },
});

function install(creds: CredentialsContainer) {
  const nativeCreate = creds.create.bind(creds);
  const nativeGet = creds.get.bind(creds);
  let seq = 0;
  const pending = new Map<string, (r: PkReply) => void>();
  // Told when a request was acknowledged, then when the app prompt is up.
  const onStage = new Map<string, (stage: unknown) => void>();

  document.addEventListener(PK_STAGE_EVENT, (e) => {
    const raw = (e as CustomEvent).detail;
    if (typeof raw !== 'string') return;
    let msg: { id?: unknown; stage?: unknown };
    try { msg = JSON.parse(raw); } catch { return; }
    if (typeof msg.id === 'string') onStage.get(msg.id)?.(msg.stage);
  });

  document.addEventListener(PK_RES_EVENT, (e) => {
    const raw = (e as CustomEvent).detail;
    if (typeof raw !== 'string') return;
    let msg: PkReply;
    try { msg = JSON.parse(raw); } catch { return; }
    const done = typeof msg.id === 'string' ? pending.get(msg.id) : undefined;
    if (!done) return;
    pending.delete(msg.id);
    done(msg);
  });

  function waitMs(timeout: unknown): number {
    const n = typeof timeout === 'number' && Number.isFinite(timeout) ? timeout : DEFAULT_WAIT_MS;
    return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, n));
  }

  function ask(
    kind: 'create' | 'get' | 'conditional',
    payload: object,
    timeout: unknown,
    signal?: AbortSignal | null,
    onId?: (id: string) => void,
  ): Promise<PkReply> {
    const id = `pk-${Date.now()}-${++seq}`;
    onId?.(id);
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError(signal)); return; }
      const cancel = () => document.dispatchEvent(new CustomEvent(PK_CANCEL_EVENT, { detail: JSON.stringify({ id }) }));
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(ackTimer);
        onStage.delete(id);
        signal?.removeEventListener('abort', onAbort);
      };
      // A conditional request waits as long as the page keeps it open.
      const timer = kind === 'conditional' ? undefined : setTimeout(() => {
        pending.delete(id);
        cleanup();
        cancel();
        reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'));
      }, waitMs(timeout));
      const ackTimer = setTimeout(() => {
        pending.delete(id);
        cleanup();
        cancel();
        resolve({ id, outcome: 'fallback' });
      }, ACK_WAIT_MS);
      const onAbort = () => {
        pending.delete(id);
        cleanup();
        cancel();
        reject(abortError(signal!));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      onStage.set(id, (stage) => {
        clearTimeout(ackTimer);
        if (stage === 'app') clearTimeout(timer);
      });
      pending.set(id, (r) => { cleanup(); resolve(r); });
      document.dispatchEvent(new CustomEvent(PK_REQ_EVENT, { detail: JSON.stringify({ id, kind, payload }) }));
    });
  }

  const create = async function create(options?: CredentialCreationOptions): Promise<Credential | null> {
    const pk = options?.publicKey;
    if (!pk || !onlySupportedExtensions(pk.extensions)) return nativeCreate(options);
    let payload: Record<string, unknown>;
    let prf: Record<string, unknown> | null;
    try {
      prf = prfForCreate(pk.extensions);
      payload = {
        rp: { id: pk.rp?.id, name: pk.rp?.name },
        user: { id: b64u(pk.user.id), name: pk.user.name, displayName: pk.user.displayName },
        challenge: b64u(pk.challenge),
        pubKeyCredParams: (pk.pubKeyCredParams ?? []).map((p) => ({ type: p.type, alg: p.alg })),
        excludeCredentials: (pk.excludeCredentials ?? []).map((c) => ({ type: c.type, id: b64u(c.id) })),
        authenticatorSelection: pk.authenticatorSelection ?? null,
        attestation: pk.attestation ?? 'none',
      };
      if (prf) payload.prf = prf;
    } catch {
      // Malformed options: the browser reports them the standard way.
      return nativeCreate(options);
    }
    const r = await ask('create', payload, pk.timeout, options?.signal);
    if (r.outcome === 'ok' && r.result) {
      const credProps = !!(pk.extensions as Record<string, unknown> | undefined)?.credProps;
      return attestationCredential(r.result, { credProps, prf: prf !== null });
    }
    return settle(r, () => nativeCreate(options));
  };

  const get = async function get(options?: CredentialRequestOptions): Promise<Credential | null> {
    const pk = options?.publicKey;
    if (!pk) return nativeGet(options);
    if (!onlySupportedExtensions(pk.extensions)) return nativeGet(options);
    let payload: Record<string, unknown>;
    try {
      payload = getPayload(pk);
    } catch {
      return nativeGet(options);
    }
    const prf = 'prf' in payload;
    if (options?.mediation === 'conditional') return conditionalGet(options, payload, prf);
    const r = await ask('get', payload, pk.timeout, options?.signal);
    if (r.outcome === 'ok' && r.result) return assertionCredential(r.result, prf);
    return settle(r, () => nativeGet(options));
  };

  function getPayload(pk: PublicKeyCredentialRequestOptions): Record<string, unknown> {
    const allow = (pk.allowCredentials ?? []).map((c) => ({ type: c.type, id: b64u(c.id) }));
    const payload: Record<string, unknown> = {
      rpId: pk.rpId,
      challenge: b64u(pk.challenge),
      allowCredentials: allow,
      userVerification: pk.userVerification ?? 'preferred',
    };
    const prf = prfForGet(pk.extensions, allow.map((c) => c.id));
    if (prf) payload.prf = prf;
    return payload;
  }

  // Both lists at once: the browser's (its own and other providers'
  // passkeys) and Kokos's (in the field's Kokos list). The first credential
  // wins and the other side is called off; the request fails only when both
  // have ended without one, with the browser's error.
  function conditionalGet(options: CredentialRequestOptions, payload: object, prf: boolean): Promise<Credential | null> {
    const pageSignal = options.signal ?? null;
    if (pageSignal?.aborted) return Promise.reject(abortError(pageSignal));
    const nativeAc = new AbortController();
    const onPageAbort = () => nativeAc.abort(pageSignal!.reason);
    pageSignal?.addEventListener('abort', onPageAbort, { once: true });
    let ourId: string | null = null;
    return new Promise((resolve, reject) => {
      let done = false;
      let nativeEnded = false;
      let nativeError: unknown = null;
      let oursEnded = false;
      const finish = () => {
        done = true;
        pageSignal?.removeEventListener('abort', onPageAbort);
      };
      nativeGet({ ...options, signal: nativeAc.signal }).then(
        (cred) => {
          if (done) return;
          finish();
          if (ourId && !oursEnded) document.dispatchEvent(new CustomEvent(PK_CANCEL_EVENT, { detail: JSON.stringify({ id: ourId }) }));
          resolve(cred);
        },
        (e) => {
          nativeEnded = true;
          nativeError = e;
          if (done) return;
          if (pageSignal?.aborted) { finish(); reject(abortError(pageSignal)); return; }
          if (oursEnded) { finish(); reject(e); }
        },
      );
      ask('conditional', payload, undefined, pageSignal, (id) => { ourId = id; }).then(
        (r) => {
          oursEnded = true;
          if (done) return;
          if (r.outcome === 'ok' && r.result) {
            finish();
            nativeAc.abort(new DOMException('Another passkey was picked.', 'AbortError'));
            resolve(assertionCredential(r.result, prf));
            return;
          }
          if (nativeEnded) { finish(); reject(nativeError); }
        },
        (e) => {
          oursEnded = true;
          if (done) return;
          finish();
          nativeAc.abort(pageSignal?.reason);
          reject(e);
        },
      );
    });
  }

  function settle(r: PkReply, native: () => Promise<Credential | null>): Promise<Credential | null> {
    if (r.outcome === 'error') {
      const name = r.error === 'InvalidStateError' ? 'InvalidStateError' : 'NotAllowedError';
      const message = name === 'InvalidStateError'
        ? 'The authenticator already holds one of the excluded credentials.'
        : 'The operation either timed out or was not allowed.';
      return Promise.reject(new DOMException(message, name));
    }
    return native();
  }

  // Own data properties shadow the prototype's accessors; the native methods
  // would throw "Illegal invocation" on objects the browser did not make.
  Object.defineProperty(creds, 'create', { value: create, configurable: true, writable: true });
  Object.defineProperty(creds, 'get', { value: get, configurable: true, writable: true });

  // Kokos verifies the user itself (vault password, Touch ID or Windows
  // Hello), so a site may offer passkeys, and it takes part in conditional
  // UI (its own list in the username field). Conditional create (saving a
  // passkey after a password sign-in without asking) is not offered.
  const PKC = PublicKeyCredential as unknown as Record<string, unknown>;
  const nativeCaps = typeof PKC.getClientCapabilities === 'function'
    ? (PKC.getClientCapabilities as () => Promise<Record<string, boolean>>).bind(PublicKeyCredential)
    : null;
  defineStatic(PKC, 'isUserVerifyingPlatformAuthenticatorAvailable', async () => true);
  defineStatic(PKC, 'isConditionalMediationAvailable', async () => true);
  if (nativeCaps) {
    defineStatic(PKC, 'getClientCapabilities', async () => {
      let caps: Record<string, boolean> = {};
      try { caps = { ...(await nativeCaps()) }; } catch { /* keep the defaults below */ }
      return {
        ...caps,
        conditionalGet: true,
        conditionalCreate: false,
        passkeyPlatformAuthenticator: true,
        userVerifyingPlatformAuthenticator: true,
        signalUnknownCredential: true,
        signalAllAcceptedCredentials: true,
        signalCurrentUserDetails: true,
        'extension:credProps': true,
        'extension:prf': true,
      };
    });
  }

  // The Signal API: the site tells its passkey providers that a passkey is
  // gone, which ones are still valid, or the account's new name. Kokos hides
  // or brings back its own passkeys and renames them; nothing is deleted.
  // The browser's own call runs too and gives the page its answer (where the
  // browser has none, as Firefox, the call simply succeeds).
  for (const [name, kind, pick] of SIGNALS) {
    const native = typeof PKC[name] === 'function'
      ? (PKC[name] as (o: unknown) => Promise<void>).bind(PublicKeyCredential)
      : null;
    defineStatic(PKC, name, async (options: unknown) => {
      let payload: Record<string, unknown> | null = null;
      try { payload = pick(options); } catch { payload = null; }
      if (payload) {
        const detail = JSON.stringify({ id: `pk-${Date.now()}-${++seq}`, kind: 'signal', payload: { kind, ...payload } });
        document.dispatchEvent(new CustomEvent(PK_REQ_EVENT, { detail }));
      }
      if (native) return native(options);
      if (!payload) throw new TypeError(`${name}: bad options`);
      return undefined;
    });
  }
}

const str = (v: unknown): string => {
  if (typeof v !== 'string') throw new TypeError('not a string');
  return v;
};

// Each Signal API method, the kind the app knows it by, and the fields it
// reads (base64url strings, as the API takes them).
const SIGNALS: ReadonlyArray<[string, string, (o: unknown) => Record<string, unknown>]> = [
  ['signalUnknownCredential', 'unknown', (o) => {
    const r = o as Record<string, unknown>;
    return { rpId: str(r.rpId), credentialId: str(r.credentialId) };
  }],
  ['signalAllAcceptedCredentials', 'accepted', (o) => {
    const r = o as Record<string, unknown>;
    if (!Array.isArray(r.allAcceptedCredentialIds)) throw new TypeError('not a list');
    return { rpId: str(r.rpId), userId: str(r.userId), allAcceptedCredentialIds: r.allAcceptedCredentialIds.map(str) };
  }],
  ['signalCurrentUserDetails', 'details', (o) => {
    const r = o as Record<string, unknown>;
    return { rpId: str(r.rpId), userId: str(r.userId), name: str(r.name), displayName: str(r.displayName) };
  }],
];

function defineStatic(target: Record<string, unknown>, name: string, value: unknown) {
  try { Object.defineProperty(target, name, { value, configurable: true, writable: true }); } catch { /* frozen */ }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function define(target: object, props: Record<string, unknown>) {
  for (const [k, v] of Object.entries(props)) {
    Object.defineProperty(target, k, { value: v, enumerable: true, configurable: true });
  }
}

function attestationCredential(r: Record<string, unknown>, asked: { credProps: boolean; prf: boolean }): PublicKeyCredential {
  const clientDataJSON = buf(r.clientDataJSON);
  const attestationObject = buf(r.attestationObject);
  const authenticatorData = buf(r.authenticatorData);
  const publicKey = buf(r.publicKey);
  const alg = Number(r.publicKeyAlgorithm);
  const transports = Array.isArray(r.transports) ? (r.transports as string[]).map(String) : ['internal'];
  const response = Object.create(AuthenticatorAttestationResponse.prototype);
  define(response, {
    clientDataJSON,
    attestationObject,
    getTransports: () => [...transports],
    getAuthenticatorData: () => authenticatorData.slice(0),
    getPublicKey: () => publicKey.slice(0),
    getPublicKeyAlgorithm: () => alg,
  });
  const ext = extensionResults(r, { ...asked, create: true });
  const id = String(r.credentialId);
  const json = () => ({
    id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: structuredClone(ext.json),
    response: {
      clientDataJSON: r.clientDataJSON, attestationObject: r.attestationObject, authenticatorData: r.authenticatorData,
      transports: [...transports], publicKey: r.publicKey, publicKeyAlgorithm: alg,
    },
  });
  return credential(id, response, ext.results, json);
}

function assertionCredential(r: Record<string, unknown>, prf: boolean): PublicKeyCredential {
  const response = Object.create(AuthenticatorAssertionResponse.prototype);
  const userHandle = typeof r.userHandle === 'string' && r.userHandle ? buf(r.userHandle) : null;
  define(response, {
    clientDataJSON: buf(r.clientDataJSON),
    authenticatorData: buf(r.authenticatorData),
    signature: buf(r.signature),
    userHandle,
  });
  const ext = extensionResults(r, { prf });
  const id = String(r.credentialId);
  const json = () => ({
    id, rawId: id, type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: structuredClone(ext.json),
    response: {
      clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData,
      signature: r.signature, userHandle: r.userHandle || undefined,
    },
  });
  return credential(id, response, ext.results, json);
}

function credential(id: string, response: object, ext: Record<string, unknown>, toJSON: () => object): PublicKeyCredential {
  const cred = Object.create(PublicKeyCredential.prototype);
  define(cred, {
    id,
    rawId: buf(id),
    type: 'public-key',
    authenticatorAttachment: 'platform',
    response,
    getClientExtensionResults: () => copyResults(ext),
    toJSON,
  });
  return cred as PublicKeyCredential;
}

