import { describe, it, expect, vi } from 'vitest';
import {
  APP_DEADLINE_MS, DENIED_COOLDOWN_MS, PROBE_BUDGET, PROBE_WINDOW_MS, SIGNAL_BUDGET, forgetTab, newPasskeyState, pickPayload,
  routePasskeyCancel, routePasskeyMessage, securePageOrigin, type PasskeyDeps,
} from './passkey-bridge';
import type { NmhResponse } from './nmh-client';

const OK: NmhResponse = { id: '1', ok: true, payload: { credentialId: 'AA' } };

function deps(over: Partial<PasskeyDeps> = {}): PasskeyDeps & { request: ReturnType<typeof vi.fn> } {
  let t = 1_000;
  let ids = 0;
  return {
    ownId: 'ext',
    request: vi.fn(async () => OK),
    cancel: vi.fn(),
    newId: () => `c${++ids}`,
    passkeysEnabled: async () => true,
    isEnabled: async () => true,
    hasHostPermission: async () => true,
    unlock: vi.fn(async () => ({ id: 'u', ok: true, payload: { unlocked: true } })),
    now: () => (t += 1),
    state: newPasskeyState(),
    ...over,
  } as PasskeyDeps & { request: ReturnType<typeof vi.fn> };
}

const sender = { id: 'ext', url: 'https://login.example.com/signin', origin: 'https://login.example.com', frameId: 0, tab: { id: 7 } };
const msg = (action: string, payload: object = { challenge: 'AQID', origin: 'https://evil.example' }, unlock = false, reqId = 'r1') =>
  ({ type: 'passkey-request', action, payload, unlock, reqId });
/** A request mock whose first call waits until released; later ones answer at once. */
function heldRequest() {
  let release: (r: NmhResponse) => void = () => {};
  const request = vi.fn()
    .mockImplementationOnce(() => new Promise<NmhResponse>((r) => { release = r; }))
    .mockResolvedValue(OK);
  return { request, release: (r: NmhResponse) => release(r) };
}

