// Persistent settings in chrome.storage.local, plus per-list compiled rule data.
import { USER_LIST_PREFIX } from "./validation.js";

export const STATIC_RULESET_ID = "base_rules";
export const BUILTIN_LIST_ID = "builtin";
export const LIST_KIND = Object.freeze({ STATIC: "static", REMOTE: "remote" });

/** Cosmetic filters bundled with the built-in starter list. */
export const BUILTIN_COSMETIC_FILTERS = [
  "##iframe[src*='doubleclick.net']",
  "##iframe[src*='googlesyndication.com']",
  "##[data-ad]",
  "##[data-advertisement]",
  "##.advertisement",
  "##.advertisement-banner",
  "##.ad-banner",
  "##.sponsored-ad"
].join("\n");

export const RUNTIME_DEFAULTS = Object.freeze({
  observedBlockedCount: 0,
  ruleReport: null,
  ruleRanges: [],
  lastSyncError: null,
  cosmeticRevision: "initial"
});

function remoteList(id, title, url, category, homepage) {
  return {
    id, title, url, category, homepage, kind: LIST_KIND.REMOTE, enabled: false,
    lastUpdated: null, lastAttempt: null, lastError: null, version: null, stats: null
  };
}

export function createDefaultLists() {
  return {
    [BUILTIN_LIST_ID]: {
      id: BUILTIN_LIST_ID,
      title: "ClearShield starter rules",
      url: null,
      category: "ads",
      homepage: null,
      kind: LIST_KIND.STATIC,
      enabled: true
    },
    easylist: remoteList(
      "easylist", "EasyList", "https://easylist.to/easylist/easylist.txt", "ads", "https://easylist.to/"
    ),
    easyprivacy: remoteList(
      "easyprivacy", "EasyPrivacy", "https://easylist.to/easylist/easyprivacy.txt", "privacy", "https://easylist.to/"
    )
  };
}

export function createDefaultSettings() {
  return {
    enabled: true,
    autoUpdate: true,
    allowlistedSites: [],
    customFilters: "",
    filterLists: createDefaultLists()
  };
}

export function createListId() {
  return `${USER_LIST_PREFIX}${crypto.randomUUID()}`;
}

export async function getSettings() {
  const defaults = createDefaultSettings();
  const stored = await chrome.storage.local.get(defaults);
  return { ...stored, filterLists: mergeLists(defaults.filterLists, stored.filterLists ?? {}) };
}

/** Default lists always exist; stored state (enabled, stats…) is layered on top. */
function mergeLists(defaults, stored) {
  const merged = { ...stored };
  for (const [id, list] of Object.entries(defaults)) {
    merged[id] = { ...list, ...(stored[id] ?? {}), id, kind: list.kind, url: list.url };
  }
  return merged;
}

let settingsLock = Promise.resolve();

/**
 * Serialised read-modify-write. `mutator` receives the current settings and
 * returns a partial object of top-level keys to store (or null for no change).
 */
export function updateSettings(mutator) {
  const run = async () => {
    const current = await getSettings();
    const changes = await mutator(current);
    if (changes) await chrome.storage.local.set(changes);
    return { ...current, ...(changes ?? {}) };
  };
  const result = settingsLock.then(run, run);
  settingsLock = result.catch(() => undefined); // keep the lock usable; the caller sees the error
  return result;
}

// A list is stored in two parts. Chrome stops the idle service worker after about 30 s, so the
// hide filters are re-read often and must load fast: they are kept apart from the much larger
// network rules, as one JSON string because storage is slow to read many small objects.
const listDataKey = id => `listData:${id}`;
const listCosmeticKey = id => `listCosmetic:${id}`;

export async function getListData(id) {
  const key = listDataKey(id);
  const stored = await chrome.storage.local.get(key);
  return stored[key] ?? null;
}

export async function getListCosmetic(id) {
  const key = listCosmeticKey(id);
  const stored = await chrome.storage.local.get(key);
  if (typeof stored[key] === "string") return JSON.parse(stored[key]);
  return (await getListData(id))?.cosmetic ?? null; // old one-part format; the next list update replaces it
}

export function setListData(id, { cosmetic, ...data }) {
  return chrome.storage.local.set({ [listDataKey(id)]: data, [listCosmeticKey(id)]: JSON.stringify(cosmetic) });
}

export function removeListData(id) {
  return chrome.storage.local.remove([listDataKey(id), listCosmeticKey(id)]);
}

/** Signals content scripts and the cosmetic cache that cosmetic filters changed. */
export function bumpCosmeticRevision() {
  return chrome.storage.local.set({ cosmeticRevision: crypto.randomUUID() });
}
