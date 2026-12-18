import { enableSite, disableSite, isEnabled, syncPasskeyScripts } from '../../lib/site-access';
import type { NmhResponse, GetStatusResult, LoginItem } from '../../lib/nmh-client';
import type { PendingView } from '../../lib/save-bridge';
import { filterEntries, isNearExpiry, type PickerListResult, type PickerSecretResult, type FillEntryResult, type TotpFillResult, type CopyTotpResult } from '../../lib/entry-picker';
import { t } from '../../lib/strings';
import { resolveFillFrame } from '../../lib/frame-target';
import { monogram } from '../../lib/monogram';
import type { ConsentState } from '../../lib/data-consent';
import { loadIconPrefs, hideIconOn, showIconOn } from '../../lib/icon-prefs';
import { loadPasskeysEnabled, setPasskeysEnabled } from '../../lib/passkey-prefs';
import { isPendingChange } from '../../lib/save-prompt';

const PRIVACY_URL = 'https://kokos.kuksov.dev/en/privacy';

async function activeTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function send<T>(message: object): Promise<T | undefined> {
  return new Promise((resolve) => chrome.runtime.sendMessage(message, (r: T) => resolve(chrome.runtime.lastError ? undefined : r)));
}

function statusVia(origin: string): Promise<NmhResponse> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'nmh-request', origin, action: 'get_status', payload: {} }, (r: NmhResponse) =>
      resolve(chrome.runtime.lastError || !r ? { id: 'x', ok: false, error: { code: 'app_not_running', message: 'no app' } } : r),
    );
  });
}

function pendingVia(tabId: number): Promise<PendingView> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'get-pending-save', tabId }, (r: PendingView) =>
      resolve(chrome.runtime.lastError || !r ? { present: false } : r));
  });
}
function saveMsg<T>(message: object): Promise<T> {
  return new Promise((resolve) => chrome.runtime.sendMessage(message, (r: T) => resolve(r)));
}

async function writeClipboard(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
  const ta = document.createElement('textarea');
  ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; } finally { ta.remove(); }
  return ok;
}

// The tab whose save card is shown, a counter that lets only the newest
// render draw, and whether a Save / Unlock and save is waiting on Kokos (its
// result handler redraws, so a change notice must not wipe it meanwhile).
let saveTab: chrome.tabs.Tab | undefined;
let saveRender = 0;
let saveInFlight = false;

