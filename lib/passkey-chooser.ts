// The in-page question before a passkey request goes to the app: "Kokos or
// another device?". It is shown in the page (top-right card, CLOSED shadow
// DOM, top z-index), so the tab keeps its focus and "another device" can still
// start the browser's own WebAuthn: Firefox refuses that once another window
// took focus. Only trusted clicks and keys count. No secret is shown here.

import { t } from './strings';

export type ChooserKind = 'create' | 'get';
export type ChooserAnswer = 'kokos' | 'other' | 'dismissed';

export interface ChooserOptions {
  kind: ChooserKind;
  rpId: string;
  locked: boolean;
}

export interface Chooser {
  /** Resolves once, with the user's pick. */
  answer: Promise<ChooserAnswer>;
  /** After "Kokos": keep the card as a "confirm in the Kokos app" note. */
  waiting(): void;
  close(): void;
}

const CSS = `
.card {
  --bg: oklch(0.205 0.014 60); --text-1: oklch(0.93 0.006 65); --text-2: oklch(0.68 0.016 65);
  --line: oklch(1 0 0 / 0.1); --accent: oklch(0.68 0.09 62); --accent-deep: oklch(0.58 0.095 55);
  --on-accent: oklch(0.98 0.012 78); --ghost: oklch(1 0 0 / 0.06);
  --shadow: 0 12px 32px oklch(0 0 0 / 0.45), 0 2px 8px oklch(0 0 0 / 0.3);
  position: fixed; top: 16px; right: 16px; width: 320px; max-width: calc(100vw - 32px); box-sizing: border-box;
  padding: 14px 14px 12px; border-radius: 12px; background: var(--bg); color: var(--text-1);
  box-shadow: inset 0 0 0 1px var(--line), var(--shadow);
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased;
  text-align: left; letter-spacing: normal; text-transform: none;
}
@media (prefers-color-scheme: light) {
  .card {
    --bg: oklch(1 0 0); --text-1: oklch(0.26 0.02 60); --text-2: oklch(0.5 0.018 62);
    --line: oklch(0.3 0.03 60 / 0.12); --accent: oklch(0.6 0.095 60); --accent-deep: oklch(0.52 0.095 54);
    --ghost: oklch(0.3 0.03 60 / 0.06);
    --shadow: 0 12px 32px oklch(0.28 0.03 60 / 0.2), 0 2px 8px oklch(0.28 0.03 60 / 0.12);
  }
}
.head { display: flex; align-items: flex-start; gap: 8px; }
.title { flex: 1; margin: 0; font-size: 13.5px; font-weight: 600; overflow-wrap: anywhere; }
.close { all: unset; cursor: pointer; width: 20px; height: 20px; display: grid; place-items: center;
  border-radius: 6px; color: var(--text-2); font-size: 16px; line-height: 1; }
.close:hover, .close:focus-visible { background: var(--ghost); }
.note { margin: 6px 0 0; color: var(--text-2); font-size: 12px; }
.row { display: flex; gap: 8px; margin-top: 12px; }
.btn { all: unset; box-sizing: border-box; cursor: pointer; flex: 1; text-align: center; padding: 7px 10px;
  border-radius: 8px; font-size: 12.5px; font-weight: 500; }
.btn.primary { color: var(--on-accent); background: linear-gradient(180deg, var(--accent), var(--accent-deep)); }
.btn.ghost { background: var(--ghost); box-shadow: inset 0 0 0 1px var(--line); }
.btn:focus-visible, .close:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
`;

/** The modal dialog the user is in, or null. Everything outside the topmost
 * modal dialog is inert, so the card has to go inside it. Focus is always in
 * that dialog (or a shadow tree in it, at any depth); failing that, the last
 * one open. */
function openModal(doc: Document): HTMLElement | null {
  try {
    let el = doc.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    // closest() stops at a shadow root: go on from its host.
    while (el) {
      const modal = el.closest<HTMLElement>('dialog:modal');
      if (modal) return modal;
      const root = el.getRootNode();
      el = root instanceof ShadowRoot ? root.host : null;
    }
    return [...doc.querySelectorAll<HTMLElement>('dialog:modal')].pop() ?? null;
  } catch {
    return null; // :modal not supported
  }
}

/** Shows the card in `doc` and returns its handle. `isTrusted` is injectable
 * for tests; in the page only real user input counts. */
export function showChooser(doc: Document, opts: ChooserOptions, isTrusted: (e: Event) => boolean = (e) => e.isTrusted): Chooser {
  const host = doc.createElement('kokos-passkey');
  host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  const style = doc.createElement('style');
  style.textContent = CSS;
  const card = doc.createElement('div');
  card.className = 'card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Kokos');

  const head = doc.createElement('div'); head.className = 'head';
  const title = doc.createElement('p'); title.className = 'title';
  title.textContent = opts.kind === 'create' ? t('pkCreateTitle', opts.rpId) : t('pkGetTitle', opts.rpId);
  const close = doc.createElement('button'); close.className = 'close'; close.type = 'button';
  close.textContent = '×'; close.setAttribute('aria-label', t('pkClose'));
  head.append(title, close);

  const note = doc.createElement('p'); note.className = 'note';
  note.textContent = opts.locked ? t('pkLocked') : t('pkBeta');

  const row = doc.createElement('div'); row.className = 'row';
  const kokos = doc.createElement('button'); kokos.className = 'btn primary'; kokos.type = 'button';
  kokos.textContent = opts.locked ? t('pkUnlockKokos') : opts.kind === 'create' ? t('pkSaveInKokos') : t('pkUseKokos');
  const other = doc.createElement('button'); other.className = 'btn ghost'; other.type = 'button';
  other.textContent = t('pkOtherDevice');
  row.append(kokos, other);

  card.append(head, note, row);
  root.append(style, card);
  const modal = openModal(doc);
  (modal ?? doc.documentElement ?? doc.body)?.appendChild(host);
  if (modal && typeof host.showPopover === 'function') {
    // In the top layer the dialog's overflow and transforms do not move or clip
    // the card.
    host.popover = 'manual';
    try { host.showPopover(); } catch { /* shown in place */ }
  }

  let settle: (a: ChooserAnswer) => void = () => {};
  const answer = new Promise<ChooserAnswer>((resolve) => { settle = resolve; });
  let answered = false;
  const pick = (a: ChooserAnswer) => {
    if (answered) return;
    answered = true;
    settle(a);
  };
  const onClick = (a: ChooserAnswer) => (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isTrusted(e)) return;
    pick(a);
    if (a !== 'kokos') remove();
  };
  kokos.addEventListener('click', onClick('kokos'));
  other.addEventListener('click', onClick('other'));
  close.addEventListener('click', onClick('dismissed'));
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !isTrusted(e) || answered) return;
    e.stopPropagation();
    pick('dismissed');
    remove();
  };
  doc.addEventListener('keydown', onKey, true);

  function remove() {
    doc.removeEventListener('keydown', onKey, true);
    host.remove();
  }

  return {
    answer,
    waiting() {
      note.textContent = t('awaitingApproval');
      row.remove();
    },
    close() {
      pick('dismissed');
      remove();
    },
  };
}
