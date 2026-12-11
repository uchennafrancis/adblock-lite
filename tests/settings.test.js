import test from "node:test";
import assert from "node:assert/strict";
import { findCoveringDomain, hostnameCandidates, isHostCovered, normalizeDomain } from "../src/domain-utils.js";
import { EXPORT_FORMAT, EXPORT_VERSION, buildExport, parseImport } from "../src/settings-transfer.js";
import { LIMITS, normalizeAllowlist, normalizeListUrl, sanitizeTitle } from "../src/validation.js";

const defaults = () => ({
  enabled: true,
  autoUpdate: true,
  allowlistedSites: [],
  customFilters: "",
  filterLists: {
    builtin: { id: "builtin", title: "Starter", url: null, category: "ads", kind: "static", enabled: true },
    easylist: { id: "easylist", title: "EasyList", url: "https://easylist.to/easylist/easylist.txt", category: "ads", kind: "remote", enabled: false }
  }
});

let idCounter = 0;
const createId = () => `user-generated-${(idCounter += 1)}`;
const exportFile = overrides => ({ format: EXPORT_FORMAT, version: EXPORT_VERSION, ...overrides });

test("normalizeDomain accepts hostnames and rejects URLs, ports and junk", () => {
  assert.equal(normalizeDomain(" Example.COM. "), "example.com");
  assert.equal(normalizeDomain("xn--bcher-kva.example"), "xn--bcher-kva.example");
  for (const value of ["https://example.com", "example.com/path", "example.com:8080", "localhost", "-bad.example", "", 42]) {
    assert.equal(normalizeDomain(value), null, String(value));
  }
  assert.equal(normalizeDomain("localhost", { requireDot: false }), "localhost");
});

test("hostname coverage includes subdomains but not lookalikes", () => {
  assert.deepEqual(hostnameCandidates("a.b.example.com"), ["a.b.example.com", "b.example.com", "example.com", "com"]);
  assert.equal(isHostCovered("www.example.com", ["example.com"]), true);
  assert.equal(isHostCovered("badexample.com", ["example.com"]), false);
  assert.equal(findCoveringDomain("news.example.com", ["other.org", "example.com"]), "example.com");
});

test("normalizeListUrl only accepts HTTPS without credentials", () => {
  assert.equal(normalizeListUrl("https://easylist.to/easylist/easylist.txt"), "https://easylist.to/easylist/easylist.txt");
  assert.equal(normalizeListUrl("http://easylist.to/list.txt"), null);
  assert.equal(normalizeListUrl("https://user:pass@example.com/list.txt"), null);
  assert.equal(normalizeListUrl("javascript:alert(1)"), null);
  assert.equal(normalizeListUrl("not a url"), null);
});

test("sanitizeTitle strips control characters and enforces a length limit", () => {
  assert.equal(sanitizeTitle("My\u0000 list\n", "x"), "My list");
  assert.equal(sanitizeTitle("   ", "fallback"), "fallback");
  assert.equal(sanitizeTitle("a".repeat(500), "x").length, LIMITS.titleLength);
});

test("normalizeAllowlist drops invalid entries and duplicates", () => {
  assert.deepEqual(normalizeAllowlist(["b.example", "A.example", "a.example", "nope"]), {
    domains: ["a.example", "b.example"], invalid: 1
  });
});

test("buildExport contains settings but no rule data", () => {
  const exported = buildExport(defaults(), new Date("2026-10-19T00:00:00Z"));
  assert.equal(exported.format, EXPORT_FORMAT);
  assert.equal(exported.exportedAt, "2026-10-19T00:00:00.000Z");
  assert.deepEqual(Object.keys(exported.filterLists[1]), ["id", "title", "url", "category", "enabled"]);
});

test("export and import round-trip", () => {
  const original = { ...defaults(), enabled: false, allowlistedSites: ["site.example"], customFilters: "||x.example^" };
  const { settings, warnings } = parseImport(JSON.parse(JSON.stringify(buildExport(original))), defaults(), { createId });
  assert.deepEqual(warnings, []);
  assert.equal(settings.enabled, false);
  assert.deepEqual(settings.allowlistedSites, ["site.example"]);
  assert.equal(settings.customFilters, "||x.example^");
});

test("parseImport rejects files that are not ClearShield exports", () => {
  assert.throws(() => parseImport(null, defaults(), { createId }), /JSON object/);
  assert.throws(() => parseImport([], defaults(), { createId }), /JSON object/);
  assert.throws(() => parseImport({ format: "other" }, defaults(), { createId }), /not a ClearShield/);
  assert.throws(() => parseImport(exportFile({ version: 99 }), defaults(), { createId }), /Unsupported/);
  assert.throws(
    () => parseImport(exportFile({ customFilters: "x".repeat(LIMITS.customFiltersLength + 1) }), defaults(), { createId }),
    /size limit/
  );
});

test("parseImport validates every field and ignores unknown keys", () => {
  const { settings, warnings } = parseImport(exportFile({
    enabled: "yes",
    allowlistedSites: ["good.example", "<script>"],
    unknownKey: "ignored",
    filterLists: [
      { id: "easylist", enabled: true, url: "https://evil.example/replaced.txt" },
      { id: "user-abc", title: "Mine", url: "https://lists.example/mine.txt", category: "privacy", enabled: true },
      { id: "user-http", title: "Plain HTTP", url: "http://lists.example/x.txt", enabled: true },
      { id: "__proto__", url: "https://lists.example/proto.txt" }
    ]
  }), defaults(), { createId });

  assert.equal(settings.enabled, true, "non-boolean falls back to the default");
  assert.equal("unknownKey" in settings, false);
  assert.deepEqual(settings.allowlistedSites, ["good.example"]);
  assert.equal(settings.filterLists.easylist.enabled, true);
  assert.equal(settings.filterLists.easylist.url, "https://easylist.to/easylist/easylist.txt", "default URLs cannot be replaced");
  assert.equal(settings.filterLists["user-abc"].category, "privacy");
  assert.equal(settings.filterLists["user-abc"].kind, "remote");
  assert.equal(Object.values(settings.filterLists).some(list => list.url?.startsWith("http:")), false);
  assert.equal(Object.hasOwn(settings.filterLists, "__proto__"), false);
  assert.equal(warnings.length, 2);
});