async function renderSave(tab: chrome.tabs.Tab): Promise<void> {
  const box = document.getElementById('save')!;
  saveTab = tab;
  const gen = ++saveRender;
  if (tab.id == null) { box.textContent = ''; return; }
  const view = await pendingVia(tab.id);
  if (gen !== saveRender) return; // a newer render owns the card
  box.textContent = '';
  if (!view.present) return;

  if (view.locked) {
    const p = document.createElement('div'); p.className = 'hint';
    if (view.offline) {
      p.textContent = t('unlockThenReopenSave');
      box.appendChild(p);
      return;
    }
    // The popup closes as soon as the Kokos window takes focus; the background
    // finishes the save after the unlock (Kokos then asks to confirm it).
    p.textContent = t('lockedSavePrompt');
    const who = document.createElement('div'); who.className = 'user';
    who.textContent = view.username ? `${view.username} · ${view.site ?? ''}` : (view.site ?? '');
    const status = document.createElement('div'); status.className = 'status hint';
    const unlock = document.createElement('button'); unlock.className = 'primary'; unlock.textContent = t('unlockAndSave');
    const dismiss = document.createElement('button'); dismiss.className = 'ghost'; dismiss.textContent = t('notNow');
    dismiss.onclick = async () => { await saveMsg({ type: 'dismiss-pending-save', tabId: tab.id, token: view.token }); await renderSave(tab); };
    unlock.onclick = async () => {
      unlock.disabled = dismiss.disabled = true; status.textContent = t('unlockInKokos');
      saveInFlight = true;
      const res = await saveMsg<{ ok: boolean; error?: { code: string } }>({ type: 'unlock-and-save', tabId: tab.id, token: view.token })
        .finally(() => { saveInFlight = false; });
      if (res?.ok) { status.textContent = t('saved'); return; }
      // Replaced or gone meanwhile: show what is held now instead.
      if (res?.error?.code === 'bad_request') { await renderSave(tab); return; }
      status.textContent = res?.error?.code === 'denied' ? t('cancelledInKokos') : t('couldNotSave');
      unlock.disabled = dismiss.disabled = false;
    };
    const buttons = document.createElement('div'); buttons.className = 'save-actions';
    buttons.append(unlock, dismiss);
    box.append(p, who, buttons, status);
    return;
  }

  const isUpdate = view.mode === 'update';
  const head = document.createElement('div'); head.className = 'row';
  head.textContent = isUpdate ? t('updatePrompt') : t('savePrompt');
  const who = document.createElement('div'); who.className = 'user';
  who.textContent = view.username ? `${view.username} · ${view.site ?? ''}` : (view.site ?? '');
  box.append(head, who);

  const status = document.createElement('div'); status.className = 'status hint';

  const primary = document.createElement('button'); primary.className = 'primary';
  primary.textContent = isUpdate ? t('update') : t('save');

  const dismiss = document.createElement('button'); dismiss.className = 'ghost'; dismiss.textContent = t('notNow');
  dismiss.onclick = async () => { await saveMsg({ type: 'dismiss-pending-save', tabId: tab.id, token: view.token }); await renderSave(tab); };

  const never = document.createElement('button'); never.className = 'ghost'; never.textContent = t('neverHere');
  never.onclick = async () => { await saveMsg({ type: 'never-save-here', tabId: tab.id }); box.textContent = ''; };

  const finish = (text: string) => { status.textContent = text; primary.disabled = dismiss.disabled = never.disabled = true; };

  primary.onclick = async () => {
    primary.disabled = true; status.textContent = t('confirmInKokos');
    saveInFlight = true;
    const res = await saveMsg<{ ok: boolean; error?: { code: string } }>({ type: 'commit-pending-save', tabId: tab.id, token: view.token })
      .finally(() => { saveInFlight = false; });
    if (res?.ok) finish(isUpdate ? t('updated') : t('saved'));
    else if (res?.error?.code === 'denied') finish(t('cancelledInKokos'));
    else if (res?.error?.code === 'locked') finish(t('unlockThenReopen'));
    // Replaced or gone meanwhile: show what is held now instead.
    else if (res?.error?.code === 'bad_request') await renderSave(tab);
    else { primary.disabled = false; status.textContent = t('couldNotSave'); }
  };

  const buttons = document.createElement('div'); buttons.className = 'save-actions';
  buttons.append(primary, dismiss, never);
  box.append(buttons, status);
}

// A newer capture replaced the shown one, or it expired: redraw the card.
chrome.runtime.onMessage.addListener((msg, sender) => {
  const tab = saveTab;
  if (tab?.id == null || saveInFlight) return;
  if (isPendingChange(msg, sender, chrome.runtime.id, tab.id)) void renderSave(tab);
});

// Per-site login picker. Only rendered when Kokos is running + unlocked.
async function renderList(tab: chrome.tabs.Tab): Promise<void> {
  const box = document.getElementById('list')!;
  box.textContent = '';
  if (tab.id == null) return;
  const res = await send<PickerListResult>({ type: 'list-site-logins', tabId: tab.id });
  if (!res || !res.ok) return; // locked/app already surfaced by the status hint; stay quiet otherwise
  const items = res.items;
  if (items.length === 0) {
    const p = document.createElement('div'); p.className = 'hint';
    p.textContent = t('noLoginsForSite');
    box.appendChild(p);
    return;
  }

  const status = document.createElement('div'); status.className = 'status hint';
  const rows = document.createElement('div'); rows.className = 'rows';
  const draw = (list: LoginItem[]) => {
    rows.textContent = '';
    for (const it of list) rows.appendChild(buildRow(tab.id!, it, status));
  };

  if (items.length > 4) {
    const filter = document.createElement('input');
    filter.type = 'search'; filter.placeholder = t('filterPlaceholder'); filter.className = 'filter';
    filter.addEventListener('input', () => draw(filterEntries(items, filter.value)));
    box.appendChild(filter);
  }
  box.appendChild(rows);
  box.appendChild(status);
  draw(items);
}

