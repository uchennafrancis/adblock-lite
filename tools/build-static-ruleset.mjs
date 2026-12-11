// Converts a downloaded filter list into a packaged static ruleset (rules/<name>.json).
// Static rulesets do not use the dynamic-rule quota. Domain-only filters are merged
// so lists such as EasyList fit in one ruleset. Regex rules are skipped because they
// cannot be validated by Chrome outside the browser.
//
// Usage: node tools/build-static-ruleset.mjs <filter-list.txt> <rules/output.json>
import { readFile, writeFile } from "node:fs/promises";
import { parseFilterList } from "../src/filter-parser.js";
import { mergeDomainRules } from "../src/rule-compiler.js";

const MAX_STATIC_RULES = 30_000;
const isAllow = rule => rule.action.type !== "block";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("Usage: node tools/build-static-ruleset.mjs <filter-list.txt> <rules/output.json>");
  process.exit(1);
}

const parsed = parseFilterList(await readFile(input, "utf8"));
const plain = parsed.network.filter(rule => !rule.condition.regexFilter);
const merged = mergeDomainRules([...plain.filter(isAllow), ...plain.filter(rule => !isAllow(rule))]);
const rules = merged.slice(0, MAX_STATIC_RULES).map(({ rule }, index) => ({ id: index + 1, ...rule }));
const droppedFilters = merged.slice(MAX_STATIC_RULES).reduce((sum, { filterCount }) => sum + filterCount, 0);

await writeFile(output, `${JSON.stringify(rules)}\n`, "utf8");

console.log(`Wrote ${rules.length} rules (${plain.length - droppedFilters} filters) to ${output}`);
console.log(`  skipped regex rules:   ${parsed.network.length - plain.length}`);
console.log(`  filters over the ${MAX_STATIC_RULES}-rule cap: ${droppedFilters}`);
console.log(`  unsupported filters:   ${parsed.stats.rejected}`);
console.log(`  cosmetic filters (not included; import the list in the extension for these): ${parsed.stats.cosmetic}`);
console.log("Add the file to manifest.json → declarative_net_request.rule_resources to package it.");
