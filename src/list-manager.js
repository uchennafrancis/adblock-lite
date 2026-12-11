/**
 * Filter-list subscriptions: add, remove, enable, download and update.
 *
 * A download only replaces the active rules after it has been fetched over
 * HTTPS, parsed, sanity-checked against the previous version and accepted by
 * Chrome. On any failure the previous working rules stay in place.
 */
import { parseFilterList } from "./filter-parser.js";
import { filterSupportedRegexRules, queueSync } from "./rule-sync.js";
import {
  LIST_KIND, bumpCosmeticRevision, createListId, getSettings, removeListData, updateSettings
} from "./settings-store.js";
import {
  LIMITS, USER_LIST_PREFIX, isListCategory, normalizeListUrl, sanitizeTitle
} from "./validation.js";

// Chrome may stop a service worker whose fetch waits longer than 30 s for a response.
const FETCH_TIMEOUT_MS = 25_000;
const MAX_LIST_CHARACTERS = 15 * 1024 * 1024;
const MIN_RETAINED_RATIO = 0.5;
const MAX_REJECTED_STORED = 300;
export const STALE_AFTER_MS = 23 * 60 * 60 * 1000;

const activeDownloads = new Map();

export function getActiveUpdates() {
  return [...activeDownloads.keys()];
}

export function cancelUpdate(listId) {
  const controller = activeDownloads.get(listId);
  if (!controller) return false;
  controller.abort(new Error("Update cancelled"));
  return true;
}

export async function addList(input) {
  const url = normalizeListUrl(input?.url);
  if (!url) throw new Error("Enter a valid HTTPS filter-list URL");
  const id = createListId();
  await updateSettings(current => {
    const lists = Object.values(current.filterLists);
    if (lists.some(list => list.url === url)) throw new Error("This filter list is already subscribed");
    if (lists.filter(list => list.id.startsWith(USER_LIST_PREFIX)).length >= LIMITS.userLists) {
      throw new Error(`You can add up to ${LIMITS.userLists} filter lists`);
    }
    const list = {
      id,
      title: sanitizeTitle(input.title, new URL(url).hostname),
      url,
      category: isListCategory(input.category) ? input.category : "other",
      homepage: null,
      kind: LIST_KIND.REMOTE,
      enabled: true,
      lastUpdated: null, lastAttempt: null, lastError: null, version: null, stats: null
    };
    return { filterLists: { ...current.filterLists, [id]: list } };
  });
  const stats = await updateList(id);
  return { id, stats };
}

export async function removeList(listId) {
  if (!listId.startsWith(USER_LIST_PREFIX)) {
    throw new Error("Built-in lists can be disabled but not removed");
  }
  cancelUpdate(listId);
  await updateSettings(current => {
    const { [listId]: _removed, ...rest } = current.filterLists;
    return { filterLists: rest };
  });
  await removeListData(listId);
  await queueSync();
  await bumpCosmeticRevision();
  return {};
}

export async function setListEnabled(listId, enabled) {
  const settings = await updateSettings(current => {
    const list = current.filterLists[listId];
    if (!list) throw new Error("Unknown filter list");
    return { filterLists: { ...current.filterLists, [listId]: { ...list, enabled } } };
  });
  const list = settings.filterLists[listId];
  if (enabled && list.kind === LIST_KIND.REMOTE && !list.lastUpdated) {
    return { stats: await updateList(listId) };
  }
  await queueSync();
  await bumpCosmeticRevision();
  return {};
}

export async function updateList(listId) {
  const settings = await getSettings();
  const list = settings.filterLists[listId];
  if (!list || list.kind !== LIST_KIND.REMOTE) throw new Error("Unknown filter list");
  if (activeDownloads.has(listId)) throw new Error(`"${list.title}" is already updating`);

  const controller = new AbortController();
  activeDownloads.set(listId, controller);
  try {
    const text = await downloadList(list.url, controller);
    const data = await compileListData(text);
    assertPlausibleUpdate(list, data.stats);
    await queueSync({ list: { id: listId, data } });
    await saveListMeta(listId, {
      lastUpdated: Date.now(), lastAttempt: Date.now(), lastError: null,
      version: data.meta.version, stats: data.stats
    });
    await bumpCosmeticRevision();
    return data.stats;
  } catch (error) {
    await saveListMeta(listId, { lastAttempt: Date.now(), lastError: error.message });
    throw error;
  } finally {
    activeDownloads.delete(listId);
  }
}

/** Updates enabled remote lists one at a time; one failing list never blocks the others. */
export async function updateAllLists({ onlyStale = false, onlyMissing = false } = {}) {
  const settings = await getSettings();
  const now = Date.now();
  const targets = Object.values(settings.filterLists).filter(list =>
    list.kind === LIST_KIND.REMOTE &&
    list.enabled &&
    (!onlyStale || !list.lastUpdated || now - list.lastUpdated >= STALE_AFTER_MS) &&
    (!onlyMissing || !list.lastUpdated)
  );
  const results = [];
  for (const list of targets) {
    try {
      results.push({ id: list.id, title: list.title, ok: true, stats: await updateList(list.id) });
    } catch (error) {
      results.push({ id: list.id, title: list.title, ok: false, error: error.message });
    }
  }
  return { results };
}

async function downloadList(url, controller) {
  const timer = setTimeout(() => controller.abort(new Error("Download timed out")), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      credentials: "omit",
      cache: "no-cache",
      referrerPolicy: "no-referrer"
    });
    if (!response.ok) throw new Error(`Download failed with HTTP ${response.status}`);
    if (new URL(response.url).protocol !== "https:") throw new Error("The list redirected to a non-HTTPS address");
    if (Number(response.headers.get("content-length")) > MAX_LIST_CHARACTERS) {
      throw new Error("The filter list is too large");
    }
    const text = await response.text();
    if (text.length > MAX_LIST_CHARACTERS) throw new Error("The filter list is too large");
    return text;
  } catch (error) {
    if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function compileListData(text) {
  const parsed = parseFilterList(text);
  const regex = await filterSupportedRegexRules(parsed.network);
  const rejectedByCategory = regex.rejected.length
    ? { ...parsed.stats.rejectedByCategory, "unsupported-regex": regex.rejected.length }
    : parsed.stats.rejectedByCategory;
  return {
    meta: parsed.meta,
    network: regex.accepted,
    cosmetic: parsed.cosmetic,
    rejected: [...parsed.rejected, ...regex.rejected].slice(0, MAX_REJECTED_STORED),
    stats: {
      ...parsed.stats,
      network: regex.accepted.length,
      rejected: parsed.stats.rejected + regex.rejected.length,
      rejectedByCategory
    }
  };
}

function assertPlausibleUpdate(list, stats) {
  const supported = stats.network + stats.cosmetic;
  if (supported === 0) throw new Error("The downloaded file contains no supported filters");
  const previous = list.stats ? list.stats.network + list.stats.cosmetic : 0;
  if (previous > 0 && supported < previous * MIN_RETAINED_RATIO) {
    throw new Error(
      `The download looks truncated (${supported} supported filters, previously ${previous}); keeping the previous version`
    );
  }
}

function saveListMeta(listId, patch) {
  return updateSettings(current => {
    const list = current.filterLists[listId];
    if (!list) return null; // removed while updating
    return { filterLists: { ...current.filterLists, [listId]: { ...list, ...patch } } };
  });
}
