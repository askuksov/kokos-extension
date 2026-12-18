import { describe, it, expect, vi } from 'vitest';
import {
  DENIED_COOLDOWN_MS, PROBE_BUDGET, PROBE_WINDOW_MS, forgetTab, newPasskeyState, pickPayload, routePasskeyMessage,
  securePageOrigin, type PasskeyDeps,
} from './passkey-bridge';
import type { NmhResponse } from './nmh-client';

const OK: NmhResponse = { id: '1', ok: true, payload: { credentialId: 'AA' } };

function deps(over: Partial<PasskeyDeps> = {}): PasskeyDeps & { request: ReturnType<typeof vi.fn> } {
  let t = 1_000;
  return {
    ownId: 'ext',
    request: vi.fn(async () => OK),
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
const msg = (action: string, payload: object = { challenge: 'AQID', origin: 'https://evil.example' }, unlock = false) =>
  ({ type: 'passkey-request', action, payload, unlock });

describe('routePasskeyMessage', () => {
  it('ignores other messages', async () => {
    expect(await routePasskeyMessage({ type: 'nmh-request' }, sender, deps())).toBeNull();
  });

  it('sets the origin from the browser, never from the page', async () => {
    const d = deps();
    await routePasskeyMessage(msg('passkey_get', { origin: 'https://evil.example', topOrigin: 'x', crossOrigin: true }), sender, d);
    expect(d.request).toHaveBeenCalledWith('https://login.example.com', 'passkey_get',
      { origin: 'https://login.example.com', crossOrigin: false });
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

  it('allows one request per tab at a time', async () => {
    let release: (r: NmhResponse) => void = () => {};
    // The first request waits until released; later ones answer at once.
    const request = vi.fn()
      .mockImplementationOnce(() => new Promise<NmhResponse>((r) => { release = r; }))
      .mockResolvedValue(OK);
    const d = deps({ request });
    const first = routePasskeyMessage(msg('passkey_get'), sender, d);
    // The first request holds the tab once it has reached the app.
    await vi.waitFor(() => expect(d.request).toHaveBeenCalledTimes(1));
    expect((await routePasskeyMessage(msg('passkey_get'), sender, d))?.error?.code).toBe('denied');
    release(OK);
    expect((await first)?.ok).toBe(true);
    expect((await routePasskeyMessage(msg('passkey_get'), sender, d))?.ok).toBe(true);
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
    forgetTab(d.state, 7);
    expect(d.state.deniedAt.size).toBe(0);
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
    const d = deps();
    d.state.busyTabs.add(7);
    expect((await routePasskeyMessage(msg('passkey_probe'), sender, d))?.ok).toBe(true);
  });
});

describe('pickPayload', () => {
  it('passes on only the fields the app reads', () => {
    expect(pickPayload('passkey_get', { rpId: 'a', challenge: 'c', evil: 1, origin: 'x' })).toEqual({ rpId: 'a', challenge: 'c' });
    expect(pickPayload('passkey_create', { rp: { id: 'a' }, user: {}, topOrigin: 'x' })).toEqual({ rp: { id: 'a' }, user: {} });
    expect(pickPayload('get_secret', { entry_id: 'e' })).toEqual({});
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
