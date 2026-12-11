/**
 * Applies the combined protection state to Chrome's declarativeNetRequest engine.
 *
 * Every sync rebuilds the full dynamic ruleset and swaps it in with a single
 * updateDynamicRules() call. Chrome applies that call atomically: if any rule
 * is rejected, nothing changes and the previous working rules stay active.
 * Pending changes (a freshly downloaded list, new custom filters) are only
 * persisted after the browser has accepted them.
 */
import { parseFilterList } from "./filter-parser.js";
import { assembleDynamicRules, buildAllowlistRules, findRuleRange } from "./rule-compiler.js";
import {
  BUILTIN_LIST_ID, LIST_KIND, STATIC_RULESET_ID, getListData, getSettings, setListData, updateSettings
} from "./settings-store.js";

const DNR = chrome.declarativeNetRequest;
const FALLBACK_MAX_DYNAMIC_RULES = 5_000;
const FALLBACK_MAX_REGEX_RULES = 1_000;
export const CUSTOM_SOURCE_ID = "custom";

let syncQueue = Promise.resolve();

export function getRuleLimits() {
  return {
    maxRules:
      DNR.MAX_NUMBER_OF_DYNAMIC_RULES ?? DNR.MAX_NUMBER_OF_DYNAMIC_AND_SESSION_RULES ?? FALLBACK_MAX_DYNAMIC_RULES,
    maxRegexRules: DNR.MAX_NUMBER_OF_REGEX_RULES ?? FALLBACK_MAX_REGEX_RULES
  };
}

/**
 * Queues a sync so concurrent changes never interleave.
 * @param {{customFilters?: string, list?: {id: string, data: object}}} [pending]
 */
export function queueSync(pending = {}) {
  const run = () => syncNetworkRules(pending);
  const result = syncQueue.then(run, run);
  syncQueue = result.catch(() => undefined); // keep the queue alive; the caller sees the error
  return result;
}

/** Drops regex rules that Chrome's RE2 engine would refuse, so one bad rule cannot fail a whole import. */
export async function filterSupportedRegexRules(rules) {
  const plain = rules.filter(rule => !rule.condition.regexFilter);
  const regexRules = rules.filter(rule => rule.condition.regexFilter);
  const checks = await Promise.all(
    regexRules.map(async rule => ({
      rule,
      result: await DNR.isRegexSupported({
        regex: rule.condition.regexFilter,
        isCaseSensitive: Boolean(rule.condition.isUrlFilterCaseSensitive)
      })
    }))
  );
  return {
    accepted: [...plain, ...checks.filter(check => check.result.isSupported).map(check => check.rule)],
    rejected: checks
      .filter(check => !check.result.isSupported)
      .map(check => ({
        line: null,
        source: `/${check.rule.condition.regexFilter}/`,
        category: "unsupported-regex",
        reason: `Chrome rejected this regular expression (${check.result.reason ?? "unknown reason"})`
      }))
  };
}

async function syncNetworkRules(pending) {
  try {
    const settings = await getSettings();
    const customFilters = pending.customFilters ?? settings.customFilters;
    const limits = getRuleLimits();
    const sources = settings.enabled ? await collectSources(settings, customFilters, pending.list) : [];
    const allowlistRules = settings.enabled ? buildAllowlistRules(settings.allowlistedSites) : [];
    const assembled = assembleDynamicRules({ allowlistRules, sources, ...limits });

    await applyDynamicRules(assembled);
    // Persist ranges immediately so rule-ID attribution always matches the installed rules.
    await chrome.storage.local.set({ ruleRanges: assembled.ranges });
    await commitPending(pending);
    await applyStaticRuleset(settings);

    const ruleReport = {
      appliedAt: Date.now(),
      enabled: settings.enabled,
      dynamicRules: assembled.rules.length,
      regexRules: assembled.regexCount,
      limits,
      bySource: assembled.report
    };
    await chrome.storage.local.set({ ruleReport, lastSyncError: null });
    return ruleReport;
  } catch (error) {
    await chrome.storage.local.set({ lastSyncError: { message: error.message, at: Date.now() } });
    throw error;
  }
}

async function collectSources(settings, customFilters, pendingList) {
  const sources = [];
  const custom = parseFilterList(customFilters).network;
  if (custom.length > 0) {
    const { accepted } = await filterSupportedRegexRules(custom);
    sources.push({ id: CUSTOM_SOURCE_ID, rules: accepted });
  }
  for (const list of Object.values(settings.filterLists)) {
    if (!list.enabled || list.kind !== LIST_KIND.REMOTE) continue;
    const data = pendingList?.id === list.id ? pendingList.data : await getListData(list.id);
    if (data?.network?.length) sources.push({ id: list.id, rules: data.network });
  }
  return sources;
}

async function applyDynamicRules({ rules, ranges }) {
  const existing = await DNR.getDynamicRules();
  try {
    await DNR.updateDynamicRules({ removeRuleIds: existing.map(rule => rule.id), addRules: rules });
  } catch (error) {
    const match = /\bid\s*(\d+)/i.exec(error.message);
    const range = match ? findRuleRange(ranges, Number(match[1])) : null;
    throw new Error(range ? `${error.message} (from "${range.source}")` : error.message);
  }
}

async function applyStaticRuleset(settings) {
  const shouldEnable = settings.enabled && settings.filterLists[BUILTIN_LIST_ID]?.enabled !== false;
  const enabled = await DNR.getEnabledRulesets();
  if (enabled.includes(STATIC_RULESET_ID) === shouldEnable) return;
  await DNR.updateEnabledRulesets(
    shouldEnable ? { enableRulesetIds: [STATIC_RULESET_ID] } : { disableRulesetIds: [STATIC_RULESET_ID] }
  );
}

async function commitPending(pending) {
  if (pending.list) {
    // Re-read so a list removed during the download does not leave orphaned data behind.
    const { filterLists } = await getSettings();
    if (filterLists[pending.list.id]) await setListData(pending.list.id, pending.list.data);
  }
  if (typeof pending.customFilters === "string") {
    await updateSettings(() => ({ customFilters: pending.customFilters }));
  }
}
