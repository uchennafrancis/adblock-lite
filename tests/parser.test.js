import test from "node:test";
import assert from "node:assert/strict";
import { CATEGORY, PRIORITY, parseFilterLine, parseFilterList } from "../src/filter-parser.js";

const condition = line => parseFilterLine(line).rule.condition;

function assertRejected(line, category) {
  const result = parseFilterLine(line);
  assert.equal(result.supported, false, `${line} should be rejected`);
  assert.equal(result.category, category, `${line} category`);
  assert.equal(result.rule, null);
  assert.ok(result.warnings[0], "a reason is recorded");
}

test("ignores blank lines, comments and list headers", () => {
  for (const line of ["", "   ", "! Example filter list", "[Adblock Plus 2.0]", "# hosts comment", null]) {
    assert.equal(parseFilterLine(line).category, CATEGORY.COMMENT);
  }
});

test("converts a network blocking filter", () => {
  const result = parseFilterLine("||ads.example^");
  assert.equal(result.supported, true);
  assert.equal(result.category, CATEGORY.NETWORK);
  assert.deepEqual(result.rule, {
    priority: PRIORITY.BLOCK,
    action: { type: "block" },
    condition: { urlFilter: "||ads.example^", isUrlFilterCaseSensitive: false }
  });
});

test("converts a network exception to a higher-priority allow rule", () => {
  const result = parseFilterLine("@@||cdn.example^");
  assert.equal(result.category, CATEGORY.NETWORK_EXCEPTION);
  assert.equal(result.rule.action.type, "allow");
  assert.equal(result.rule.priority, PRIORITY.ALLOW);
  assert.ok(PRIORITY.ALLOW > PRIORITY.BLOCK);
});

test("maps resource-type options and aliases", () => {
  assert.deepEqual(condition("||ads.example^$script,image,stylesheet").resourceTypes, ["image", "script", "stylesheet"]);
  assert.deepEqual(condition("||ads.example^$xhr,subdocument").resourceTypes, ["sub_frame", "xmlhttprequest"]);
});

test("excluded resource types keep top-level documents excluded", () => {
  assert.deepEqual(condition("||ads.example^$~script").excludedResourceTypes, ["main_frame", "script"]);
});

test("rejects resource types that cancel each other out", () => {
  assertRejected("||ads.example^$script,~script", CATEGORY.INVALID);
});

test("maps first-party and third-party options", () => {
  assert.equal(condition("||ads.example^$third-party").domainType, "thirdParty");
  assert.equal(condition("||ads.example^$~third-party").domainType, "firstParty");
  assert.equal(condition("||ads.example^$1p").domainType, "firstParty");
  assertRejected("||ads.example^$third-party,first-party", CATEGORY.INVALID);
});

test("maps domain restrictions to initiator domains", () => {
  const result = condition("||ads.example^$domain=site.example|~sub.site.example");
  assert.deepEqual(result.initiatorDomains, ["site.example"]);
  assert.deepEqual(result.excludedInitiatorDomains, ["sub.site.example"]);
});

test("maps $to and $method options", () => {
  const result = condition("/track$to=tracker.example|~ok.tracker.example,method=post|~get");
  assert.deepEqual(result.requestDomains, ["tracker.example"]);
  assert.deepEqual(result.excludedRequestDomains, ["ok.tracker.example"]);
  assert.deepEqual(result.requestMethods, ["post"]);
  assert.deepEqual(result.excludedRequestMethods, ["get"]);
  assertRejected("||ads.example^$method=fetch", CATEGORY.INVALID);
});

test("rejects wildcard entity domains instead of guessing", () => {
  assertRejected("||ads.example^$domain=example.*", CATEGORY.NETWORK);
  assertRejected("example.*##.ad", CATEGORY.COSMETIC);
});

test("supports match-case and important", () => {
  assert.equal(condition("||ads.example/Banner^$match-case").isUrlFilterCaseSensitive, true);
  assert.equal(parseFilterLine("||ads.example^$important").rule.priority, PRIORITY.IMPORTANT_BLOCK);
  assert.equal(parseFilterLine("@@||ads.example^$important").rule.priority, PRIORITY.IMPORTANT_ALLOW);
});