describe('routePasskeyMessage', () => {
  it('ignores other messages', async () => {
    expect(await routePasskeyMessage({ type: 'nmh-request' }, sender, deps())).toBeNull();
  });

  it('sets the origin from the browser, never from the page', async () => {
    const d = deps({ now: () => 5 });
    await routePasskeyMessage(msg('passkey_get', { origin: 'https://evil.example', topOrigin: 'x', crossOrigin: true, cancel_id: 'x', deadline_ms: 1 }), sender, d);
    expect(d.request).toHaveBeenCalledWith('https://login.example.com', 'passkey_get',
      { origin: 'https://login.example.com', crossOrigin: false, cancel_id: 'c1', deadline_ms: 5 + APP_DEADLINE_MS });
  });

  it('falls back to the origin of sender.url when sender.origin is missing', async () => {
    const d = deps();
    await routePasskeyMessage(msg('passkey_probe'), { ...sender, origin: undefined }, d);
    expect((d.request.mock.calls[0] as unknown[])[2]).toMatchObject({ origin: 'https://login.example.com' });
  });

  it('refuses a foreign sender, a subframe, a non-tab and an insecure page', async () => {
    const d = deps();
    for (const s of [
      { ...sender, id: 'other' },
      { ...sender, frameId: 3 },
      { ...sender, tab: undefined },
      { ...sender, origin: 'http://login.example.com', url: 'http://login.example.com/' },
      undefined,
    ]) {
      const r = await routePasskeyMessage(msg('passkey_get'), s, d);
      expect(r?.error?.code).toBe('denied');
    }
    expect(d.request).not.toHaveBeenCalled();
  });

  it('refuses when passkeys are off, the site is not enabled or the permission is gone', async () => {
    for (const over of [
      { passkeysEnabled: async () => false },
      { isEnabled: async () => false },
      { hasHostPermission: async () => false },
    ]) {
      const d = deps(over);
      expect((await routePasskeyMessage(msg('passkey_get'), sender, d))?.error?.code).toBe('denied');
      expect(d.request).not.toHaveBeenCalled();
    }
  });

  it('fails closed when a check throws', async () => {
    const d = deps({ hasHostPermission: async () => { throw new Error('boom'); } });
    expect((await routePasskeyMessage(msg('passkey_get'), sender, d))?.error?.code).toBe('denied');
    expect(d.request).not.toHaveBeenCalled();
  });

  it('refuses non-passkey actions', async () => {
    const d = deps();
    expect((await routePasskeyMessage(msg('get_secret'), sender, d))?.error?.code).toBe('bad_request');
    expect(d.request).not.toHaveBeenCalled();
  });

  it('keeps one request per tab: a new one takes the old one back', async () => {
    const held = heldRequest();
    const d = deps({ request: held.request });
    const first = routePasskeyMessage(msg('passkey_get'), sender, d);
    await vi.waitFor(() => expect(d.request).toHaveBeenCalledTimes(1));
    expect((await routePasskeyMessage(msg('passkey_get', {}, false, 'r2'), sender, d))?.ok).toBe(true);
    expect(d.cancel).toHaveBeenCalledTimes(1);
    expect(d.cancel).toHaveBeenCalledWith('https://login.example.com', 'c1');
    // An approval that still comes in goes to nobody.
    held.release(OK);
    expect((await first)?.error?.code).toBe('cancelled');
    expect(d.state.get(7)?.open).toBeNull();
  });

  it('takes a sent request back when the page cancels it, with no cooldown', async () => {
    const held = heldRequest();
    const d = deps({ request: held.request });
    const first = routePasskeyMessage(msg('passkey_get'), sender, d);
    await vi.waitFor(() => expect(d.request).toHaveBeenCalledTimes(1));
    const cancel = { type: 'passkey-cancel', reqId: 'r1' };
    routePasskeyCancel(cancel, { ...sender, id: 'other' }, d);
    routePasskeyCancel(cancel, { ...sender, frameId: 2 }, d);
    routePasskeyCancel(cancel, { ...sender, tab: { id: 8 } }, d);
    routePasskeyCancel({ type: 'passkey-cancel', reqId: 'r0' }, sender, d);
    expect(d.cancel).not.toHaveBeenCalled();
    routePasskeyCancel(cancel, sender, d);
    expect(d.cancel).toHaveBeenCalledWith('https://login.example.com', 'c1');
    held.release({ id: '1', ok: false, error: { code: 'denied', message: '' } });
    expect((await first)?.error?.code).toBe('cancelled');
    expect((await routePasskeyMessage(msg('passkey_get', {}, false, 'r2'), sender, d))?.ok).toBe(true);
  });

  it('never sends a request cancelled before it reached the app', async () => {
    // During the checks.
    const d = deps();
    const early = routePasskeyMessage(msg('passkey_get'), sender, d);
    routePasskeyCancel({ type: 'passkey-cancel', reqId: 'r1' }, sender, d);
    expect((await early)?.error?.code).toBe('cancelled');
    expect(d.request).not.toHaveBeenCalled();
    // During the unlock.
    let unlocked: (r: NmhResponse) => void = () => {};
    const u = deps({ unlock: vi.fn(() => new Promise<NmhResponse>((r) => { unlocked = r; })) });
    const waiting = routePasskeyMessage(msg('passkey_get', {}, true), sender, u);
    await vi.waitFor(() => expect(u.unlock).toHaveBeenCalledTimes(1));
    routePasskeyCancel({ type: 'passkey-cancel', reqId: 'r1' }, sender, u);
    unlocked(OK);
    expect((await waiting)?.error?.code).toBe('cancelled');
    expect(u.request).not.toHaveBeenCalled();
    expect(u.cancel).not.toHaveBeenCalled();
  });

  it('a cancel during the unlock starts no cooldown, even if the unlock is turned down', async () => {
    let unlocked: (r: NmhResponse) => void = () => {};
    const d = deps({ unlock: vi.fn(() => new Promise<NmhResponse>((r) => { unlocked = r; })) });
    const waiting = routePasskeyMessage(msg('passkey_get', {}, true), sender, d);
    await vi.waitFor(() => expect(d.unlock).toHaveBeenCalledTimes(1));
    routePasskeyCancel({ type: 'passkey-cancel', reqId: 'r1' }, sender, d);
    unlocked({ id: 'u', ok: false, error: { code: 'denied', message: '' } });
    expect((await waiting)?.error?.code).toBe('cancelled');
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.ok).toBe(true);
  });

  it('remembers every request cancelled during the checks', async () => {
    const d = deps();
    const both = [1, 2].map((n) => routePasskeyMessage(msg('passkey_get', {}, false, `r${n}`), sender, d));
    for (const n of [1, 2]) routePasskeyCancel({ type: 'passkey-cancel', reqId: `r${n}` }, sender, d);
    for (const r of await Promise.all(both)) expect(r?.error?.code).toBe('cancelled');
    expect(d.request).not.toHaveBeenCalled();
  });

  it('stops a request or probe whose tab closes during the checks', async () => {
    for (const action of ['passkey_get', 'passkey_probe']) {
      const d = deps();
      const r = routePasskeyMessage(msg(action), sender, d);
      forgetTab(d, 7);
      expect((await r)?.error?.code).toBe('cancelled');
      expect(d.request).not.toHaveBeenCalled();
      expect(d.state.size).toBe(0);
    }
  });

  it('takes the request back when its tab closes', async () => {
    const held = heldRequest();
    const d = deps({ request: held.request });
    const first = routePasskeyMessage(msg('passkey_create'), sender, d);
    await vi.waitFor(() => expect(d.request).toHaveBeenCalledTimes(1));
    forgetTab(d, 7);
    expect(d.cancel).toHaveBeenCalledWith('https://login.example.com', 'c1');
    held.release(OK);
    expect((await first)?.error?.code).toBe('cancelled');
  });

  it('cools down after a denial, then asks again', async () => {
    let now = 0;
    const d = deps({ request: vi.fn(async () => ({ id: '1', ok: false, error: { code: 'denied', message: '' } })), now: () => now });
    await routePasskeyMessage(msg('passkey_get'), sender, d);
    now = DENIED_COOLDOWN_MS - 1;
    expect((await routePasskeyMessage(msg('passkey_get'), sender, d))?.error?.message).toMatch(/moment ago/);
    expect(d.request).toHaveBeenCalledTimes(1);
    now = DENIED_COOLDOWN_MS + 1;
    await routePasskeyMessage(msg('passkey_get'), sender, d);
    expect(d.request).toHaveBeenCalledTimes(2);
    forgetTab(d, 7);
    expect(d.state.size).toBe(0);
  });

  it('unlocks first when asked, and stops if the unlock fails', async () => {
    const d = deps();
    await routePasskeyMessage(msg('passkey_get', {}, true), sender, d);
    expect(d.unlock).toHaveBeenCalledWith(sender.url);
    expect(d.request).toHaveBeenCalledTimes(1);
    const refused = deps({ unlock: vi.fn(async () => ({ id: 'u', ok: false, error: { code: 'denied', message: '' } })) });
    expect((await routePasskeyMessage(msg('passkey_get', {}, true), sender, refused))?.error?.code).toBe('denied');
    expect(refused.request).not.toHaveBeenCalled();
  });

  it('probes without taking the per-tab slot', async () => {
    const held = heldRequest();
    const d = deps({ request: held.request });
    const first = routePasskeyMessage(msg('passkey_get'), sender, d);
    await vi.waitFor(() => expect(d.request).toHaveBeenCalledTimes(1));
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.ok).toBe(true);
    expect(d.cancel).not.toHaveBeenCalled();
    held.release(OK);
    expect((await first)?.ok).toBe(true);
  });
});

