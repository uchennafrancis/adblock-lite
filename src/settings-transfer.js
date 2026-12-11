// Settings export/import. Imported files are untrusted: only known keys are read and every value is validated.
import {
  LIMITS, isListCategory, isUserListId, normalizeAllowlist, normalizeListUrl, sanitizeTitle
} from "./validation.js";

export const EXPORT_FORMAT = "clearshield-settings";
export const EXPORT_VERSION = 1;

export function buildExport(settings, now = new Date()) {
  return {
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: now.toISOString(),
    enabled: settings.enabled,
    autoUpdate: settings.autoUpdate,
    allowlistedSites: [...settings.allowlistedSites],
    customFilters: settings.customFilters,
    filterLists: Object.values(settings.filterLists).map(({ id, title, url, category, enabled }) => ({
      id, title, url, category, enabled
    }))
  };
}

/**
 * @param {unknown} data parsed JSON from the user's file
 * @param {object} defaults result of createDefaultSettings()
 * @param {{createId: () => string}} deps
 * @returns {{settings: object, warnings: string[]}}
 */
export function parseImport(data, defaults, { createId }) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("The settings file must contain a JSON object");
  }
  if (data.format !== EXPORT_FORMAT) throw new Error("This file is not a ClearShield settings export");
  if (data.version !== EXPORT_VERSION) throw new Error(`Unsupported settings version: ${String(data.version)}`);
  if (typeof data.customFilters === "string" && data.customFilters.length > LIMITS.customFiltersLength) {
    throw new Error("Custom filters in the file exceed the size limit");
  }

  const warnings = [];
  const allowlist = normalizeAllowlist(Array.isArray(data.allowlistedSites) ? data.allowlistedSites : []);
  if (allowlist.invalid > 0) warnings.push(`${allowlist.invalid} invalid allowlist entries were skipped`);

  return {
    settings: {
      enabled: typeof data.enabled === "boolean" ? data.enabled : defaults.enabled,
      autoUpdate: typeof data.autoUpdate === "boolean" ? data.autoUpdate : defaults.autoUpdate,
      allowlistedSites: allowlist.domains,
      customFilters: typeof data.customFilters === "string" ? data.customFilters : "",
      filterLists: importLists(data.filterLists, defaults.filterLists, warnings, createId)
    },
    warnings
  };
}

function importLists(entries, defaultLists, warnings, createId) {
  const result = Object.fromEntries(Object.entries(defaultLists).map(([id, list]) => [id, { ...list }]));
  if (!Array.isArray(entries)) return result;

  let userCount = 0;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    if (Object.hasOwn(defaultLists, entry.id)) {
      result[entry.id] = { ...result[entry.id], enabled: entry.enabled === true };
      continue;
    }
    const url = normalizeListUrl(entry.url);
    const duplicate = Object.values(result).some(list => list.url === url);
    if (!url || duplicate || userCount >= LIMITS.userLists) {
      warnings.push(`Skipped filter list "${sanitizeTitle(entry.title, "untitled")}"`);
      continue;
    }
    const id = isUserListId(entry.id) && !result[entry.id] ? entry.id : createId();
    result[id] = {
      id,
      title: sanitizeTitle(entry.title, new URL(url).hostname),
      url,
      category: isListCategory(entry.category) ? entry.category : "other",
      homepage: null,
      kind: "remote",
      enabled: entry.enabled === true,
      lastUpdated: null, lastAttempt: null, lastError: null, version: null, stats: null
    };
    userCount += 1;
  }
  return result;
}
