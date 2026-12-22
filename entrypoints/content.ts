// Runtime-registered (registered per-site from the popup grant, never a static
// content_scripts match). Orchestrates detect -> get_logins -> overlay ->
// get_secret -> fill. Runs only in a frame same-origin with the top page.

import { detectLoginForms, sameOriginAsTop, watch, watchLayout, watchSettle, perFrame, type LoginForm } from '../lib/detection';
import { createOverlay, type OverlayMatch, type OverlayController } from '../lib/overlay';
import { fillFromMatch, type FillOutcome } from '../lib/fill';
import type { NmhResponse, GetLoginsResult } from '../lib/nmh-client';
import { snapshotCredentials, isSubmitControl, type Captured } from '../lib/save-capture';
import { findOtpField, fillTotp, type TotpFillOutcome } from '../lib/totp';
import { detectPasswordFields, fillGenerated, type PasswordFields } from '../lib/generator';
import type { FillEntryMsg, FillEntryResult, TotpFillMsg, TotpFillResult } from '../lib/entry-picker';
import { t } from '../lib/strings';
import { PROBE_KEY, type FrameProbe } from '../lib/frame-target';
import { createFillMemory, type FillMemory } from '../lib/fill-memory';
import { loadIconPrefs, iconAllowed, isIconPrefsChange, type IconPrefs } from '../lib/icon-prefs';
import { PK_CONDITIONAL_KEY, type PkConditional, type PkListItem } from '../lib/passkey-wire';

export default defineContentScript({
  registration: 'runtime',
  matches: [],
  allFrames: true,
  runAt: 'document_idle',
  main() {
    if (!sameOriginAsTop(window)) return; // never operate a cross-origin subframe
    const filled = createFillMemory();
    runContentScript(filled);
    wireSaveCapture(document, (cred) => {
      try {
        chrome.runtime.sendMessage({ type: 'save-capture', username: cred.username, password: cred.password });
      } catch { /* SW asleep / no receiver: dropped; the user can resubmit */ }
    }, filled);
  },
});

function request(action: string, payload: object): Promise<NmhResponse> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'nmh-request', origin: location.origin, action, payload }, (resp: NmhResponse) => {
      if (chrome.runtime.lastError || !resp) {
        resolve({ id: 'x', ok: false, error: { code: 'app_not_running', message: 'background unavailable' } });
      } else {
        resolve(resp);
      }
    });
  });
}

// Asks the background to raise the app's unlock dialog for this frame's site
// (the background reads the site from the browser-set sender, not from here).
function requestUnlock(): Promise<NmhResponse> {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'request-unlock' }, (resp: NmhResponse) => {
        if (chrome.runtime.lastError || !resp) {
          resolve({ id: 'x', ok: false, error: { code: 'app_not_running', message: 'background unavailable' } });
        } else {
          resolve(resp);
        }
      });
    } catch {
      resolve({ id: 'x', ok: false, error: { code: 'app_not_running', message: 'background unavailable' } });
    }
  });
}

