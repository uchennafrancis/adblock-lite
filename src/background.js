/**
 * ClearShield service worker: lifecycle, scheduled updates, statistics and
 * the message API used by the popup, options page and content scripts.
 *
 * Responses always use the envelope { ok: true, data } | { ok: false, error }.
 */
import { compileCosmeticIndex, getGenericSelectorsForTokens, getPageCosmetics, SIMPLE_SELECTOR_PATTERN } from "./cosmetic-engine.js";
import { isHostCovered, normalizeDomain } from "./domain-utils.js";
import { parseFilterList } from "./filter-parser.js";
import { addList, cancelUpdate, getActiveUpdates, removeList, setListEnabled, updateAllLists, updateList } from "./list-manager.js";
import { findRuleRange, RULE_KIND } from "./rule-compiler.js";
import { filterSupportedRegexRules, getRuleLimits, queueSync } from "./rule-sync.js";
import {
  BUILTIN_COSMETIC_FILTERS, BUILTIN_LIST_ID, LIST_KIND, RUNTIME_DEFAULTS, STATIC_RULESET_ID,
  bumpCosmeticRevision, createDefaultSettings, createListId, getListCosmetic, getListData, getSettings,
  removeListData, updateSettings
} from "./settings-store.js";
import { buildExport, parseImport } from "./settings-transfer.js";
import { LIMITS } from "./validation.js";

const DNR = chrome.declarativeNetRequest;
const UPDATE_ALARM = "clearshield-filter-update";
const UPDATE_INTERVAL_MINUTES = 24 * 60;
const STATS_FLUSH_DELAY_MS = 2_000;
const MAX_GENERIC_TOKENS = 500;
const MAX_TOKEN_LENGTH = 256;
const EXTENSION_ORIGIN = chrome.runtime.getURL("");

const logError = context => error => console.error(`[ClearShield] ${context}:`, error);

// ---------------------------------------------------------------------------
// Lifecycle

chrome.runtime.onInstalled.addListener(() => {
  initialize().catch(logError("Initialization failed"));
});

chrome.runtime.onStartup.addListener(() => {
  ensureUpdateAlarm().catch(logError("Could not schedule filter updates"));
  // Re-apply stored settings in case a previous sync failed and left the rules out of step.
  queueSync().catch(logError("Startup rule sync failed"));
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === UPDATE_ALARM) runScheduledUpdate().catch(logError("Scheduled update failed"));
});

async function initialize() {
  await updateSettings(current => current); // persist merged defaults for new and upgraded installs
  await DNR.setExtensionActionOptions({ displayActionCountAsBadgeText: true });
  await ensureUpdateAlarm();
  await bumpCosmeticRevision();
  await queueSync();
}

async function ensureUpdateAlarm() {
  const existing = await chrome.alarms.get(UPDATE_ALARM);
  if (!existing) {
    await chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: UPDATE_INTERVAL_MINUTES });
  }
}

async function runScheduledUpdate() {
  const settings = await getSettings();
  if (settings.autoUpdate) await updateAllLists({ onlyStale: true });
}

// ---------------------------------------------------------------------------
// Statistics. onRuleMatchedDebug only fires for unpacked (developer-mode) installs,
// so this is an *observed* count; the toolbar badge shows Chrome's own per-tab count.

let cachedRanges = null;
let pendingBlocked = 0;
let flushTimer = null;

async function getRuleRanges() {
  if (cachedRanges === null) {
    const { ruleRanges } = await chrome.storage.local.get({ ruleRanges: [] });
    cachedRanges = ruleRanges;
  }
  return cachedRanges;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.ruleRanges) cachedRanges = changes.ruleRanges.newValue ?? [];
});

function isBlockingMatch(rule, ranges) {
  if (rule.rulesetId === STATIC_RULESET_ID) return true; // the packaged ruleset only blocks
  if (rule.rulesetId !== DNR.DYNAMIC_RULESET_ID) return false;
  return findRuleRange(ranges, rule.ruleId)?.kind === RULE_KIND.BLOCK;
}

