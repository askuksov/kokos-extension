// Per-site opt-in. Requests ONLY the exact host at runtime from a user
// gesture, then dynamically registers the content script for that host and
// records the origin (non-secret) so a browser restart / SW respawn can
// reconcile. Never over-requests a wildcard eTLD+1 — the app's psl anchor is the
// real gate. Stores no secret.
//
// With passkeys turned on (passkey-prefs.ts), the same sites also get the two
// passkey scripts: the MAIN-world WebAuthn hook and its ISOLATED relay, top
// frame only, at document_start. Turned off, they are registered nowhere.

import { loadPasskeysEnabled } from './passkey-prefs';

const STORAGE_KEY = 'enabledSites';
const CS_ID_PREFIX = 'kokos-cs:';
const PK_MAIN_PREFIX = 'kokos-pk-main:';
const PK_BRIDGE_PREFIX = 'kokos-pk-bridge:';

export function contentScriptFile(): string {
  return 'content-scripts/content.js';
}

// The portless canonical origin is the stored key AND the basis of the granted
// host pattern — a Chrome host permission is host-wide (it ignores port), so
// keying on the origin-with-port desynced storage from the grant and made
// reconcile compute an invalid ported match pattern (a self-disable bug).
function canonicalOrigin(originOrUrl: string): string {
  const u = new URL(originOrUrl);
  return `${u.protocol}//${u.hostname}`;
}

export function originPattern(url: string): string {
  return `${canonicalOrigin(url)}/*`;
}

async function getList(): Promise<string[]> {
  const got = await chrome.storage.local.get(STORAGE_KEY);
  const v = (got as Record<string, unknown>)[STORAGE_KEY];
  return Array.isArray(v) ? (v as string[]) : [];
}

async function setList(list: string[]): Promise<void> {
  await chrome.storage.local.set({ [STORAGE_KEY]: [...new Set(list)] });
}

// Every list change is a read, an await and a write. Overlapping changes (two
// grants at once, onRemoved or reconcile during an enable) would both read the
// same list and the second write would drop the first one's origin.
// - Within one context (popup, options page or background each load their own
//   copy of this module) changes go through one promise chain.
// - Across contexts the Web Locks API serializes the read-modify-write; where
//   it is missing the chain is all there is.
// Slow work (permission prompts, script registration) stays outside both.
const LOCK_NAME = 'kokos-enabled-sites';
let listQueue: Promise<unknown> = Promise.resolve();

type LockManagerLike = { request<T>(name: string, callback: () => Promise<T>): Promise<T> };

function withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const locks = (globalThis as { navigator?: { locks?: LockManagerLike } }).navigator?.locks;
  return locks ? locks.request(name, task) : task();
}

function updateList(change: (list: string[]) => string[]): Promise<void> {
  const write = async () => setList(change(await getList()));
  const run = listQueue.then(() => withLock(LOCK_NAME, write));
  listQueue = run.catch(() => { /* a failed change must not block later ones */ });
  return run;
}

// Every passkey (un)registration runs on this one chain, under one lock across
// contexts (the popup and the background both follow the switch), and decides
// from the switch as it is when its turn comes: a site enabled while the switch
// is turned off, or quick on/off clicks, cannot leave the scripts out of line.
const PASSKEY_LOCK_NAME = 'kokos-passkey-scripts';
let passkeyQueue: Promise<unknown> = Promise.resolve();
function passkeyTask<T>(task: () => Promise<T>): Promise<T> {
  const run = passkeyQueue.then(() => withLock(PASSKEY_LOCK_NAME, task));
  passkeyQueue = run.catch(() => { /* keep the chain going */ });
  return run;
}

async function registerFor(pattern: string): Promise<void> {
  await registerFillScript(pattern);
  // The fill script is what makes the site work; a passkey failure must not
  // undo it. syncPasskeyScripts retries on the next start or switch change.
  await passkeyTask(async () => {
    if (await passkeysOn()) await registerPasskeyScripts(pattern);
  }).catch(() => { /* retried by syncPasskeyScripts */ });
}

async function registerFillScript(pattern: string): Promise<void> {
  const id = CS_ID_PREFIX + pattern;
  try { await chrome.scripting.unregisterContentScripts({ ids: [id] }); } catch { /* not registered yet */ }
  try {
    await chrome.scripting.registerContentScripts([{
      id,
      matches: [pattern],
      js: [contentScriptFile()],
      allFrames: true,
      runAt: 'document_idle',
      persistAcrossSessions: true,
    }]);
  } catch (e) {
    // The popup and the onAdded handler can both enable the same site at once;
    // whoever registers second hits a duplicate id. Already registered is fine.
    const got = await chrome.scripting.getRegisteredContentScripts({ ids: [id] }).catch(() => []);
    if (got.length === 0) throw e;
  }
}

async function unregisterFor(pattern: string): Promise<void> {
  try { await chrome.scripting.unregisterContentScripts({ ids: [CS_ID_PREFIX + pattern] }); } catch { /* already gone */ }
  await passkeyTask(() => unregisterPasskeyScripts(pattern));
}

// A failed read of the switch counts as off: passkey scripts only ever run when
// the user turned them on.
async function passkeysOn(): Promise<boolean> {
  try { return await loadPasskeysEnabled(); } catch { return false; }
}

async function unregisterPasskeyScripts(pattern: string): Promise<void> {
  for (const id of [PK_MAIN_PREFIX + pattern, PK_BRIDGE_PREFIX + pattern]) {
    try { await chrome.scripting.unregisterContentScripts({ ids: [id] }); } catch { /* not registered */ }
  }
}