// After a code is filled/copied, show its validity and — only when near expiry —
// a Refresh affordance that re-runs the action (the 2nd confirm is user-initiated).
function showValidity(status: HTMLElement, actions: HTMLElement, remaining: number, label: string, refresh: () => void): void {
  status.textContent = t('validFor', label, String(remaining));
  actions.querySelector('.refresh')?.remove();
  if (isNearExpiry(remaining)) {
    const r = document.createElement('button'); r.className = 'ghost refresh'; r.textContent = t('refresh');
    r.onclick = () => { status.textContent = t('confirmInKokos'); refresh(); };
    actions.appendChild(r);
  }
}

export function buildRow(tabId: number, it: LoginItem, status: HTMLElement): HTMLElement {
  const row = document.createElement('div'); row.className = 'entry';

  const head = document.createElement('div'); head.className = 'entry-head';
  const name = it.title || it.username || t('entryFallback');
  const m = monogram(name);
  const tile = document.createElement('div'); tile.className = 'monogram';
  tile.style.background = m.bg; tile.textContent = m.letter;
  const text = document.createElement('div'); text.className = 'entry-text';
  const title = document.createElement('span'); title.className = 'entry-title';
  title.textContent = name;
  text.appendChild(title);
  if (it.username) {
    const u = document.createElement('span'); u.className = 'entry-user'; u.textContent = it.username;
    text.appendChild(u);
  }
  head.append(tile, text);
  if (it.hasTotp) {
    const dot = document.createElement('span'); dot.className = 'entry-totp badge'; dot.textContent = 'TOTP';
    head.appendChild(dot);
  }
  row.appendChild(head);

  const actions = document.createElement('div'); actions.className = 'entry-actions';

  const fill = document.createElement('button'); fill.className = 'primary'; fill.textContent = t('fill');
  fill.onclick = async () => {
    status.textContent = t('filling');
    const frameId = await resolveFillFrame(tabId, 'login');
    chrome.tabs.sendMessage(tabId, { type: 'fill-entry', entryId: it.id, username: it.username ?? undefined }, { frameId }, (r: FillEntryResult) => {
      if (chrome.runtime.lastError) { status.textContent = t('enableHereToFill'); return; }
      if (r?.ok) status.textContent = t('filled');
      else if (r && !r.ok && r.reason === 'no-form') status.textContent = t('noLoginForm');
      else status.textContent = t('couldNotFill');
    });
  };
  actions.appendChild(fill);

  if (it.username) {
    const cu = document.createElement('button'); cu.className = 'ghost'; cu.textContent = t('copyUser');
    cu.onclick = async () => { status.textContent = (await writeClipboard(it.username!)) ? t('copiedUser') : t('copyFailed'); };
    actions.appendChild(cu);
  }

  const cp = document.createElement('button'); cp.className = 'ghost'; cp.textContent = t('copyPw');
  cp.onclick = async () => {
    status.textContent = t('confirmInKokos');
    const res = await send<PickerSecretResult>({ type: 'copy-secret', tabId, entryId: it.id });
    if (res && res.ok) {
      let value = res.value;
      const wrote = await writeClipboard(value);
      value = ''; void value; // drop the transient secret immediately
      status.textContent = wrote ? t('copiedPassword') : t('copyFailed');
    } else if (res && res.code === 'denied') status.textContent = t('cancelledInKokos');
    else if (res && res.code === 'locked') status.textContent = t('unlockThenReopen');
    else status.textContent = t('couldNotCopy');
  };
  actions.appendChild(cp);

  if (it.hasTotp) {
    const ft = document.createElement('button'); ft.className = 'ghost'; ft.textContent = t('fillCode');
    const doFillCode = async () => {
      status.textContent = t('confirmInKokos');
      const frameId = await resolveFillFrame(tabId, 'otp');
      chrome.tabs.sendMessage(tabId, { type: 'totp-fill', entryId: it.id }, { frameId }, (r: TotpFillResult) => {
        if (chrome.runtime.lastError) { status.textContent = t('enableHereToFillCode'); return; }
        if (r?.ok) showValidity(status, actions, r.remaining, t('codeFilled'), doFillCode);
        else if (r && !r.ok && r.reason === 'no-field') status.textContent = t('noTotpField');
        else status.textContent = t('couldNotFillCode');
      });
    };
    ft.onclick = doFillCode;
    actions.appendChild(ft);

    const ct = document.createElement('button'); ct.className = 'ghost'; ct.textContent = t('copyCode');
    const doCopyCode = async () => {
      status.textContent = t('confirmInKokos');
      const res = await send<CopyTotpResult>({ type: 'copy-totp', tabId, entryId: it.id });
      if (res && res.ok) {
        let value = res.code;
        const wrote = await writeClipboard(value);
        value = ''; void value; // drop the transient code immediately
        if (wrote) showValidity(status, actions, res.remaining, t('codeCopied'), doCopyCode);
        else status.textContent = t('copyFailed');
      } else if (res && res.code === 'denied') status.textContent = t('cancelledInKokos');
      else if (res && res.code === 'locked') status.textContent = t('unlockThenReopen');
      else status.textContent = t('couldNotCopyCode');
    };
    ct.onclick = doCopyCode;
    actions.appendChild(ct);
  }

  row.appendChild(actions);
  return row;
}

