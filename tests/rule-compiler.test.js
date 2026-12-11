import test from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWLIST_SOURCE_ID, RULE_KIND, USER_ALLOWLIST_PRIORITY, assembleDynamicRules, buildAllowlistRules, findRuleRange, mergeDomainRules
} from "../src/rule-compiler.js";

const block = urlFilter => ({ priority: 10, action: { type: "block" }, condition: { urlFilter } });
const allow = urlFilter => ({ priority: 20, action: { type: "allow" }, condition: { urlFilter } });
const regex = regexFilter => ({ priority: 10, action: { type: "block" }, condition: { regexFilter } });
const LIMITS = { maxRules: 100, maxRegexRules: 10 };

test("buildAllowlistRules creates one high-priority rule for valid domains", () => {
  const rules = buildAllowlistRules(["Example.com", "news.example.org", "not a domain", "example.com"]);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].priority, USER_ALLOWLIST_PRIORITY);
  assert.equal(rules[0].action.type, "allowAllRequests");
  assert.deepEqual(rules[0].condition.requestDomains, ["example.com", "news.example.org"]);
  assert.deepEqual(buildAllowlistRules([]), []);
});

test("assigns unique sequential IDs and records ranges per source and kind", () => {
  const result = assembleDynamicRules({
    allowlistRules: buildAllowlistRules(["site.example"]),
    sources: [
      { id: "custom", rules: [block("||a.example^")] },
      { id: "easylist", rules: [block("||b.example^"), allow("||c.example^")] }
    ],
    ...LIMITS
  });
  assert.deepEqual(result.rules.map(rule => rule.id), [1, 2, 3, 4]);
  assert.deepEqual(result.ranges, [
    { source: ALLOWLIST_SOURCE_ID, kind: RULE_KIND.ALLOWLIST, start: 1, end: 1 },
    { source: "custom", kind: RULE_KIND.BLOCK, start: 2, end: 2 },
    { source: "easylist", kind: RULE_KIND.ALLOW, start: 3, end: 3 },
    { source: "easylist", kind: RULE_KIND.BLOCK, start: 4, end: 4 }
  ]);
  assert.equal(findRuleRange(result.ranges, 4).source, "easylist");
  assert.equal(findRuleRange(result.ranges, 99), null);
});

test("removes duplicates across sources", () => {
  const result = assembleDynamicRules({
    sources: [
      { id: "one", rules: [block("||dup.example^")] },
      { id: "two", rules: [block("||dup.example^"), block("||other.example^")] }
    ],
    ...LIMITS
  });
  assert.equal(result.rules.length, 2);
  assert.equal(result.report.two.duplicates, 1);
  assert.equal(result.report.two.accepted, 1);
});

test("defers rules beyond the quota, keeping exceptions first", () => {
  const result = assembleDynamicRules({
    sources: [{ id: "list", rules: [block("/ad1/"), block("/ad2/"), allow("||3.example^")] }],
    maxRules: 2,
    maxRegexRules: 10
  });
  assert.equal(result.rules.length, 2);
  assert.equal(result.rules[0].action.type, "allow");
  assert.equal(result.report.list.deferred, 1);
});

test("enforces the separate regex quota", () => {
  const result = assembleDynamicRules({
    sources: [{ id: "list", rules: [regex("a+"), regex("b+"), block("||c.example^")] }],
    maxRules: 100,
    maxRegexRules: 1
  });
  assert.equal(result.regexCount, 1);
  assert.equal(result.report.list.regexDeferred, 1);
  assert.equal(result.rules.length, 2);
});

test("does not mutate source rules", () => {
  const rule = block("||a.example^");
  assembleDynamicRules({ sources: [{ id: "x", rules: [rule] }], ...LIMITS });
  assert.equal("id" in rule, false);
});

test("mergeDomainRules packs domain-only filters that share a condition into one rule", () => {
  const thirdParty = domain => ({
    priority: 10, action: { type: "block" },
    condition: { urlFilter: `||${domain}^`, isUrlFilterCaseSensitive: false, domainType: "thirdParty" }
  });
  const merged = mergeDomainRules([
    block("||a.example^"), thirdParty("b.example"), block("||c.example^"), thirdParty("d.example"), block("/banner/")
  ]);
  assert.deepEqual(merged, [
    { filterCount: 2, rule: { priority: 10, action: { type: "block" }, condition: { requestDomains: ["a.example", "c.example"] } } },
    { filterCount: 2, rule: { priority: 10, action: { type: "block" }, condition: { domainType: "thirdParty", requestDomains: ["b.example", "d.example"] } } },
    { filterCount: 1, rule: block("/banner/") }
  ]);
});

test("mergeDomainRules never merges different priorities or actions", () => {
  const important = { ...block("||b.example^"), priority: 30 };
  const rules = [block("||a.example^"), important, allow("||c.example^")];
  assert.deepEqual(mergeDomainRules(rules).map(entry => entry.rule), rules);
});

test("mergeDomainRules leaves filters alone when requestDomains would not be equivalent", () => {
  const scoped = { ...block("||a.example^"), condition: { urlFilter: "||a.example^", requestDomains: ["x.example"] } };
  const rules = [
    block("||a.example"), block("||a.example^ads"), block("||a.example/ads"), block("||a*.example^"), block("|a.example^"),
    block("||192.168^"), block("||10.0.0.1^"), block("||A.example^"), block("||-a.example^"), scoped
  ];
  assert.deepEqual(mergeDomainRules([...rules, block("||z.example^")]).slice(0, rules.length).map(entry => entry.rule), rules);
});

test("a large domain list no longer starves the list after it", () => {
  const many = prefix => Array.from({ length: 500 }, (_, index) => block(`||${prefix}${index}.example^`));
  const result = assembleDynamicRules({
    sources: [{ id: "easylist", rules: many("ad") }, { id: "easyprivacy", rules: many("track") }],
    maxRules: 10,
    maxRegexRules: 10
  });
  assert.equal(result.rules.length, 2);
  assert.equal(result.report.easylist.accepted, 500);
  assert.equal(result.report.easyprivacy.accepted, 500);
  assert.equal(result.report.easyprivacy.deferred, 0);
  assert.equal(findRuleRange(result.ranges, 2).source, "easyprivacy");
});

test("counts every filter inside a merged rule that does not fit the quota", () => {
  const result = assembleDynamicRules({
    sources: [{ id: "list", rules: [block("/ad/"), block("||a.example^"), block("||b.example^")] }],
    maxRules: 1,
    maxRegexRules: 10
  });
  assert.equal(result.report.list.accepted, 1);
  assert.equal(result.report.list.deferred, 2);
});

test("mergeDomainRules lists a domain once when filters differ only in case sensitivity", () => {
  const caseSensitive = { ...block("||a.example^"), condition: { urlFilter: "||a.example^", isUrlFilterCaseSensitive: true } };
  const [entry] = mergeDomainRules([block("||a.example^"), caseSensitive, block("||b.example^")]);
  assert.deepEqual(entry.rule.condition.requestDomains, ["a.example", "b.example"]);
  assert.equal(entry.filterCount, 3);
});
