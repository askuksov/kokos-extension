// ISOLATED-world relay for passkeys, top frame only, registered next to
// passkey-main on enabled sites while passkeys are turned on (site-access.ts).
// For each request from the page it:
//   1. asks the app, without any prompt, whether Kokos can answer (probe);
//   2. if so, asks the user in the page: Kokos or another device;
//   3. on "Kokos", sends the request on; the app shows its own prompt.
// Anything else hands the request back to the browser's own WebAuthn. The
// background sets the page origin from the browser and runs every check
// (passkey-bridge.ts); nothing the page sends is trusted here either.
//
// A conditional request (passkeys in the username field's list) waits here
// for the user to pick a passkey in that list, which content.ts draws (see
// PK_CONDITIONAL_KEY); the browser's own list keeps running next to it.
// Signal API calls go to the app with no answer.

import type { NmhResponse } from '../lib/nmh-client';
import {
  PK_CANCEL_EVENT, PK_CONDITIONAL_KEY, PK_REQ_EVENT, PK_RES_EVENT, PK_STAGE_EVENT, listItems, listPayload, parseAsk,
  probePayload, replyFor, type PkAsk, type PkConditional, type PkPickOutcome, type PkReply,
} from '../lib/passkey-wire';

// After the user closes the card, or Kokos turns a request down, further
// requests from this page are answered NotAllowedError without showing the
// card for this long, so a page cannot pop it in a loop.
const QUIET_MS = 10_000;
import { showChooser, type Chooser } from '../lib/passkey-chooser';

export default defineContentScript({
  registration: 'runtime',
  matches: [],
  runAt: 'document_start',
  main() {
    if (window.top !== window || !window.isSecureContext) return;

    // One request at a time per page; a second one while the first is open
    // is turned down, as a browser does.
    let active: Request | null = null;
    // The conditional request, apart from `active`: a page keeps it open
    // while it may also start a modal one.
    let conditional: Conditional | null = null;
    const watchers: Array<() => void> = [];
    const changed = () => { for (const cb of watchers) { try { cb(); } catch { /* a watcher's own problem */ } } };
    let quietUntil = 0;
    const quiet = () => { quietUntil = Date.now() + QUIET_MS; };

    const reply = (r: PkReply) => {
      document.dispatchEvent(new CustomEvent(PK_RES_EVENT, { detail: JSON.stringify(r) }));
    };

    document.addEventListener(PK_CANCEL_EVENT, (e) => {
      const raw = (e as CustomEvent).detail;
      let id: unknown;
      try { id = typeof raw === 'string' ? JSON.parse(raw)?.id : undefined; } catch { return; }
      if (active && active.id === id) abandon(active);
      if (conditional && conditional.id === id) {
        endConditional();
        // Settles the page-side wait (the browser's own list may have won).
        reply({ id: id as string, outcome: 'fallback' });
      }
    });

    function endConditional(): void {
      const c = conditional;
      if (!c) return;
      conditional = null;
      c.cancelled = true;
      if (c.sent) sendCancel(c.id);
      changed();
    }

    // The page is going away: nobody is left to take the answer. A page that
    // comes back from the back/forward cache finds its request ended.
    window.addEventListener('pagehide', () => {
      if (conditional) {
        const { id } = conditional;
        endConditional();
        reply({ id, outcome: 'error', error: 'NotAllowedError' });
      }
      if (!active) return;
      const { id } = active;
      abandon(active);
      reply({ id, outcome: 'error', error: 'NotAllowedError' });
    });

    function abandon(state: Request): void {
      state.cancelled = true;
      // The page may start a new request right away (abort, then get).
      active = null;
      state.chooser?.close();
      if (state.sent) sendCancel(state.id);
    }

    document.addEventListener(PK_REQ_EVENT, (e) => {
      const ask = parseAsk((e as CustomEvent).detail);
      if (!ask) return;
      stage(ask.id, 'ack');
      if (ask.kind === 'signal') {
        // Nothing comes back to the page: the browser's own answer is what it gets.
        void send(ask.id, 'passkey_signal', ask.payload);
        return;
      }
      if (ask.kind === 'conditional') {
        // A newer conditional request replaces the old one, as in a browser.
        if (conditional) {
          const old = conditional.id;
          endConditional();
          reply({ id: old, outcome: 'fallback' });
        }
        conditional = { id: ask.id, ask, sent: false, cancelled: false, picking: false };
        changed();
        return;
      }
      if (active || Date.now() < quietUntil) {
        reply({ id: ask.id, outcome: 'error', error: 'NotAllowedError' });
        return;
      }
      const state: Request = { id: ask.id, chooser: null, sent: false, cancelled: false };
      active = state;
      void handle(ask, state, quiet).then(
        (r) => { if (!state.cancelled) reply(r); },
        () => { if (!state.cancelled) reply({ id: ask.id, outcome: 'fallback' }); },
      ).finally(() => {
        state.chooser?.close();
        if (active === state) active = null;
      });
    });

    const api: PkConditional = {
      pending: () => conditional !== null,
      async list() {
        const c = conditional;
        if (!c) return { ok: true, items: [], request: null };
        const resp = await send(c.id, 'passkey_list', listPayload(c.ask));
        if (!resp.ok) return { ok: false, code: resp.error?.code ?? 'internal' };
        return { ok: true, items: listItems(resp.payload), request: c.id };
      },
      async pick(passkeyId: string, request: string | null): Promise<PkPickOutcome> {
        const c = conditional;
        // A modal request holds the tab's one slot in the background; a list
        // drawn for an older request does not answer this one.
        if (!c || c.id !== request || c.picking || active) return 'gone';
        c.picking = true;
        stage(c.id, 'app');
        c.sent = true;
        const resp = await send(c.id, 'passkey_get', { ...c.ask.payload, passkeyId });
        c.picking = false;
        if (c.cancelled || conditional !== c) return 'gone';
        if (resp.ok && resp.payload) {
          conditional = null;
          reply({ id: c.id, outcome: 'ok', result: resp.payload as Record<string, unknown> });
          changed();
          return 'ok';
        }
        // The request stays open: the user may pick again, or use the
        // browser's own list.
        c.sent = false;
        const code = resp.error?.code;
        if (code === 'denied') return 'denied';
        if (code === 'cancelled') return 'gone';
        return 'error';
      },
      onChange(cb) { watchers.push(cb); },
    };
    (globalThis as Record<string, unknown>)[PK_CONDITIONAL_KEY] = api;
  },
});