// Disclosure and consent for a policy-installed Firefox add-on. Nothing that
// carries user data reaches the app until the user agrees (the background gates it).
function renderConsent(onAgreed: () => void): void {
  const box = document.getElementById('consent')!;
  box.textContent = '';
  const head = document.createElement('div'); head.className = 'row'; head.textContent = t('consentTitle');
  const intro = document.createElement('p'); intro.textContent = t('consentIntro');
  const list = document.createElement('ul');
  for (const key of ['consentItemAddress', 'consentItemLogins'] as const) {
    const li = document.createElement('li'); li.textContent = t(key); list.appendChild(li);
  }
  const where = document.createElement('p'); where.textContent = t('consentWhere');
  const link = document.createElement('a');
  link.href = PRIVACY_URL; link.target = '_blank'; link.rel = 'noopener'; link.textContent = t('consentPolicy');
  const status = document.createElement('div'); status.className = 'status hint';
  status.setAttribute('role', 'status');

  const agree = document.createElement('button'); agree.className = 'primary'; agree.textContent = t('consentAgree');
  agree.onclick = async () => {
    agree.disabled = true;
    const r = await send<{ ok: boolean; state?: ConsentState }>({ type: 'set-consent', granted: true });
    if (r?.ok && r.state !== 'required') { box.textContent = ''; onAgreed(); }
    else { agree.disabled = false; status.textContent = t('couldNotSave'); }
  };
  const later = document.createElement('button'); later.className = 'ghost'; later.textContent = t('notNow');
  later.onclick = () => window.close();

  const buttons = document.createElement('div'); buttons.className = 'save-actions';
  buttons.append(agree, later);
  const note = document.createElement('p'); note.textContent = t('consentLater');
  box.append(head, intro, list, where, link, buttons, note, status);
}

// Header pill: is the app reachable, and is the vault open.
function showState(state: 'ready' | 'locked' | 'offline'): void {
  const el = document.getElementById('state');
  if (!el) return;
  el.className = `state ${state}`;
  el.textContent = state === 'ready' ? t('stateReady') : state === 'locked' ? t('stateLocked') : t('stateOffline');
  el.hidden = false;
}

async function render() {
  const tab = await activeTab();
  const toggle = document.getElementById('toggle') as HTMLButtonElement;
  const siteEl = document.getElementById('site')!;
  const hintEl = document.getElementById('hint')!;
  const listEl = document.getElementById('list')!;
  const consent = await send<{ state: ConsentState }>({ type: 'get-consent' });
  if (consent?.state === 'required') {
    siteEl.textContent = '';
    hintEl.textContent = ''; listEl.textContent = '';
    document.getElementById('save')!.textContent = '';
    const foot = document.querySelector<HTMLElement>('.foot');
    if (foot) foot.hidden = true;
    renderConsent(() => { if (foot) foot.hidden = false; void render(); });
    return;
  }
  if (!tab?.url || !/^https?:/.test(tab.url)) {
    siteEl.textContent = t('noFillableSite'); toggle.style.display = 'none'; listEl.textContent = '';
    (document.getElementById('icon-toggle') as HTMLButtonElement).hidden = true;
    (document.getElementById('passkeys-toggle') as HTMLButtonElement).hidden = true;
    return;
  }
  const url = tab.url;
  siteEl.textContent = new URL(url).hostname;

  const status = await statusVia(new URL(url).origin);
  const locked = !!(status.ok && (status.payload as GetStatusResult)?.locked);
  if (locked) hintEl.textContent = t('unlockToFill');
  else if (!status.ok && status.error?.code === 'app_not_running') hintEl.textContent = t('openKokos');
  else hintEl.textContent = '';
  showState(status.ok ? (locked ? 'locked' : 'ready') : 'offline');

  const enabled = await isEnabled(url);
  if (status.ok && !locked) await renderList(tab);
  else if (locked && enabled) renderUnlock(tab);
  else listEl.textContent = '';

  toggle.disabled = false;
  toggle.textContent = enabled ? t('disableHere') : t('enableHere');
  toggle.className = enabled ? '' : 'primary';
  toggle.onclick = async () => {
    toggle.disabled = true;
    // Reload so the page gains or loses the content script, but only when
    // something changed: a denied permission prompt leaves the page as it was.
    const changed = enabled ? (await disableSite(url), true) : await enableSite(url);
    if (changed && tab.id != null) chrome.tabs.reload(tab.id);
    await render();
  };

  await renderIconToggle(url, enabled);
  await renderPasskeysToggle(tab, enabled);
  await renderSave(tab);
}