test("converts document exceptions to allowAllRequests", () => {
  const result = parseFilterLine("@@||site.example^$document");
  assert.equal(result.rule.action.type, "allowAllRequests");
  assert.equal(result.rule.priority, PRIORITY.DOCUMENT_ALLOW);
  assert.deepEqual(result.rule.condition.resourceTypes, ["main_frame", "sub_frame"]);
});

test("does not block whole documents", () => {
  assertRejected("||site.example^$document", CATEGORY.NETWORK);
});

test("converts generichide and elemhide exceptions for the cosmetic engine", () => {
  const generic = parseFilterLine("@@||site.example^$generichide");
  assert.equal(generic.category, CATEGORY.PAGE_EXCEPTION);
  assert.deepEqual(generic.cosmetic, { type: "generichide", domain: "site.example" });
  assert.equal(generic.rule, null);
  assert.deepEqual(parseFilterLine("@@||site.example^$elemhide").cosmetic, { type: "elemhide", domain: "site.example" });
  assertRejected("||site.example^$generichide", CATEGORY.INVALID);
  assertRejected("@@||site.example/path$generichide", CATEGORY.PAGE_EXCEPTION);
});

test("reports generic-block, redirect, CSP and unknown options as unsupported", () => {
  assertRejected("@@||site.example^$genericblock", CATEGORY.UNSUPPORTED_OPTION);
  assertRejected("||ads.example/ad.js$script,redirect=noopjs", CATEGORY.REDIRECT);
  assertRejected("||site.example^$csp=script-src 'none'", CATEGORY.HEADER);
  assertRejected("||site.example^$popup", CATEGORY.UNSUPPORTED_OPTION);
  assertRejected("||ads.example^$frobnicate", CATEGORY.UNSUPPORTED_OPTION);
});

test("never widens an unsupported filter into a broader rule", () => {
  for (const line of ["||ads.example^$popup", "||ads.example^$redirect=noopjs", "||ads.example^$all"]) {
    assert.equal(parseFilterLine(line).rule, null);
  }
});

test("converts regular-expression filters", () => {
  assert.equal(condition("/banner\\d+\\.gif/").regexFilter, "banner\\d+\\.gif");
  const withOptions = condition("/ads$/$script");
  assert.equal(withOptions.regexFilter, "ads$");
  assert.deepEqual(withOptions.resourceTypes, ["script"]);
});

test("rejects regex features RE2 cannot run and malformed regexes", () => {
  assertRejected("/ad(?=s)/", CATEGORY.NETWORK);
  assertRejected("/(a)\\1/", CATEGORY.NETWORK);
  assertRejected("/ad[/", CATEGORY.INVALID);
});

test("refuses overly broad filters", () => {
  assertRejected("*", CATEGORY.INVALID);
  assertRejected("$script", CATEGORY.INVALID);
  assertRejected("@@", CATEGORY.INVALID);
  assertRejected("ads$", CATEGORY.INVALID);
  const scoped = parseFilterLine("$script,domain=site.example");
  assert.equal(scoped.supported, true);
  assert.equal(scoped.rule.condition.urlFilter, undefined);
});

test("rejects patterns declarativeNetRequest cannot express", () => {
  assertRejected("||*ads.example^", CATEGORY.NETWORK);
  assertRejected("ads|example", CATEGORY.NETWORK);
  assertRejected("||rèklama.example^", CATEGORY.NETWORK);
  assertRejected("ads example", CATEGORY.INVALID);
});

test("parses cosmetic hiding filters", () => {
  assert.deepEqual(parseFilterLine("##.ad-banner").cosmetic, {
    type: "hide", selector: ".ad-banner", include: [], exclude: []
  });
  assert.deepEqual(parseFilterLine("site.example,~sub.site.example##.promo").cosmetic, {
    type: "hide", selector: ".promo", include: ["site.example"], exclude: ["sub.site.example"]
  });
  assert.equal(parseFilterLine("###sidebar-ad").cosmetic.selector, "#sidebar-ad");
});