DNR.onRuleMatchedDebug?.addListener(async info => {
  if (!isBlockingMatch(info.rule, await getRuleRanges())) return;
  pendingBlocked += 1;
  if (flushTimer === null) flushTimer = setTimeout(flushBlockedCount, STATS_FLUSH_DELAY_MS);
});

async function flushBlockedCount() {
  flushTimer = null;
  const increment = pendingBlocked;
  pendingBlocked = 0;
  try {
    const { observedBlockedCount } = await chrome.storage.local.get({ observedBlockedCount: 0 });
    await chrome.storage.local.set({ observedBlockedCount: observedBlockedCount + increment });
  } catch (error) {
    pendingBlocked += increment; // retry on the next flush
    logError("Could not save statistics")(error);
  }
}

async function getTabStats(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) throw new Error("Invalid tab");
  try {
    const [{ rulesMatchedInfo }, ranges] = await Promise.all([DNR.getMatchedRules({ tabId }), getRuleRanges()]);
    return { blocked: rulesMatchedInfo.filter(info => isBlockingMatch(info.rule, ranges)).length };
  } catch (error) {
    // getMatchedRules is quota-limited; report why the number is missing instead of guessing.
    return { blocked: null, unavailableReason: error.message };
  }
}

// ---------------------------------------------------------------------------
// Cosmetic filtering

let cosmeticCache = { revision: null, promise: null };

function getCosmeticIndex(settings, revision) {
  if (cosmeticCache.revision !== revision || !cosmeticCache.promise) {
    const promise = collectCosmeticSources(settings).then(compileCosmeticIndex);
    cosmeticCache = { revision, promise };
    promise.catch(() => {
      if (cosmeticCache.promise === promise) cosmeticCache = { revision: null, promise: null };
    });
  }
  return cosmeticCache.promise;
}

async function collectCosmeticSources(settings) {
  const sources = [];
  if (settings.filterLists[BUILTIN_LIST_ID]?.enabled) sources.push(parseFilterList(BUILTIN_COSMETIC_FILTERS).cosmetic);
  sources.push(parseFilterList(settings.customFilters).cosmetic);
  const enabledLists = Object.values(settings.filterLists).filter(list => list.enabled && list.kind === LIST_KIND.REMOTE);
  // One unreadable list must not stop hiding for the others.
  const listSources = await Promise.all(enabledLists.map(list =>
    getListCosmetic(list.id).catch(logError(`Could not read hide filters for "${list.title}"`))
  ));
  return [...sources, ...listSources.filter(Boolean)];
}

function parseWebUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Uses the browser-reported sender URL, never a hostname supplied by the page. */
async function getFrameContext(sender) {
  const frameUrl = parseWebUrl(sender.url);
  if (!frameUrl) return null;
  const [settings, { cosmeticRevision }] = await Promise.all([
    getSettings(), chrome.storage.local.get({ cosmeticRevision: RUNTIME_DEFAULTS.cosmeticRevision })
  ]);
  if (!settings.enabled) return null;
  const topUrl = parseWebUrl(sender.tab?.url) ?? frameUrl;
  if (isHostCovered(topUrl.hostname, settings.allowlistedSites)) return null;
  return { hostname: frameUrl.hostname, index: await getCosmeticIndex(settings, cosmeticRevision) };
}

async function getCosmeticsForFrame(sender) {
  const context = await getFrameContext(sender);
  if (!context) return { active: false, generic: false, selectors: [] };
  const page = getPageCosmetics(context.index, context.hostname);
  return { active: !page.disabled, generic: page.generic, selectors: page.selectors };
}