function runContentScript(filled: FillMemory) {
  const overlay = createOverlay(document);
  let gen = 0;
  // The generation whose sticky approval toast is up (0: none of a passkey
  // pick's), so a pick that ends late does not clear a newer fill's toast.
  let toastBy = 0;
  const url = () => location.href;

  // The page's conditional passkey request, when it has one (top frame,
  // passkeys turned on): its passkeys join the list.
  const conditional = (): PkConditional | null => {
    const api = (globalThis as Record<string, unknown>)[PK_CONDITIONAL_KEY] as PkConditional | undefined;
    return api && api.pending() ? api : null;
  };

  async function lookUp(): Promise<{ logins: NmhResponse; passkeys: PkListItem[] | 'locked'; request: string | null }> {
    const pk = conditional();
    const [logins, listed] = await Promise.all([
      request('get_logins', { url: url() }),
      pk ? pk.list() : Promise.resolve({ ok: true as const, items: [], request: null }),
    ]);
    const passkeys = listed.ok ? listed.items : listed.code === 'locked' ? 'locked' : [];
    return { logins, passkeys, request: listed.ok ? listed.request : null };
  }

  async function offer(field: HTMLInputElement, form: LoginForm) {
    gen += 1; // any fresh offer supersedes an in-flight fill
    const snapshot = gen;
    let found = await lookUp();
    // Locked: this click on the key icon is the user action that may raise the
    // app's unlock dialog. After an unlock, look up once more and show the list
    // unless a newer offer or fill took over meanwhile.
    if ((!found.logins.ok && found.logins.error?.code === 'locked') || found.passkeys === 'locked') {
      // A newer offer or fill, or a field gone, makes this click stale: do not
      // raise the app's dialog for it.
      if (snapshot !== gen || !field.isConnected) return;
      const unlocked = await requestUnlock();
      if (!unlocked.ok || snapshot !== gen || !field.isConnected) return;
      found = await lookUp();
      if (snapshot !== gen || !field.isConnected) return;
    }
    const { logins, passkeys, request: pkRequest } = found;
    // Fail closed on any lookup error (locked/app_not_running/etc.).
    const items = logins.ok && logins.payload ? (logins.payload as GetLoginsResult).items ?? [] : [];
    const matches: OverlayMatch[] = [
      ...(passkeys === 'locked' ? [] : passkeys.map(passkeyMatch)),
      ...items.map((i) => ({ id: i.id, title: i.title, username: i.username, hasTotp: i.hasTotp })),
    ];
    if (matches.length === 0) return; // no match: silent, no overlay
    overlay.showMatches(field, matches, (m) => (m.passkey ? void pickPasskey(m, pkRequest, field) : void onPick(m, form)));
  }

  async function pickPasskey(match: OverlayMatch, request: string | null, anchor: HTMLElement) {
    gen += 1;
    const snapshot = gen;
    overlay.hide();
    const pk = conditional();
    if (!pk) return;
    // The app may show its prompt (no grant for the site), which a full-screen
    // browser hides: the same sticky toast as a fill.
    overlay.showToast(anchor, t('awaitingApproval'), 0);
    toastBy = snapshot;
    const outcome = await pk.pick(match.id, request);
    // Settled by whoever showed the toast last: a newer fill keeps its own,
    // anything else (a newer offer included) still clears this one.
    if (toastBy !== snapshot) return;
    toastBy = 0;
    if (snapshot === gen && outcome === 'denied') overlay.showToast(anchor, t('requestDenied'));
    else if (snapshot === gen && outcome === 'error') overlay.showToast(anchor, t('pkSignInFailed'));
    else overlay.hideToast();
  }

  async function fillEntry(match: OverlayMatch, form: LoginForm): Promise<FillOutcome> {
    gen += 1;              // supersede any in-flight pick + any earlier offer
    const snapshot = gen;
    overlay.hide();        // close the list synchronously so a 2nd pick can't race
    // The toast anchors on whichever field survives; the password field is the
    // one the secret is headed for, so prefer it.
    const anchor = form.password ?? form.username;
    let awaited = false;
    // A throw counts as 'error' so the sticky toast is settled on every path.
    let outcome: FillOutcome = 'error';
    try {
      outcome = await fillFromMatch(
        {
          request,
          url: url(),
          usernameField: form.username,
          passwordField: form.password,
          gen: snapshot,
          currentGen: () => gen,
          isConnected: (el) => !!el && el.isConnected,
          // Sticky (ms = 0): the app's prompt parks for up to 60s, and a
          // full-screen browser hides the Kokos window entirely — without this
          // the user sees nothing at all while the modal waits.
          onAwaitingApproval: () => {
            awaited = true;
            toastBy = snapshot;
            if (anchor) overlay.showToast(anchor, t('awaitingApproval'), 0);
          },
          // Generator fills deliberately skip this: a generated password is new
          // and must still be offered for saving.
          onSecretFilled: (token) => filled.remember(token),
        },
        match,
      );
      return outcome;
    } finally {
      // Settled here, not in the overlay's onPick, so popup and shortcut fills
      // clear the sticky toast too.
      settleApprovalToast({ outcome, awaited, current: snapshot === gen, anchor, overlay });
    }
  }

  async function onPick(match: OverlayMatch, form: LoginForm) {
    await fillEntry(match, form);
  }

  // Icon preferences (global switch + per-site hide). Null until the first
  // read lands, so a page where the user hid the icon never flashes it.
  let prefs: IconPrefs | null = null;
  let prefsSeq = 0;
  const reloadPrefs = () => {
    const seq = ++prefsSeq;
    const apply = (p: IconPrefs) => { if (seq === prefsSeq) { prefs = p; scan(); } };
    loadIconPrefs().then(apply, () => apply({ showIcon: true, hiddenSites: [] }));
  };

  function scan() {
    scanFieldIcons({
      doc: document,
      overlay,
      iconsOn: prefs !== null && iconAllowed(prefs, url()),
      onOffer: (field, form) => void offer(field, form),
      onGenerate: (fields) => void onGenerate(fields),
    });
  }

  async function onGenerate(fields: PasswordFields) {
    gen += 1; // supersede any in-flight fill
    const snapshot = gen;
    const outcome = await fillGenerated({
      request,
      fields,
      gen: snapshot,
      currentGen: () => gen,
      isConnected: (el) => !!el && el.isConnected,
    });
    if (outcome.status === 'filled') overlay.showToast(fields.primary, t('genFilled', outcome.value));
  }

  reloadPrefs(); // first scan runs once the preferences are read
  // A conditional passkey request that starts changes nothing in the DOM: a
  // username-only field may only now be worth an icon. A row picked from a
  // list drawn for an older request answers 'gone' and is dropped.
  const pkApi = (globalThis as Record<string, unknown>)[PK_CONDITIONAL_KEY] as PkConditional | undefined;
  pkApi?.onChange(() => scan());
  // Applied without a reload: the options page or the popup changed a setting.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (isIconPrefsChange(changes, area)) reloadPrefs();
  });
  // A DOM mutation re-scans (reposition icon / detect new forms) but must NOT
  // invalidate an in-flight, user-confirmed fill — supersession is tracked by
  // offer/onPick bumping `gen`, and a replaced field is caught by isConnected
  // (target-field identity + a counter, not a raw mutation counter).
  // Observes the Document, not <html>: a page that swaps out its root element
  // (seen on a React SPA that recovers from a hydration error) would leave an
  // observer on the old <html> silent, and the icon would never come back.
  // A busy SPA mutates many times per frame; one scan per frame is enough and
  // spares the layout reads each scan makes.
  const scanSoon = perFrame(window, scan);
  const settle = watchSettle(document, window, scanSoon.run);
  watch(document, () => { scanSoon.run(); settle.onMutation(); });
  watchLayout(window, () => { scan(); });

  // Lets the popup and the shortcut find the frame that holds the form. Lives in
  // the extension's isolated world, invisible to the page.
  const probe = (): FrameProbe => ({
    login: detectLoginForms(document).length > 0,
    otp: findOtpField(document) !== null,
  });
  (globalThis as Record<string, unknown>)[PROBE_KEY] = probe;

  // Save hint: the background asks the top frame to point at the toolbar icon
  // when the browser would not open the save popup by itself.
  wireSaveHintReceiver({
    ownId: chrome.runtime.id,
    show: () => overlay.showNotice(t('saveHint')),
    addListener: (cb) => chrome.runtime.onMessage.addListener(cb as any),
  });

  // Popup-driven manual fill: the popup asks THIS frame to fill a chosen
  // entry. The secret is fetched + used here (never in the popup). The popup
  // targets the frame resolveFillFrame picked: the top frame, or a same-origin
  // subframe when the form lives there.
  wireFillReceiver({
    ownId: chrome.runtime.id,
    detect: detectLoginForms,
    fill: fillEntry,
    doc: document,
    addListener: (cb) => chrome.runtime.onMessage.addListener(cb as any),
  });

  // Popup-driven TOTP fill: the popup asks THIS frame to fill a chosen entry's
  // live 2FA code. The code is fetched + used here (never in the popup); only
  // { ok, remaining } surfaces back.
  wireTotpReceiver({
    ownId: chrome.runtime.id,
    findOtp: findOtpField,
    fill: (otpField, entryId) => {
      gen += 1;                 // a fresh TOTP fill supersedes any in-flight login fill
      const snapshot = gen;
      return fillTotp({
        request,
        url: url(),
        entryId,
        otpField,
        gen: snapshot,
        currentGen: () => gen,
        isConnected: (el) => !!el && el.isConnected,
      });
    },
    doc: document,
    addListener: (cb) => chrome.runtime.onMessage.addListener(cb as any),
  });
}

