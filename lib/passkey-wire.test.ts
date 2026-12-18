import { describe, it, expect } from 'vitest';
import { parseAsk, probePayload, replyFor } from './passkey-wire';

describe('parseAsk', () => {
  it('accepts a well-formed request only', () => {
    expect(parseAsk(JSON.stringify({ id: 'pk-1', kind: 'get', payload: { rpId: 'a.example' } }))?.kind).toBe('get');
    for (const bad of [
      { id: 'pk-1', kind: 'sign', payload: {} },
      { id: '', kind: 'get', payload: {} },
      { id: 'pk-1', kind: 'get', payload: [] },
      { id: 'x'.repeat(101), kind: 'get', payload: {} },
    ]) expect(parseAsk(JSON.stringify(bad))).toBeNull();
    expect(parseAsk('{')).toBeNull();
    expect(parseAsk({ id: 'pk-1' })).toBeNull();
  });
});

describe('replyFor', () => {
  it('ends the request on a refusal and falls back otherwise', () => {
    expect(replyFor('invalid_state')).toEqual({ outcome: 'error', error: 'InvalidStateError' });
    expect(replyFor('denied')).toEqual({ outcome: 'error', error: 'NotAllowedError' });
    expect(replyFor('cancelled')).toEqual({ outcome: 'error', error: 'NotAllowedError' });
    expect(replyFor('timeout')).toEqual({ outcome: 'error', error: 'NotAllowedError' });
    for (const code of ['no_credential', 'not_supported', 'unknown_action', 'app_not_running', 'locked', 'consent_required', undefined]) {
      expect(replyFor(code).outcome).toBe('fallback');
    }
  });
});

describe('probePayload', () => {
  it('names the purpose and carries no challenge', () => {
    const create = probePayload({ id: 'a', kind: 'create', payload: { rp: { id: 'a.example' }, challenge: 'x', authenticatorSelection: { userVerification: 'required' } } });
    expect(create).toEqual({ purpose: 'create', rpId: 'a.example', userVerification: 'required' });
    const get = probePayload({ id: 'a', kind: 'get', payload: { rpId: 'a.example', challenge: 'x', allowCredentials: [{ id: 'AA' }] } });
    expect(get).toEqual({ purpose: 'get', rpId: 'a.example', userVerification: undefined });
  });
});