async function queryGenericSelectors(tokens, sender) {
  if (!Array.isArray(tokens)) throw new Error("tokens must be an array");
  const valid = tokens
    .slice(0, MAX_GENERIC_TOKENS)
    .filter(token => typeof token === "string" && token.length <= MAX_TOKEN_LENGTH && SIMPLE_SELECTOR_PATTERN.test(token));
  const context = await getFrameContext(sender);
  if (!context) return { selectors: [] };
  return { selectors: getGenericSelectorsForTokens(context.index, context.hostname, valid) };
}

// ---------------------------------------------------------------------------
// Settings actions

const requireBoolean = (value, name) => {
  if (typeof value !== "boolean") throw new Error(`${name} must be true or false`);
  return value;
};
const requireString = (value, name) => {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) throw new Error(`${name} is invalid`);
  return value;
};

let staticRuleCountPromise = null;
function getStaticRuleCount() {
  staticRuleCountPromise ??= fetch(chrome.runtime.getURL("rules/base-rules.json"))
    .then(response => response.json())
    .then(rules => rules.length);
  return staticRuleCountPromise;
}

async function getUiState() {
  const [settings, runtime, staticRuleCount] = await Promise.all([
    getSettings(), chrome.storage.local.get(RUNTIME_DEFAULTS), getStaticRuleCount()
  ]);
  const builtinActive = settings.enabled && settings.filterLists[BUILTIN_LIST_ID]?.enabled === true;
  const customStats = parseFilterList(settings.customFilters).stats;
  const listCosmetics = Object.values(settings.filterLists)
    .filter(list => list.enabled && list.kind === LIST_KIND.REMOTE)
    .reduce((sum, list) => sum + (list.stats?.cosmetic ?? 0), 0);
  const builtinCosmetics = builtinActive ? parseFilterList(BUILTIN_COSMETIC_FILTERS).stats.cosmetic : 0;

  return {
    enabled: settings.enabled,
    autoUpdate: settings.autoUpdate,
    allowlistedSites: settings.allowlistedSites,
    customFilters: settings.customFilters,
    customStats,
    filterLists: Object.values(settings.filterLists),
    updating: getActiveUpdates(),
    ruleReport: runtime.ruleReport,
    lastSyncError: runtime.lastSyncError,
    observedBlockedCount: runtime.observedBlockedCount + pendingBlocked,
    limits: getRuleLimits(),
    staticRuleCount: builtinActive ? staticRuleCount : 0,
    cosmeticFilterCount: settings.enabled ? builtinCosmetics + customStats.cosmetic + listCosmetics : 0,
    isDevelopmentBuild: !("update_url" in chrome.runtime.getManifest())
  };
}

async function setEnabled(value) {
  const enabled = requireBoolean(value, "enabled");
  await updateSettings(() => ({ enabled }));
  await queueSync();
  return { enabled };
}

async function setSiteAllowed(domainInput, allowedInput) {
  const domain = normalizeDomain(domainInput);
  if (!domain) throw new Error("Invalid domain");
  const allowed = requireBoolean(allowedInput, "allowed");
  const settings = await updateSettings(current => {
    const others = current.allowlistedSites.filter(site => site !== domain);
    if (allowed && others.length >= LIMITS.allowlistSize) throw new Error("The allowlist is full");
    return { allowlistedSites: allowed ? [...others, domain].sort() : others };
  });
  await queueSync();
  return { allowlistedSites: settings.allowlistedSites };
}

async function setAutoUpdate(value) {
  const autoUpdate = requireBoolean(value, "autoUpdate");
  await updateSettings(() => ({ autoUpdate }));
  return { autoUpdate };
}

async function setCustomFilters(text) {
  if (typeof text !== "string") throw new Error("Custom filters must be text");
  if (text.length > LIMITS.customFiltersLength) throw new Error("Custom filters exceed the size limit");
  const parsed = parseFilterList(text);
  const regex = await filterSupportedRegexRules(parsed.network);
  await queueSync({ customFilters: text }); // stored only if Chrome accepts the rules
  await bumpCosmeticRevision();
  return {
    stats: { ...parsed.stats, network: regex.accepted.length, rejected: parsed.stats.rejected + regex.rejected.length },
    rejected: [...parsed.rejected, ...regex.rejected]
  };
}

