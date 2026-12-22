import { describe, it, expect } from 'vitest';
import {
  b64u, buf, copyResults, extensionResults, onlySupportedExtensions, prfForCreate, prfForGet,
} from './passkey-ext';

const bytes = (...b: number[]) => new Uint8Array(b);

describe('onlySupportedExtensions', () => {
  it('takes credProps and prf, nothing else', () => {
    expect(onlySupportedExtensions(undefined)).toBe(true);
    expect(onlySupportedExtensions({ credProps: true, prf: {} })).toBe(true);
    expect(onlySupportedExtensions({ prf: {}, largeBlob: {} })).toBe(false);
    expect(onlySupportedExtensions('prf')).toBe(false);
  });
});

describe('b64u / buf', () => {
  it('round-trip bytes, views and padding', () => {
    expect(b64u(bytes(0xfb, 0xff))).toBe('-_8');
    expect(b64u(bytes(9, 1, 2, 3).subarray(1))).toBe('AQID');
    expect(b64u(bytes(1, 2, 3).buffer)).toBe('AQID');
    expect(new Uint8Array(buf('AQI='))).toEqual(bytes(1, 2));
    expect(new Uint8Array(buf('-_8'))).toEqual(bytes(0xfb, 0xff));
  });
});

describe('prfForCreate', () => {
  it('passes eval on and asks the browser for anything the spec refuses', () => {
    expect(prfForCreate(undefined)).toBeNull();
    expect(prfForCreate({ credProps: true })).toBeNull();
    expect(prfForCreate({ prf: {} })).toEqual({});
    expect(prfForCreate({ prf: { eval: { first: bytes(1, 2, 3), second: bytes(4, 5, 6).buffer } } }))
      .toEqual({ eval: { first: 'AQID', second: 'BAUG' } });
    expect(() => prfForCreate({ prf: { evalByCredential: {} } })).toThrow();
    expect(() => prfForCreate({ prf: { eval: { first: 'AQID' } } })).toThrow(TypeError);
    expect(() => prfForCreate({ prf: { eval: {} } })).toThrow(TypeError);
    expect(() => prfForCreate({ prf: null })).toThrow(TypeError);
  });
});

describe('prfForGet', () => {
  it('keys evalByCredential by the canonical id and checks it against the allow list', () => {
    expect(prfForGet({}, [])).toBeNull();
    expect(prfForGet({ prf: { eval: { first: bytes(1) } } }, [])).toEqual({ eval: { first: 'AQ' } });
    // Padded and unpadded spellings of the same id match.
    expect(prfForGet({ prf: { evalByCredential: { 'AAE=': { first: bytes(2) } } } }, ['AAE']))
      .toEqual({ evalByCredential: { AAE: { first: 'Ag' } } });
    expect(prfForGet({ prf: { evalByCredential: {} } }, [])).toEqual({});
  });

  it('leaves the spec errors to the browser', () => {
    expect(() => prfForGet({ prf: { evalByCredential: { AAE: { first: bytes(2) } } } }, [])).toThrow(TypeError);
    expect(() => prfForGet({ prf: { evalByCredential: { AAI: { first: bytes(2) } } } }, ['AAE'])).toThrow(SyntaxError);
    expect(() => prfForGet({ prf: { evalByCredential: { '+/': { first: bytes(2) } } } }, ['AAE'])).toThrow(SyntaxError);
    expect(() => prfForGet({ prf: { eval: { first: bytes(1), second: 'x' } } }, [])).toThrow(TypeError);
  });
});

describe('extensionResults', () => {
  it('builds prf results as buffers for the page and base64url for toJSON', () => {
    const app = { prf: { enabled: true, results: { first: 'AQID', second: 'BAUG' } } };
    const { results, json } = extensionResults(app, { credProps: true, prf: true, create: true });
    expect(json).toEqual({ credProps: { rk: true }, prf: { enabled: true, results: { first: 'AQID', second: 'BAUG' } } });
    const prf = results.prf as { enabled: boolean; results: { first: ArrayBuffer; second: ArrayBuffer } };
    expect(prf.enabled).toBe(true);
    expect(new Uint8Array(prf.results.first)).toEqual(bytes(1, 2, 3));
    expect(new Uint8Array(prf.results.second)).toEqual(bytes(4, 5, 6));
  });

  it('answers prf: {} when the passkey has none, and nothing when not asked', () => {
    expect(extensionResults({}, { prf: true })).toEqual({ results: { prf: {} }, json: { prf: {} } });
    expect(extensionResults({ prf: { enabled: true } }, {})).toEqual({ results: {}, json: {} });
  });

  it('says enabled on create only, false unless the app said true', () => {
    expect(extensionResults({}, { prf: true, create: true }).json).toEqual({ prf: { enabled: false } });
    expect(extensionResults({ prf: { enabled: true } }, { prf: true }).json).toEqual({ prf: {} });
  });

  it('drops results that do not decode', () => {
    expect(extensionResults({ prf: { results: { first: '!!*' } } }, { prf: true }).json).toEqual({ prf: {} });
  });

  it('hands out a fresh copy each time', () => {
    const { results } = extensionResults({ prf: { results: { first: 'AQID' } } }, { prf: true });
    const a = copyResults(results) as { prf: { results: { first: ArrayBuffer } } };
    new Uint8Array(a.prf.results.first)[0] = 99;
    const b = copyResults(results) as { prf: { results: { first: ArrayBuffer } } };
    expect(new Uint8Array(b.prf.results.first)).toEqual(bytes(1, 2, 3));
  });
});