describe('pickPayload', () => {
  it('passes on only the fields the app reads', () => {
    expect(pickPayload('passkey_get', { rpId: 'a', challenge: 'c', evil: 1, origin: 'x' })).toEqual({ rpId: 'a', challenge: 'c' });
    expect(pickPayload('passkey_create', { rp: { id: 'a' }, user: {}, topOrigin: 'x' })).toEqual({ rp: { id: 'a' }, user: {} });
    expect(pickPayload('get_secret', { entry_id: 'e' })).toEqual({});
    const prf = { eval: { first: 'AQID' } };
    expect(pickPayload('passkey_get', { rpId: 'a', prf })).toEqual({ rpId: 'a', prf });
    expect(pickPayload('passkey_create', { rp: { id: 'a' }, prf })).toEqual({ rp: { id: 'a' }, prf });
    expect(pickPayload('passkey_list', { rpId: 'a', prf })).toEqual({ rpId: 'a' });
  });
  it('refuses an oversized request', () => {
    expect(pickPayload('passkey_get', { challenge: 'x'.repeat(70_000) })).toBeNull();
  });
});

describe('probe budget', () => {
  it('allows PROBE_BUDGET probes per window per tab, then refuses', async () => {
    let now = 0;
    const d = deps({ now: () => now });
    for (let i = 0; i < PROBE_BUDGET; i++) {
      expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.ok).toBe(true);
    }
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.error?.code).toBe('denied');
    now = PROBE_WINDOW_MS;
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.ok).toBe(true);
  });
  it('never passes the page allow list in a probe', () => {
    expect(pickPayload('passkey_probe', { rpId: 'a', allowCredentials: [{ id: 'AA' }] })).toEqual({ rpId: 'a' });
  });
});