async function registerPasskeyScripts(pattern: string): Promise<void> {
  await unregisterPasskeyScripts(pattern);
  const scripts: chrome.scripting.RegisteredContentScript[] = [
    {
      id: PK_BRIDGE_PREFIX + pattern,
      matches: [pattern],
      js: ['content-scripts/passkey-bridge.js'],
      allFrames: false,
      runAt: 'document_start',
      persistAcrossSessions: true,
    },
    {
      id: PK_MAIN_PREFIX + pattern,
      matches: [pattern],
      js: ['content-scripts/passkey-main.js'],
      allFrames: false,
      runAt: 'document_start',
      world: 'MAIN',
      persistAcrossSessions: true,
    },
  ];
  try {
    await chrome.scripting.registerContentScripts(scripts);
  } catch (e) {
    // A concurrent enable registered them first: fine when both are there.
    const ids = scripts.map((x) => x.id);
    const got = await chrome.scripting.getRegisteredContentScripts({ ids }).catch(() => []);
    if (got.length !== ids.length) throw e;
  }
}

/** Every passkey script registration, whatever site it is for. */
async function registeredPasskeyIds(): Promise<string[]> {
  const all = await chrome.scripting.getRegisteredContentScripts().catch(() => []);
  return all.map((x) => x.id).filter((id) => id.startsWith(PK_MAIN_PREFIX) || id.startsWith(PK_BRIDGE_PREFIX));
}

/** Brings the passkey scripts in line with the switch: on, every enabled site
 * that still has its permission gets them; off, they are removed from every
 * site, including ones no longer in the list. */
export function syncPasskeyScripts(): Promise<void> {
  return passkeyTask(async () => {
    if (!(await passkeysOn())) {
      const ids = await registeredPasskeyIds();
      if (ids.length > 0) {
        try { await chrome.scripting.unregisterContentScripts({ ids }); } catch { /* gone already */ }
      }
      return;
    }
    // The popup and the background both sync after one switch change. A site
    // that has its scripts keeps them: taking them away and putting them back
    // would miss a page loading in between.
    const have = new Set(await registeredPasskeyIds());
    for (const origin of await getList()) {
      const pattern = `${origin}/*`;
      if (have.has(PK_MAIN_PREFIX + pattern) && have.has(PK_BRIDGE_PREFIX + pattern)) continue;
      // One site failing must not leave the others without their scripts.
      try {
        if (await chrome.permissions.contains({ origins: [pattern] })) await registerPasskeyScripts(pattern);
      } catch { /* retried on the next start or switch change */ }
    }
  });
}

export async function enableSite(url: string): Promise<boolean> {
  const pattern = originPattern(url);
  const granted = await chrome.permissions.request({ origins: [pattern] });
  if (!granted) return false;
  await registerFor(pattern);
  await updateList((list) => [...list, canonicalOrigin(url)]);
  return true;
}

export async function disableSite(url: string): Promise<void> {
  const pattern = originPattern(url);
  await unregisterFor(pattern);
  await updateList((list) => list.filter((o) => o !== canonicalOrigin(url)));
  try { await chrome.permissions.remove({ origins: [pattern] }); } catch { /* ignore */ }
}

// The origin of an exact-host grant (`https://host/*`), or null for anything
// broader (`<all_urls>`, `*://*/*`, wildcard hosts): those come from the
// browser's own site-access menu and must not enable every site at once.
export function siteOriginOf(pattern: string): string | null {
  const m = /^(https?):\/\/([^/*:]+)\/\*$/.exec(pattern);
  return m ? `${m[1]}://${m[2]}` : null;
}

/** Finish enabling sites the user granted. Firefox closes the popup when the
 * permission prompt opens, so enableSite never gets past its request there;
 * the background completes the job from permissions.onAdded instead. */
export async function onOriginsAdded(patterns: string[]): Promise<string[]> {
  const enabled: string[] = [];
  for (const pattern of patterns) {
    const origin = siteOriginOf(pattern);
    if (!origin) continue;
    await registerFor(`${origin}/*`);
    await updateList((list) => [...list, origin]);
    enabled.push(origin);
  }
  return enabled;
}

export async function isEnabled(url: string): Promise<boolean> {
  return (await getList()).includes(canonicalOrigin(url));
}

export async function listEnabledSites(): Promise<string[]> {
  return getList();
}

export async function reconcile(): Promise<void> {
  for (const origin of await getList()) {
    const pattern = `${origin}/*`;
    if (await chrome.permissions.contains({ origins: [pattern] })) await registerFor(pattern);
    else await updateList((list) => list.filter((o) => o !== origin));
  }
  // A grant whose onAdded was missed (e.g. the worker died mid-enable) is
  // finished here on the next start.
  const listed = new Set(await getList());
  const granted = (await chrome.permissions.getAll()).origins ?? [];
  await onOriginsAdded(granted.filter((p) => {
    const o = siteOriginOf(p);
    return o !== null && !listed.has(o);
  }));
  // Off: drop passkey scripts left from before the switch was turned off (or
  // from a site that has since gone).
  if (!(await passkeysOn())) await syncPasskeyScripts();
}

/** `onEnabled` gets the origins a grant enabled, so the caller can bring open
 * pages up to date (the popup may be gone, see onOriginsAdded). */
export function initSiteAccess(onEnabled?: (origins: string[]) => void): void {
  chrome.permissions.onAdded.addListener((p) => {
    void onOriginsAdded(p.origins ?? []).then(
      (origins) => { if (origins.length > 0) onEnabled?.(origins); },
      () => { /* reconcile retries on next start */ },
    );
  });
  chrome.permissions.onRemoved.addListener((p) => {
    const origins = p.origins ?? [];
    void (async () => {
      for (const pattern of origins) {
        await unregisterFor(pattern);
        const origin = pattern.replace(/\/\*$/, '');
        await updateList((list) => list.filter((o) => o !== origin));
      }
    })();
  });
  void reconcile();
}
