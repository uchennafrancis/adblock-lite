/**
 * Assembles the dynamic declarativeNetRequest ruleset from every rule source.
 *
 * ID scheme: IDs are allocated contiguously per (source, kind) group and the
 * resulting ranges are stored, so any matched rule ID can be traced back to
 * the list it came from and whether it blocks or allows. Because the whole
 * dynamic ruleset is rebuilt on every sync, IDs from different sources can
 * never collide or overwrite each other.
 */
import { normalizeDomain } from "./domain-utils.js";

export const USER_ALLOWLIST_PRIORITY = 1000;
export const ALLOWLIST_SOURCE_ID = "user-allowlist";

export const RULE_KIND = Object.freeze({
  ALLOWLIST: "allowlist",
  ALLOW: "allow",
  BLOCK: "block"
});

const ALLOW_ACTIONS = new Set(["allow", "allowAllRequests"]);

// "||ads.example^" and nothing else. A numeric last label (an IP address or part of one) is
// excluded because requestDomains has no subdomain-style matching for those.
const DOMAIN_ONLY_FILTER = /^\|\|((?:[a-z0-9-]+\.)*(?![0-9]+\^)[a-z0-9-]+)\^$/;

/** One allowAllRequests rule covering every allowlisted site (and its subdomains). */
export function buildAllowlistRules(domains) {
  const valid = [...new Set(domains.map(domain => normalizeDomain(domain)).filter(Boolean))].sort();
  if (valid.length === 0) return [];
  return [
    {
      priority: USER_ALLOWLIST_PRIORITY,
      action: { type: "allowAllRequests" },
      condition: { requestDomains: valid, resourceTypes: ["main_frame"] }
    }
  ];
}

/**
 * @param {object} input
 * @param {object[]} input.allowlistRules rules from buildAllowlistRules()
 * @param {{id: string, rules: object[]}[]} input.sources rule sources in priority order
 * @param {number} input.maxRules dynamic-rule quota
 * @param {number} input.maxRegexRules regex-rule quota
 */
export function assembleDynamicRules({ allowlistRules = [], sources = [], maxRules, maxRegexRules }) {
  const state = { nextId: 1, rules: [], ranges: [], seen: new Set(), regexCount: 0 };
  const limits = { maxRules, maxRegexRules };
  const report = {};

  report[ALLOWLIST_SOURCE_ID] = addGroup(state, limits, ALLOWLIST_SOURCE_ID, RULE_KIND.ALLOWLIST, allowlistRules);

  for (const source of sources) {
    // Exceptions first: if the quota runs out, dropping blocks is safer than dropping exceptions.
    const allows = source.rules.filter(isAllowRule);
    const blocks = source.rules.filter(rule => !isAllowRule(rule));
    report[source.id] = mergeCounts(
      addGroup(state, limits, source.id, RULE_KIND.ALLOW, allows),
      addGroup(state, limits, source.id, RULE_KIND.BLOCK, blocks)
    );
  }

  return { rules: state.rules, ranges: state.ranges, report, regexCount: state.regexCount };
}

/**
 * Packs domain-only filters ("||ads.example^") that share every other condition into one
 * requestDomains rule. It matches the same hosts and subdomains, but uses one quota slot
 * instead of one per domain. All other rules are passed through unchanged.
 *
 * @param {object[]} rules
 * @returns {{rule: object, filterCount: number}[]} in order of first appearance
 */
export function mergeDomainRules(rules) {
  const groups = new Map();
  rules.forEach((rule, index) => {
    const domain = getMergeableDomain(rule);
    const key = domain ? JSON.stringify([rule.priority, rule.action, conditionWithoutPattern(rule)]) : index;
    const group = groups.get(key);
    if (group) group.domains.push(domain);
    else groups.set(key, { rule, domains: [domain] });
  });
  return [...groups.values()].map(({ rule, domains }) => ({
    rule: domains.length === 1
      ? rule
      : { ...rule, condition: { ...conditionWithoutPattern(rule), requestDomains: [...new Set(domains)].sort() } },
    filterCount: domains.length
  }));
}

function getMergeableDomain({ condition }) {
  if (condition.requestDomains) return null;
  const match = DOMAIN_ONLY_FILTER.exec(condition.urlFilter ?? "");
  return match ? normalizeDomain(match[1], { requireDot: false }) : null;
}

/** Hostnames are always lowercase, so case sensitivity is irrelevant once the pattern is a domain. */
function conditionWithoutPattern({ condition }) {
  const { urlFilter: _urlFilter, isUrlFilterCaseSensitive: _caseSensitive, ...rest } = condition;
  return rest;
}

/** Finds the stored range a dynamic rule ID belongs to. */
export function findRuleRange(ranges, ruleId) {
  return ranges.find(range => ruleId >= range.start && ruleId <= range.end) ?? null;
}

function isAllowRule(rule) {
  return ALLOW_ACTIONS.has(rule.action?.type);
}

/** Counts are in filters, not rules: one merged rule can carry thousands of filters. */
function addGroup(state, limits, sourceId, kind, rules) {
  const unique = rules.filter(rule => isFirstOccurrence(state.seen, rule));
  const counts = { accepted: 0, duplicates: rules.length - unique.length, deferred: 0, regexDeferred: 0 };
  const start = state.nextId;

  for (const { rule, filterCount } of mergeDomainRules(unique)) {
    if (state.rules.length >= limits.maxRules) {
      counts.deferred += filterCount;
      continue;
    }
    const isRegex = Boolean(rule.condition?.regexFilter);
    if (isRegex && state.regexCount >= limits.maxRegexRules) {
      counts.regexDeferred += 1;
      continue;
    }
    state.rules.push({ id: state.nextId, ...rule });
    state.nextId += 1;
    state.regexCount += isRegex ? 1 : 0;
    counts.accepted += filterCount;
  }

  if (state.nextId > start) state.ranges.push({ source: sourceId, kind, start, end: state.nextId - 1 });
  return counts;
}

function isFirstOccurrence(seen, rule) {
  const key = JSON.stringify([rule.priority, rule.action, rule.condition]);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

function mergeCounts(a, b) {
  return Object.fromEntries(Object.keys(a).map(key => [key, a[key] + b[key]]));
}