/** A passkey as a row of the field's list: the account first, then the login
 * it is saved with. */
export function passkeyMatch(p: PkListItem): OverlayMatch {
  const account = p.userDisplayName || p.userName || p.title;
  const detail = p.userDisplayName && p.userName ? `${p.userName} · ${p.title}` : p.title;
  return { id: p.id, title: account, username: detail === account ? null : detail, passkey: true };
}

// One pass over the page for the in-field icons. With the icons turned off
// (globally or for this site) nothing is drawn, and popup Fill and the shortcut
// still work: they detect the form themselves.
export interface FieldIconScan {
  doc: Document;
  overlay: Pick<OverlayController, 'showIcon' | 'hide' | 'showGeneratorIcon' | 'hideGenerator'>;
  iconsOn: boolean;
  onOffer: (field: HTMLInputElement, form: LoginForm) => void;
  onGenerate: (fields: PasswordFields) => void;
}

export function scanFieldIcons(s: FieldIconScan): void {
  if (!s.iconsOn) {
    s.overlay.hide();
    s.overlay.hideGenerator();
    return;
  }
  // Login offer (no early return so the generator scan runs too).
  const forms = detectLoginForms(s.doc);
  if (forms.length === 0) {
    s.overlay.hide();
  } else {
    const form = forms[0]!;
    const field = form.password ?? form.username;
    if (field) s.overlay.showIcon(field, () => s.onOffer(field, form));
  }
  // Generator affordance (independent — both icons may show on a change-password page).
  const pwFields = detectPasswordFields(s.doc);
  if (pwFields.length === 0) s.overlay.hideGenerator();
  else s.overlay.showGeneratorIcon(pwFields[0]!.primary, () => s.onGenerate(pwFields[0]!));
}

