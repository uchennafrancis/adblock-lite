/**
 * Indexes cosmetic (element-hiding) filters so each page only receives the
 * selectors relevant to it:
 *
 *  - domain-specific selectors are looked up by the page hostname and its parents;
 *  - generic complex selectors (e.g. a[href^="…"]) are sent to every page;
 *  - generic simple selectors (.class / #id) are sent only after the content
 *    script reports that a matching class or id actually exists in the page.
 */
import { hostnameCandidates } from "./domain-utils.js";

export const SIMPLE_SELECTOR_PATTERN = /^[.#][A-Za-z_-][\w-]*$/;

/** @param {{hide?: object[], unhide?: object[], pageExceptions?: object[]}[]} sources */
export function compileCosmeticIndex(sources) {
  const index = {
    specific: new Map(),
    genericSimple: new Map(),
    genericComplex: [],
    unhideGeneric: new Set(),
    unhideSpecific: new Map(),
    elemhide: new Set(),
    generichide: new Set(),
    size: 0
  };
  for (const source of sources) {
    for (const entry of source.hide ?? []) addHide(index, entry);
    for (const entry of source.unhide ?? []) addUnhide(index, entry);
    for (const exception of source.pageExceptions ?? []) {
      (exception.type === "elemhide" ? index.elemhide : index.generichide).add(exception.domain);
    }
  }
  return index;
}

/** Selectors to apply immediately when a page loads. */
export function getPageCosmetics(index, hostname) {
  const candidates = hostnameCandidates(hostname);
  if (candidates.some(domain => index.elemhide.has(domain))) {
    return { disabled: true, generic: false, selectors: [] };
  }
  const allowGeneric = !candidates.some(domain => index.generichide.has(domain));
  const selected = new Set();

  for (const domain of candidates) {
    for (const entry of index.specific.get(domain) ?? []) {
      if (isApplicable(index, entry, candidates)) selected.add(entry.selector);
    }
  }
  if (allowGeneric) {
    for (const entry of index.genericComplex) {
      if (isApplicable(index, entry, candidates)) selected.add(entry.selector);
    }
  }
  return {
    disabled: false,
    generic: allowGeneric && index.genericSimple.size > 0,
    selectors: [...selected]
  };
}

/** Generic simple selectors for the class/id tokens found in a page. */
export function getGenericSelectorsForTokens(index, hostname, tokens) {
  const candidates = hostnameCandidates(hostname);
  const blocked = candidates.some(domain => index.elemhide.has(domain) || index.generichide.has(domain));
  if (blocked) return [];

  const selected = new Set();
  for (const token of tokens) {
    for (const entry of index.genericSimple.get(token) ?? []) {
      if (isApplicable(index, entry, candidates)) selected.add(entry.selector);
    }
  }
  return [...selected];
}

function addHide(index, { selector, include = [], exclude = [] }) {
  const entry = { selector, exclude };
  if (include.length > 0) {
    for (const domain of include) pushToMap(index.specific, domain, entry);
  } else if (SIMPLE_SELECTOR_PATTERN.test(selector)) {
    pushToMap(index.genericSimple, selector, entry);
  } else {
    index.genericComplex.push(entry);
  }
  index.size += 1;
}

function addUnhide(index, { selector, include = [] }) {
  if (include.length === 0) {
    index.unhideGeneric.add(selector);
    return;
  }
  for (const domain of include) {
    const selectors = index.unhideSpecific.get(domain) ?? new Set();
    selectors.add(selector);
    index.unhideSpecific.set(domain, selectors);
  }
}

function isApplicable(index, entry, candidates) {
  if (entry.exclude.some(domain => candidates.includes(domain))) return false;
  if (index.unhideGeneric.has(entry.selector)) return false;
  return !candidates.some(domain => index.unhideSpecific.get(domain)?.has(entry.selector));
}

function pushToMap(map, key, value) {
  const bucket = map.get(key);
  if (bucket) bucket.push(value);
  else map.set(key, [value]);
}