interface Conditional {
  id: string;
  ask: PkAsk;
  /** A passkey_get for it went to the background. */
  sent: boolean;
  cancelled: boolean;
  /** A pick is in flight. */
  picking: boolean;
}

interface Request {
  id: string;
  chooser: Chooser | null;
  /** The create/get went to the background. */
  sent: boolean;
  /** The page no longer waits for it. */
  cancelled: boolean;
}

function stage(id: string, name: 'ack' | 'app'): void {
  document.dispatchEvent(new CustomEvent(PK_STAGE_EVENT, { detail: JSON.stringify({ id, stage: name }) }));
}

function sendCancel(reqId: string): void {
  try {
    chrome.runtime.sendMessage({ type: 'passkey-cancel', reqId }, () => void chrome.runtime.lastError);
  } catch { /* extension reloaded: its connections closed with it */ }
}

function send(reqId: string, action: string, payload: Record<string, unknown>, unlock = false): Promise<NmhResponse> {
  return new Promise((resolve) => {
    const fail = (): void => resolve({ id: 'passkey', ok: false, error: { code: 'app_not_running', message: 'background unavailable' } });
    try {
      chrome.runtime.sendMessage({ type: 'passkey-request', reqId, action, payload, unlock }, (resp?: NmhResponse) => {
        if (chrome.runtime.lastError || !resp) fail();
        else resolve(resp);
      });
    } catch {
      fail();
    }
  });
}

async function handle(ask: PkAsk, state: Request, quiet: () => void): Promise<PkReply> {
  const probe = await send(ask.id, 'passkey_probe', probePayload(ask));
  if (state.cancelled) return { id: ask.id, outcome: 'fallback' };
  const locked = !probe.ok && probe.error?.code === 'locked';
  // Before anything was shown, every other probe failure falls back: the user
  // has not been asked, so the browser's WebAuthn runs as if Kokos were absent.
  if (!probe.ok && !locked) return { id: ask.id, outcome: 'fallback' };

  const rpId = rpIdOf(probe);
  state.chooser = showChooser(document, { kind: ask.kind === 'create' ? 'create' : 'get', rpId, locked });
  const choice = await state.chooser.answer;
  // Closing the card with the request is not the user turning it down.
  if (state.cancelled) return { id: ask.id, outcome: 'fallback' };
  if (choice === 'other') return { id: ask.id, outcome: 'fallback' };
  if (choice === 'dismissed') {
    quiet();
    return { id: ask.id, outcome: 'error', error: 'NotAllowedError' };
  }

  state.chooser.waiting();
  // From here the app's own prompt bounds the wait (60 s, then the relay's
  // 90 s): the page's timer stops, so an approval that comes in time is not
  // thrown away after a passkey was already stored.
  stage(ask.id, 'app');
  const action = ask.kind === 'create' ? 'passkey_create' : 'passkey_get';
  state.sent = true;
  // A picked passkey comes only from the field's list, never from the page.
  const { passkeyId: _picked, ...payload } = ask.payload;
  const resp = await send(ask.id, action, payload, locked);
  if (state.cancelled) return { id: ask.id, outcome: 'fallback' };
  if (resp.ok && resp.payload) return { id: ask.id, outcome: 'ok', result: resp.payload as Record<string, unknown> };
  if (resp.error?.code === 'denied') quiet();
  return { id: ask.id, ...replyFor(resp.error?.code) };
}

// The rpId the app checked; while Kokos is locked nothing was checked yet, so
// the card names the page's own host rather than what the page claims.
function rpIdOf(probe: NmhResponse): string {
  const fromApp = (probe.payload as { rpId?: unknown } | undefined)?.rpId;
  return typeof fromApp === 'string' && fromApp ? fromApp : location.hostname;
}
