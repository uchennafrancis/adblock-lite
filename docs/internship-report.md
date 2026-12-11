# Design and Implementation of a Browser Extension for Ad Blocking

> **How to use this draft.** The design and implementation sections describe the code as built. Every value marked **[MEASURE]** or **[SCREENSHOT]** must come from your own testing; do not report numbers you have not observed.

## 1. Introduction

### Background and motivation
Online advertising and third-party tracking add page weight, slow page loads, and expose browsing behaviour to companies the user never chose to deal with. Browser extensions are the main way users control this. Chrome's Manifest V3 changes how they work: extensions can no longer intercept arbitrary requests in JavaScript and must instead declare rules that the browser evaluates itself.

### Problem statement
Build an ad blocker that works within Manifest V3's declarative model. It must import community-maintained filter lists, apply them safely, and state clearly which filter syntax it cannot support.

### Aim and objectives
1. A working MV3 extension with an enable/disable switch and basic blocking (Lite).
2. Allowlists, filter-list management, custom filters, settings and statistics (Intermediate).
3. Large-list handling, quota and compatibility reporting, safe updates, privacy review and release preparation (Advanced).

### Scope and limitations
- Target: desktop Chrome 121 or newer.
- Out of scope: procedural cosmetic filters, scriptlets, redirects and header rewriting. See §6.2.

## 2. Requirements Analysis

### Functional requirements
| ID | Requirement | Implemented in |
|---|---|---|
| F1 | Block requests that match network filters | `rule-sync.js`, `rules/base-rules.json` |
| F2 | Global protection on/off that stops network and cosmetic filtering | `background.js` `setEnabled`, `content.js` storage listener |
| F3 | Per-site allowlist | `rule-compiler.js` `buildAllowlistRules` |
| F4 | Subscribe to, enable/disable, update and remove filter lists | `list-manager.js`, `options.js` |
| F5 | Hide ad elements using cosmetic filters, including dynamically added ones | `cosmetic-engine.js`, `content.js` |
| F6 | Custom filters with a per-line compatibility report | `background.js` `setCustomFilters` |
| F7 | Statistics: per-tab blocked count, rule counts | `background.js` `getTabStats`, `getUiState` |
| F8 | Import/export and reset settings | `settings-transfer.js` |
| F9 | Daily automatic updates | `chrome.alarms` in `background.js` |

### Non-functional requirements
- **Safety:** unsupported filters are rejected with a reason and never widened into broader rules. Updates are atomic.
- **Performance:** network matching is done by the browser; cosmetic selectors are delivered per host.
- **Maintainability:** pure, unit-tested modules (parser, compiler, cosmetic index, validation) are kept separate from the modules that call browser APIs.

### Security and privacy requirements
No remote code execution, no analytics, HTTPS-only list sources, validation of every external input, and least-privilege permissions (§3.5).

## 3. System Design

### 3.1 Architecture
[SCREENSHOT or diagram: popup/options → service worker → DNR engine and storage; content script ↔ service worker]

Four parts communicate through `chrome.runtime` messages that use a `{ ok, data | error }` envelope:
- the **popup and options page** (UI),
- the **service worker** (state, rule management, updates),
- the **network engine** (Chrome DNR),
- the **cosmetic engine** (content script).

Content scripts may only call read-only cosmetic messages. Messages that change settings are accepted only from the extension's own pages.

### 3.2 Manifest V3
- The background runs as a module service worker, so it holds no long-lived state. All state lives in `chrome.storage.local` and is read again when needed.
- Network blocking uses `declarativeNetRequest`: one packaged static ruleset plus dynamic rules for imported lists, custom filters and the allowlist.

### 3.3 Network and cosmetic filtering
- **Priority scheme:** block 10, exception 20, `$important` block 30, `$important` exception 35, `$document` exception 40, user allowlist 1000. The built-in static rules use priority 1, so list exceptions also override them.
- **Cosmetic delivery:** domain-specific and complex generic selectors are sent at page load. Simple generic selectors are sent per class/id token, after a `MutationObserver` sees that token on the page.

### 3.4 Filter-list processing
Pipeline: download over HTTPS (25 s timeout, 15 MB cap) → parse line by line → validate regexes with `isRegexSupported` → plausibility check (an update is rejected if it has less than 50% of the previously supported filters) → atomic `updateDynamicRules()` → save the list data only after Chrome accepts it. On any failure, the previous rules and data remain.

### 3.5 Data storage and permissions
Storage keys: `enabled`, `allowlistedSites`, `customFilters`, `filterLists` (metadata), `listData:<id>` (compiled network rules), `listCosmetic:<id>` (hide filters, kept separate so they load quickly when the service worker restarts), `ruleRanges`, `ruleReport`, `observedBlockedCount`. Permission rationale: see README → Permissions. The broad host permission from the original plan was replaced by `https://easylist.to/*` plus optional per-site permissions.