// Save capture: read credential values ONCE at the submit gesture and hand
// them to the background (fire-and-forget, so the message survives a classic
// form submit's navigation). No keystroke observation; the content script
// retains no submitted value. A password still equal to what Kokos filled from
// the vault is not sent: offering to save or update it would be noise. An edited
// password differs from the remembered token and goes through as usual.
// `send` is injected so this is unit-testable without chrome.
export function wireSaveCapture(
  doc: Document,
  send: (cred: Captured) => void,
  filled?: Pick<FillMemory, 'isFromVault'>,
): void {
  const captureFrom = (form: LoginForm | null | undefined) => {
    if (!form) return;
    const cred = snapshotCredentials(form);
    if (!cred || filled?.isFromVault(cred.password)) return;
    send(cred);
  };
  doc.addEventListener('submit', (e) => {
    const t = e.target;
    // Unfiltered: the page may already have disabled or hidden the form.
    const forms = detectLoginForms(t instanceof HTMLFormElement ? t : doc, { usableOnly: false });
    captureFrom(forms[0]);
  }, true);
  doc.addEventListener('click', (e) => {
    const el = e.target;
    if (!(el instanceof Element) || !isSubmitControl(el)) return;
    // Formless SPA path: the `submit` event never fires, so a login-button click
    // is the gesture. Only a formless detected login form (no <form> ancestor)
    // is eligible — form-based logins are already covered by the submit listener.
    const forms = detectLoginForms(doc, { usableOnly: false });
    captureFrom(forms.find((f) => f.password !== null && f.password.form === null));
  }, true);
}

// Save-hint receiver. Text only: nothing the page sees or clicks can commit a save.
export interface SaveHintReceiverDeps {
  ownId: string;
  show: () => void;
  addListener: (
    cb: (msg: unknown, sender: { id?: string; tab?: unknown }, sendResponse: (r: { ok: boolean }) => void) => boolean | void,
  ) => void;
}

export function wireSaveHintReceiver(deps: SaveHintReceiverDeps): void {
  deps.addListener((msg, sender, sendResponse) => {
    if (!sender || sender.id !== deps.ownId || sender.tab) return; // background only, never another frame
    if ((msg as { type?: string } | null)?.type !== 'save-hint') return;
    deps.show();
    sendResponse({ ok: true });
  });
}

// Popup-driven fill. Factored (deps injected) so the sender.id trust guard and
// the detect->fill routing are unit-testable without chrome. The
// secret is fetched and cleared entirely inside `fill` (fillFromMatch); the popup
// only learns ok / no-form / error.
export interface FillReceiverDeps {
  ownId: string;
  detect: (doc: Document) => LoginForm[];
  fill: (match: OverlayMatch, form: LoginForm) => Promise<FillOutcome>;
  doc: Document;
  addListener: (
    cb: (msg: unknown, sender: { id?: string }, sendResponse: (r: FillEntryResult) => void) => boolean | void,
  ) => void;
}