// The passkeys switch (global, beta). Shown on an enabled site, where it takes
// effect; the page is reloaded so the passkey scripts load or go away.
async function renderPasskeysToggle(tab: chrome.tabs.Tab, enabled: boolean): Promise<void> {
  const btn = document.getElementById('passkeys-toggle') as HTMLButtonElement;
  let on: boolean;
  try { on = await loadPasskeysEnabled(); } catch { btn.hidden = true; return; }
  if (!enabled) { btn.hidden = true; return; }
  btn.hidden = false;
  btn.disabled = false;
  btn.textContent = on ? t('passkeysTurnOff') : t('passkeysTurnOn');
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await setPasskeysEnabled(!on);
      // The background does the same on the storage change; doing it here too
      // means the reload below already sees the scripts come or go.
      await syncPasskeyScripts();
    } catch {
      // The switch may have been written before the failure: show what is stored.
      await renderPasskeysToggle(tab, enabled);
      return;
    }
    if (tab.id != null) chrome.tabs.reload(tab.id);
    await renderPasskeysToggle(tab, enabled);
  };
}

// Locked app on an enabled site: one button that raises the Kokos unlock
// dialog. The popup usually closes when that window takes focus; the
// background repaints the toolbar icon after the unlock.
function renderUnlock(tab: chrome.tabs.Tab): void {
  const box = document.getElementById('list')!;
  box.textContent = '';
  if (tab.id == null) return;
  const btn = document.createElement('button'); btn.className = 'primary'; btn.textContent = t('unlockKokos');
  const status = document.createElement('div'); status.className = 'status hint';
  btn.onclick = async () => {
    btn.disabled = true; status.textContent = t('unlockInKokos');
    const res = await send<NmhResponse>({ type: 'request-unlock', tabId: tab.id });
    if (res?.ok) { await render(); return; }
    status.textContent = res?.error?.code === 'denied' ? t('unlockCancelled') : t('couldNotUnlock');
    btn.disabled = false;
  };
  box.append(btn, status);
}

// "Hide the icon on this site": only on an enabled site and while the icon is on
// globally (with it off everywhere there is nothing to hide). The page applies
// the change itself through storage.onChanged, no reload.
async function renderIconToggle(url: string, enabled: boolean): Promise<void> {
  const btn = document.getElementById('icon-toggle') as HTMLButtonElement;
  // An optional control: a failed read hides it and lets the rest of the popup render.
  let prefs: Awaited<ReturnType<typeof loadIconPrefs>>;
  try { prefs = await loadIconPrefs(); } catch { btn.hidden = true; return; }
  if (!enabled || !prefs.showIcon) { btn.hidden = true; return; }
  const hidden = prefs.hiddenSites.includes(new URL(url).origin);
  btn.hidden = false;
  btn.disabled = false;
  btn.textContent = hidden ? t('showIconHere') : t('hideIconHere');
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await (hidden ? showIconOn(url) : hideIconOn(url));
    } catch {
      btn.disabled = false; // nothing changed: same label, ready for a retry
      return;
    }
    await renderIconToggle(url, enabled);
  };
}

void render();