## 4. Implementation

### Development environment
VS Code, Chrome [version — MEASURE], Node.js [version] for tests. The extension has no build step and no runtime dependencies.

### Project structure
See README → Architecture.

### Popup interface
[SCREENSHOT: popup in on / paused / off states]. The status colour carries meaning: green means protecting, amber means paused on this site, red means off.

### Background service worker
Covers lifecycle (`onInstalled` migration, daily alarm), message routing with sender checks, serialised settings writes (`updateSettings` lock) and serialised rule syncs (`queueSync`).

### Filter parser and rule manager
`filter-parser.js` recognises comments, cosmetic separators, hosts entries and network filters, and maps options to DNR conditions. `rule-compiler.js` allocates IDs, removes duplicates across sources, puts exceptions before blocks, merges domain-only filters into shared `requestDomains` rules, and enforces the rule and regex quotas.

### Cosmetic filtering
[Describe the token-query approach and how the stylesheet is re-attached if removed. SCREENSHOT: test page before/after.]

### Statistics and settings
The toolbar badge uses `displayActionCountAsBadgeText`. The popup shows the per-tab `getMatchedRules` count (quota-limited). An observed total is collected via `onRuleMatchedDebug`, which works only for unpacked installs.

## 5. Testing and Evaluation

### Installation testing
| Test | Expected | Result |
|---|---|---|
| Load unpacked | No errors on chrome://extensions | [MEASURE] |
| Popup opens | Shows state and counts | [MEASURE] |
| Restart browser | Settings persist | [MEASURE] |
| Non-HTTP page | Allowlist button disabled | [MEASURE] |

### Parser unit tests
`npm test`: 62 tests across the parser, rule compiler, cosmetic engine, list storage and settings validation. `npm run coverage`: [paste your coverage table].

### Network-blocking tests
Using `npm run serve:fixtures`: doubleclick and googlesyndication probes are blocked, and example.com loads. [MEASURE with protection on / off / allowlisted]

### Allowlist and toggle tests
[MEASURE: global off removes both network blocking and element hiding on an already-open tab; allowlisting 127.0.0.1 overrides imported lists]

### Performance measurements
| Metric | EasyList | EasyPrivacy |
|---|---|---|
| Download + parse time | [MEASURE] | [MEASURE] |
| Source lines / supported network / cosmetic | [MEASURE] | [MEASURE] |
| Rejected / duplicates / deferred by quota | [MEASURE] | [MEASURE] |
| Time to apply cosmetic selectors on a large page | [MEASURE] | |

### Security and privacy tests
- Settings import with malformed or hostile files (wrong format, `http://` lists, `__proto__` keys, oversized filters): covered by unit tests.
- Content scripts cannot call settings messages: [MEASURE by sending SET_ENABLED from a content-script console → expect "Unknown or unauthorized message"].
- Login and payment flows on sites you use: [MEASURE: no breakage observed / breakages found]

### Known limitations
See README → "Limits you should know about".

## 6. Results and Discussion
### 6.1 Features implemented
[Compare with the objectives in §1]
### 6.2 Supported filter syntax
See README → Supported filter syntax.
### 6.3 Import and rejection statistics
[MEASURE from the settings page compatibility reports]
### 6.4 Performance results
[MEASURE]
### 6.5 Comparison with project objectives
[Discuss]

## 7. Challenges and Solutions
- **Browser API limitations:** MV3 has no request-interception hooks → declarative rules with a priority scheme.
- **Filter compatibility:** an explicit category for every unsupported filter, rather than an approximate rule.
- **Rule quotas:** queried at runtime; domain-only filters are merged so EasyList and EasyPrivacy fit together; any overflow is deferred and reported.
- **False positives:** the parser refuses overly broad patterns, and the test page has look-alike controls.
- **Dynamic website content:** `MutationObserver`-driven token discovery; the stylesheet is re-attached if removed.

## 8. Conclusion and Recommendations
Recommended future work:
- Packaged static rulesets built from EasyList in CI.
- Using `scripting.insertCSS` with `origin: "USER"` so pages cannot tamper with the hiding rules.
- Procedural cosmetic filters, implemented in a separately tested engine.
- A Chrome Web Store listing.

## References
- Chrome declarativeNetRequest API — https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest
- Chrome Storage API — https://developer.chrome.com/docs/extensions/reference/api/storage
- Chrome content scripts — https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts
- Adblock Plus filter syntax — https://help.adblockplus.org/hc/en-us/articles/360062733293
- EasyList — https://easylist.to/

## Appendices
- A. Source code (this repository)
- B. Screenshots [SCREENSHOT]
- C. Test cases and results (`tests/`, §5)
- D. User guide (README)