export function isFillEntryMsg(msg: unknown): msg is FillEntryMsg {
  return typeof msg === 'object' && msg !== null
    && (msg as { type?: string }).type === 'fill-entry'
    && typeof (msg as { entryId?: unknown }).entryId === 'string';
}

export async function handleFillEntry(
  msg: FillEntryMsg,
  detect: (doc: Document) => LoginForm[],
  fill: (match: OverlayMatch, form: LoginForm) => Promise<FillOutcome>,
  doc: Document,
): Promise<FillEntryResult> {
  const forms = detect(doc);
  if (forms.length === 0) return { ok: false, reason: 'no-form' };
  // The sender looked the entry up for this origin. The tab may have moved on
  // since (the shortcut waits for an unlock): never fill another site.
  if (msg.origin !== undefined && msg.origin !== doc.location.origin) return { ok: false, reason: 'error' };
  const result = await fill({ id: msg.entryId, username: msg.username ?? undefined }, forms[0]!);
  return result === 'filled' ? { ok: true } : { ok: false, reason: 'error' };
}

export function wireFillReceiver(deps: FillReceiverDeps): void {
  deps.addListener((msg, sender, sendResponse) => {
    if (!sender || sender.id !== deps.ownId) return;   // own extension id only: ignore untrusted senders
    if (!isFillEntryMsg(msg)) return;                  // not ours: let other listeners handle it
    handleFillEntry(msg, deps.detect, deps.fill, deps.doc).then(
      sendResponse,
      () => sendResponse({ ok: false, reason: 'error' }),
    );
    return true; // async sendResponse
  });
}

// Popup-driven TOTP fill. Factored (deps injected) so the sender.id trust guard
// and the find->fill routing are unit-testable without chrome. The
// code is fetched + cleared entirely inside `fill` (fillTotp); the popup only learns
// ok / no-field / error + the metadata `remaining`, never the code.
export interface TotpReceiverDeps {
  ownId: string;
  findOtp: (doc: Document) => HTMLInputElement | null;
  fill: (otpField: HTMLInputElement | null, entryId: string) => Promise<TotpFillOutcome>;
  doc: Document;
  addListener: (
    cb: (msg: unknown, sender: { id?: string }, sendResponse: (r: TotpFillResult) => void) => boolean | void,
  ) => void;
}

export function isTotpFillMsg(msg: unknown): msg is TotpFillMsg {
  return typeof msg === 'object' && msg !== null
    && (msg as { type?: string }).type === 'totp-fill'
    && typeof (msg as { entryId?: unknown }).entryId === 'string';
}

export async function handleTotpFill(
  msg: TotpFillMsg,
  findOtp: (doc: Document) => HTMLInputElement | null,
  fill: (otpField: HTMLInputElement | null, entryId: string) => Promise<TotpFillOutcome>,
  doc: Document,
): Promise<TotpFillResult> {
  const otpField = findOtp(doc);
  const outcome = await fill(otpField, msg.entryId);
  if (outcome.status === 'filled') return { ok: true, remaining: outcome.remaining };
  if (outcome.status === 'no-field') return { ok: false, reason: 'no-field' };
  return { ok: false, reason: 'error' };
}

export function wireTotpReceiver(deps: TotpReceiverDeps): void {
  deps.addListener((msg, sender, sendResponse) => {
    if (!sender || sender.id !== deps.ownId) return;   // own extension id only: ignore untrusted senders
    if (!isTotpFillMsg(msg)) return;                   // not ours: let other listeners handle it
    handleTotpFill(msg, deps.findOtp, deps.fill, deps.doc).then(
      sendResponse,
      () => sendResponse({ ok: false, reason: 'error' }),
    );
    return true; // async sendResponse
  });
}

// Ends the sticky "waiting for approval" toast once the app has answered.
// Only the fill that showed the toast and still owns the current generation
// may touch it: a superseded fill leaves the newer request's toast alone.
export interface ApprovalToastSettle {
  outcome: FillOutcome;
  awaited: boolean;   // the approval toast was shown for this fill
  current: boolean;   // no newer fill or offer has started since
  anchor: HTMLElement | null;
  overlay: Pick<OverlayController, 'showToast' | 'hideToast'>;
}

export function settleApprovalToast(s: ApprovalToastSettle): void {
  if (!s.awaited || !s.current) return;
  if (s.outcome === 'denied' && s.anchor) s.overlay.showToast(s.anchor, t('requestDenied'));
  else s.overlay.hideToast();
}