async function getListDetails(listId) {
  const data = await getListData(listId);
  return { rejected: data?.rejected ?? [], stats: data?.stats ?? null };
}

async function importSettings(data) {
  const previous = await getSettings();
  const defaults = createDefaultSettings();
  // Keep the downloaded state (stats, version, update time) of the default lists; only their on/off flag is imported.
  const currentDefaults = Object.fromEntries(Object.keys(defaults.filterLists).map(id => [id, previous.filterLists[id]]));
  const { settings, warnings } = parseImport(
    data, { ...defaults, filterLists: currentDefaults }, { createId: createListId }
  );
  await updateSettings(() => settings);
  const removed = Object.keys(previous.filterLists).filter(id => !settings.filterLists[id]);
  await Promise.all(removed.map(removeListData));
  try {
    await queueSync();
  } finally {
    await bumpCosmeticRevision();
  }
  updateAllLists({ onlyMissing: true }).catch(logError("Downloading imported lists failed"));
  return { warnings };
}

async function resetSettings() {
  getActiveUpdates().forEach(cancelUpdate);
  await chrome.storage.local.clear();
  pendingBlocked = 0;
  await initialize();
  return {};
}

async function resetStats() {
  pendingBlocked = 0;
  await chrome.storage.local.set({ observedBlockedCount: 0 });
  return {};
}

// ---------------------------------------------------------------------------
// Message routing. Content scripts may only read cosmetic data; everything
// that changes settings must come from the extension's own pages.

const UI_HANDLERS = Object.freeze({
  GET_STATE: () => getUiState(),
  GET_TAB_STATS: message => getTabStats(message.tabId),
  SET_ENABLED: message => setEnabled(message.enabled),
  SET_SITE_ALLOWED: message => setSiteAllowed(message.domain, message.allowed),
  SET_AUTO_UPDATE: message => setAutoUpdate(message.enabled),
  SET_CUSTOM_FILTERS: message => setCustomFilters(message.text),
  LIST_ADD: message => addList(message),
  LIST_REMOVE: message => removeList(requireString(message.id, "id")),
  LIST_SET_ENABLED: message => setListEnabled(requireString(message.id, "id"), requireBoolean(message.enabled, "enabled")),
  LIST_UPDATE: message => (message.id ? updateList(requireString(message.id, "id")).then(stats => ({ stats })) : updateAllLists()),
  LIST_CANCEL: message => ({ cancelled: cancelUpdate(requireString(message.id, "id")) }),
  LIST_DETAILS: message => getListDetails(requireString(message.id, "id")),
  EXPORT_SETTINGS: () => getSettings().then(settings => buildExport(settings)),
  IMPORT_SETTINGS: message => importSettings(message.data),
  RESET_SETTINGS: () => resetSettings(),
  RESET_STATS: () => resetStats()
});

const CONTENT_HANDLERS = Object.freeze({
  GET_COSMETICS: (_message, sender) => getCosmeticsForFrame(sender),
  QUERY_GENERIC: (message, sender) => queryGenericSelectors(message.tokens, sender)
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || typeof message?.type !== "string") return false;
  const fromExtensionPage = typeof sender.url === "string" && sender.url.startsWith(EXTENSION_ORIGIN);
  const handlers = fromExtensionPage ? UI_HANDLERS : CONTENT_HANDLERS;
  const handler = Object.hasOwn(handlers, message.type) ? handlers[message.type] : null;
  if (!handler) {
    sendResponse({ ok: false, error: "Unknown or unauthorized message" });
    return false;
  }
  Promise.resolve()
    .then(() => handler(message, sender))
    .then(
      data => sendResponse({ ok: true, data: data ?? {} }),
      error => sendResponse({ ok: false, error: error?.message ?? String(error) })
    );
  return true; // keep the channel open for the async response
});
