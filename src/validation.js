// Input validation shared by the service worker, the options page and settings import.
import { normalizeDomain } from "./domain-utils.js";

export const LIMITS = Object.freeze({
  customFiltersLength: 100_000,
  titleLength: 120,
  allowlistSize: 5_000,
  userLists: 20,
  urlLength: 2_048,
  importFileBytes: 1_000_000
});

export const LIST_CATEGORIES = Object.freeze(["ads", "privacy", "other"]);
export const USER_LIST_PREFIX = "user-";

/** Returns a canonical HTTPS URL string, or null for anything else. */
export function normalizeListUrl(value) {
  if (typeof value !== "string" || value.length > LIMITS.urlLength) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function sanitizeTitle(value, fallback) {
  if (typeof value !== "string") return fallback;
  // eslint-disable-next-line no-control-regex
  const title = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, LIMITS.titleLength);
  return title || fallback;
}

export function isListCategory(value) {
  return LIST_CATEGORIES.includes(value);
}

export function isUserListId(value) {
  return typeof value === "string" && /^user-[a-z0-9-]{1,64}$/.test(value);
}

/** Validates allowlist entries, returning the canonical domains and how many were dropped. */
export function normalizeAllowlist(values) {
  const domains = new Set();
  let invalid = 0;
  for (const value of values) {
    const domain = normalizeDomain(value);
    if (domain && domains.size < LIMITS.allowlistSize) domains.add(domain);
    else invalid += 1;
  }
  return { domains: [...domains].sort(), invalid };
}
