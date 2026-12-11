import test from "node:test";
import assert from "node:assert/strict";
import { compileCosmeticIndex, getGenericSelectorsForTokens, getPageCosmetics } from "../src/cosmetic-engine.js";
import { parseFilterList } from "../src/filter-parser.js";

const indexFor = lines => compileCosmeticIndex([parseFilterList(lines.join("\n")).cosmetic]);

test("applies domain-specific selectors to the domain and its subdomains only", () => {
  const index = indexFor(["site.example##.promo"]);
  assert.deepEqual(getPageCosmetics(index, "www.site.example").selectors, [".promo"]);
  assert.deepEqual(getPageCosmetics(index, "other.example").selectors, []);
});

test("respects domain exclusions", () => {
  const index = indexFor(["site.example,~shop.site.example##.promo", "~safe.example##div[data-ad]"]);
  assert.deepEqual(getPageCosmetics(index, "shop.site.example").selectors, ["div[data-ad]"], ".promo is excluded here");
  assert.deepEqual(getPageCosmetics(index, "www.site.example").selectors, [".promo", "div[data-ad]"]);
  assert.deepEqual(getPageCosmetics(index, "safe.example").selectors, []);
  assert.deepEqual(getPageCosmetics(index, "news.example").selectors, ["div[data-ad]"]);
});

test("sends generic complex selectors immediately and simple ones only for present tokens", () => {
  const index = indexFor(["##a[href^='https://ads.']", "##.ad-banner", "###sponsor"]);
  const page = getPageCosmetics(index, "news.example");
  assert.deepEqual(page.selectors, ["a[href^='https://ads.']"]);
  assert.equal(page.generic, true);
  assert.deepEqual(getGenericSelectorsForTokens(index, "news.example", [".ad-banner", ".article"]), [".ad-banner"]);
  assert.deepEqual(getGenericSelectorsForTokens(index, "news.example", ["#sponsor"]), ["#sponsor"]);
});

test("honours generic and domain-specific cosmetic exceptions", () => {
  const index = indexFor(["##.ad-banner", "##.promo", "#@#.promo", "site.example#@#.ad-banner"]);
  assert.deepEqual(getGenericSelectorsForTokens(index, "site.example", [".ad-banner", ".promo"]), []);
  assert.deepEqual(getGenericSelectorsForTokens(index, "other.example", [".ad-banner", ".promo"]), [".ad-banner"]);
});

test("generichide disables generic selectors but keeps specific ones", () => {
  const index = indexFor(["##.ad-banner", "##div[data-ad]", "site.example##.promo", "@@||site.example^$generichide"]);
  const page = getPageCosmetics(index, "site.example");
  assert.deepEqual(page.selectors, [".promo"]);
  assert.equal(page.generic, false);
  assert.deepEqual(getGenericSelectorsForTokens(index, "site.example", [".ad-banner"]), []);
});

test("elemhide disables all cosmetic filtering on a site", () => {
  const index = indexFor(["site.example##.promo", "##div[data-ad]", "@@||site.example^$elemhide"]);
  const page = getPageCosmetics(index, "www.site.example");
  assert.equal(page.disabled, true);
  assert.deepEqual(page.selectors, []);
});

test("merges and de-duplicates selectors from several sources", () => {
  const index = compileCosmeticIndex([
    parseFilterList("##div[data-ad]").cosmetic,
    parseFilterList("##div[data-ad]\nsite.example##div[data-ad]").cosmetic
  ]);
  assert.deepEqual(getPageCosmetics(index, "site.example").selectors, ["div[data-ad]"]);
});