test("parses cosmetic exceptions", () => {
  const result = parseFilterLine("site.example#@#.ad-banner");
  assert.equal(result.category, CATEGORY.COSMETIC_EXCEPTION);
  assert.deepEqual(result.cosmetic, { type: "unhide", selector: ".ad-banner", include: ["site.example"], exclude: [] });
});

test("accepts native :has() but rejects procedural selectors", () => {
  assert.equal(parseFilterLine("site.example##div:has(> .sponsor)").supported, true);
  assertRejected("site.example#?#div:has(.sponsor)", CATEGORY.EXTENDED_COSMETIC);
  assertRejected("example.com##div:has-text(Sponsored)", CATEGORY.EXTENDED_COSMETIC);
  assertRejected("example.com##div:-abp-contains(Ad)", CATEGORY.EXTENDED_COSMETIC);
  assertRejected("example.com##.ad:style(opacity: 0)", CATEGORY.EXTENDED_COSMETIC);
});

test("never executes snippets, scriptlets or HTML filters", () => {
  assertRejected("site.example#$#log hello", CATEGORY.SNIPPET);
  assertRejected("site.example##+js(set-constant, x, 1)", CATEGORY.SCRIPTLET);
  assertRejected("site.example#%#window.x = 1", CATEGORY.SCRIPTLET);
  assertRejected("site.example##^script:has-text(ad)", CATEGORY.HTML_FILTER);
  assertRejected("site.example$$script[data-ad]", CATEGORY.HTML_FILTER);
});

test("rejects selectors that could escape the stylesheet rule", () => {
  assertRejected("##.ad { display: block }", CATEGORY.INVALID);
  assertRejected("##.ad /* comment */", CATEGORY.INVALID);
  assertRejected("##", CATEGORY.INVALID);
});

test("converts hosts-file entries and ignores reserved hosts", () => {
  assert.equal(condition("0.0.0.0 tracker.example").urlFilter, "||tracker.example^");
  assert.equal(condition("127.0.0.1 ads.example # comment").urlFilter, "||ads.example^");
  assert.equal(parseFilterLine("127.0.0.1 localhost").category, CATEGORY.COMMENT);
});

test("does not mistake URLs containing # for cosmetic filters", () => {
  const result = parseFilterLine("||ads.example/#banner##");
  assert.equal(result.category, CATEGORY.NETWORK);
});

test("parseFilterList reports totals, duplicates, metadata and rejections", () => {
  const text = [
    "[Adblock Plus 2.0]",
    "! Title: Sample list",
    "! Version: 202610190000",
    "||ads.example^",
    "||ads.example^",
    "@@||cdn.example^",
    "##.ad-banner",
    "site.example#@#.ad-banner",
    "@@||site.example^$generichide",
    "example.com#?#div:has-text(Ad)",
    "||ads.example^$redirect=noopjs",
    ""
  ].join("\r\n");

  const result = parseFilterList(text);
  assert.deepEqual(result.meta, { title: "Sample list", version: "202610190000" });
  assert.equal(result.network.length, 2);
  assert.equal(result.cosmetic.hide.length, 1);
  assert.equal(result.cosmetic.unhide.length, 1);
  assert.equal(result.cosmetic.pageExceptions.length, 1);
  assert.equal(result.stats.duplicates, 1);
  assert.equal(result.stats.rejected, 2);
  assert.equal(result.stats.ignored, 4);
  assert.deepEqual(result.stats.rejectedByCategory, { [CATEGORY.EXTENDED_COSMETIC]: 1, [CATEGORY.REDIRECT]: 1 });
  assert.equal(result.rejected[0].line, 10);
  assert.match(result.rejected[0].reason, /extended/);
});

test("parseFilterList caps stored rejection samples but counts every rejection", () => {
  const text = Array.from({ length: 10 }, (_, i) => `site${i}.example#?#div:has-text(x)`).join("\n");
  const result = parseFilterList(text, { maxRejectedSamples: 3 });
  assert.equal(result.rejected.length, 3);
  assert.equal(result.stats.rejected, 10);
});

test("parseFilterList rejects non-string input", () => {
  assert.throws(() => parseFilterList(null), TypeError);
});