describe('passkey_list', () => {
  it('shares the probe budget and takes no slot', async () => {
    let now = 0;
    const d = deps({ now: () => now });
    for (let i = 0; i < PROBE_BUDGET / 2; i++) {
      expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.ok).toBe(true);
      expect((await routePasskeyMessage(msg('passkey_list', { rpId: 'example.com' }), sender, d))?.ok).toBe(true);
    }
    expect((await routePasskeyMessage(msg('passkey_list'), sender, d))?.error?.code).toBe('denied');
    expect(d.state.get(7)?.open).toBeNull();
  });
  it('passes the allow list: the list goes to the extension, not the page', () => {
    expect(pickPayload('passkey_list', { rpId: 'a', allowCredentials: [{ id: 'AA' }], challenge: 'x' }))
      .toEqual({ rpId: 'a', allowCredentials: [{ id: 'AA' }] });
  });
  it('passes the picked passkey id with a get', () => {
    expect(pickPayload('passkey_get', { rpId: 'a', challenge: 'x', passkeyId: 'p1', other: 1 }))
      .toEqual({ rpId: 'a', challenge: 'x', passkeyId: 'p1' });
  });
});

describe('passkey_signal', () => {
  it('has its own budget and is not held back by the cooldown', async () => {
    let now = 0;
    const answers: NmhResponse[] = [{ id: '1', ok: false, error: { code: 'denied', message: '' } }];
    const d = deps({ request: vi.fn(async () => answers.shift() ?? OK), now: () => now });
    await routePasskeyMessage(msg('passkey_get'), sender, d);
    now = 1;
    for (let i = 0; i < SIGNAL_BUDGET; i++) {
      expect((await routePasskeyMessage(msg('passkey_signal', { kind: 'unknown', rpId: 'a', credentialId: 'AA' }), sender, d))?.ok).toBe(true);
    }
    expect((await routePasskeyMessage(msg('passkey_signal', { kind: 'unknown' }), sender, d))?.error?.code).toBe('denied');
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.error?.code).toBe('denied');
    now = PROBE_WINDOW_MS + 1;
    expect((await routePasskeyMessage(msg('passkey_signal', { kind: 'unknown' }), sender, d))?.ok).toBe(true);
  });
  it('passes only the signal fields, with the origin from the browser', async () => {
    const d = deps();
    await routePasskeyMessage(msg('passkey_signal', {
      kind: 'accepted', rpId: 'example.com', userId: 'AQ', allAcceptedCredentialIds: ['AA'], origin: 'https://evil.example', challenge: 'x',
    }), sender, d);
    expect(d.request).toHaveBeenCalledWith('https://login.example.com', 'passkey_signal', {
      kind: 'accepted', rpId: 'example.com', userId: 'AQ', allAcceptedCredentialIds: ['AA'], origin: 'https://login.example.com', crossOrigin: false,
    });
  });
});

describe('probe cooldown', () => {
  it('a probe is refused during the cooldown too', async () => {
    let now = 0;
    const d = deps({ request: vi.fn(async () => ({ id: '1', ok: false, error: { code: 'denied', message: '' } })), now: () => now });
    await routePasskeyMessage(msg('passkey_get'), sender, d);
    now = 1;
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.error?.code).toBe('denied');
    expect(d.request).toHaveBeenCalledTimes(1);
  });
});

describe('securePageOrigin', () => {
  it('takes https and localhost http only', () => {
    expect(securePageOrigin('https://a.example')).toBe('https://a.example');
    expect(securePageOrigin('http://localhost:3000')).toBe('http://localhost:3000');
    expect(securePageOrigin('http://app.localhost')).toBe('http://app.localhost');
    expect(securePageOrigin('http://a.example')).toBeNull();
    expect(securePageOrigin('https://a.example/path')).toBeNull();
    expect(securePageOrigin('null')).toBeNull();
    expect(securePageOrigin(undefined)).toBeNull();
  });
});
