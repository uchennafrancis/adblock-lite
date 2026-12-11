# ClearShield Ad Blocker

A Manifest V3 Chrome extension that blocks advertising and tracking requests with Chrome's `declarativeNetRequest` engine and hides ad elements with a content-script cosmetic engine. It imports standard Adblock Plus–style filter lists such as EasyList and EasyPrivacy, and it reports every filter it cannot run instead of guessing.

## Install (developer mode)

1. Open `chrome://extensions` in Chrome 121 or newer.
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder (the one containing `manifest.json`).
4. Pin ClearShield and open its popup.

If loading fails, read the first error on `chrome://extensions`. For runtime errors, click **service worker** under the extension to open its DevTools.

## Using it

| Where | What you can do |
|---|---|
| Popup | Turn protection on/off, allow ads on the current site, see blocked-on-this-page / rule / cosmetic counts, reload the page |
| Settings page (popup → *Filter lists & settings*) | Enable EasyList / EasyPrivacy, subscribe to other HTTPS lists, update now or daily, view each list's compatibility report, edit custom filters, manage the allowlist, import/export, reset |
| Toolbar badge | Chrome's own count of requests blocked on the current tab |

EasyList and EasyPrivacy ship **disabled**. Nothing is downloaded until you enable a list.

## Architecture

```
popup.html / options.html ──messages──▶ background.js (service worker)
                                          ├─ settings-store.js   chrome.storage.local
                                          ├─ list-manager.js     download → parse → validate → activate
                                          ├─ rule-sync.js        one atomic updateDynamicRules() per change
                                          │    └─ rule-compiler.js  IDs, de-duplication, domain merging, quotas
                                          └─ cosmetic-engine.js  per-host selector index
content.js ──GET_COSMETICS / QUERY_GENERIC──▶ background.js
rules/base-rules.json  packaged static ruleset ("base_rules")
filter-parser.js       filter text → DNR rules / selector entries (pure, unit-tested)
```

- **Network engine.** Each sync rebuilds the whole dynamic ruleset (site allowlist, then custom filters, then each enabled list, with exceptions before blocks) and swaps it in with a single `updateDynamicRules()` call. Chrome applies that call atomically, so if it rejects a rule, the previous working rules stay active.
- **One protection state.** The global switch disables the static ruleset, clears the dynamic rules and stops cosmetic filtering in open tabs. Allowlisted sites get a priority-1000 `allowAllRequests` rule, which overrides every list and the built-in rules. Content scripts check the same settings.
- **Cosmetic engine.** Domain-specific selectors are applied when the page loads. Generic `.class`/`#id` selectors are sent only after a `MutationObserver` reports that the class or id is present on the page, so thousands of generic selectors never reach every page. `#@#`, `$elemhide` and `$generichide` exceptions are honoured.
- **Rule IDs.** IDs are allocated in contiguous ranges per source and kind (allowlist/allow/block). The ranges are stored, so a matched rule ID can be traced back to the list it came from.

## Supported filter syntax

| Syntax | Status |
|---|---|
| `\|\|ads.example^`, `\|https://`, `*`, `^`, `/regex/` | ✅ Network block (regex validated with `isRegexSupported`) |
| `@@…` exceptions, `$document` exceptions | ✅ `allow` / `allowAllRequests` |
| `$script,image,stylesheet,xhr,subdocument,ping,media,font,websocket,object,other` and `~type` | ✅ |
| `$third-party` / `$first-party` (`3p`/`1p`), `$domain=`/`$from=`, `$to=`, `$method=`, `$match-case`, `$important` | ✅ |
| `##selector`, `domain##selector`, `~domain##…`, `#@#` exceptions, native `:has()` / `:not()` | ✅ Cosmetic |
| `@@\|\|site^$generichide` / `$elemhide` | ✅ Cosmetic page exceptions |
| Hosts-file lines (`0.0.0.0 ads.example`) | ✅ |
| `#?#` and procedural selectors (`:has-text`, `:-abp-*`, `:xpath`, `:upward`, `:style`…) | ❌ Reported as `extended-cosmetic` |
| `#$#` snippets, `##+js()` / `#%#` scriptlets | ❌ Never executed (`snippet` / `scriptlet`) |
| `$redirect`, `$rewrite`, `$csp`, `$header`, `$removeparam`, `$popup`, `$genericblock`, `$badfilter`, `$all` | ❌ Reported with a reason |
| Entity domains (`example.*`), `$document` blocking, `\|\|*` patterns | ❌ Reported, never widened |

Each list's **Compatibility report** on the settings page shows its rejected filters by category, with line numbers.

## Permissions

| Permission | Why |
|---|---|
| `declarativeNetRequest` | Block and allow requests in the browser's network engine |
| `declarativeNetRequestFeedback` | Count blocked requests per tab (`getMatchedRules`) and, in developer mode, the observed total |
| `storage`, `unlimitedStorage` | Settings and compiled filter lists (EasyList is several MB) |
| `alarms` | Daily filter-list updates |
| `activeTab` | Read the current tab's hostname when you open the popup |
| `host_permissions: https://easylist.to/*` | Download the bundled list subscriptions |
| `optional_host_permissions: https://*/*` | Requested per site, only when you subscribe to another list |
| Content script on `http(s)://*/*` | Cosmetic filtering. This is why Chrome shows "read and change data on all websites" |

ClearShield sends no analytics, stores no browsing history, and never executes filter-list text.

## Limits you should know about

- **Dynamic-rule quota.** Chrome allows roughly 30,000 dynamic rules (Chrome 121+), with a separate quota for regex rules. ClearShield packs domain-only filters (`||ads.example^`) that share the same options into single rules, so EasyList and EasyPrivacy fit together with room to spare. If you add enough lists to exceed the quota, the overflow is counted as **deferred** and shown on the settings page. A list can also be packaged as a static ruleset, which does not use this quota:
  ```sh
  node tools/build-static-ruleset.mjs easylist.txt rules/easylist.json
  ```
  Then add the file to `declarative_net_request.rule_resources` in `manifest.json`.
- **Statistics.** The badge and "blocked on this page" come from Chrome and cover only recent activity. `getMatchedRules` is quota-limited, and the popup shows "—" with the reason when it is unavailable. "Observed total" works only for unpacked installs.
- **Cosmetic engine.** It hides elements with a page stylesheet, so a hostile page could remove or override it. The engine re-attaches the stylesheet if it is removed.
- **Script-created iframes.** Content scripts do not run in `about:blank` or `srcdoc` frames, so only the parent page's hiding rules reach them. Network blocking still applies inside them.

## Development

```sh
npm test                 # unit tests (Node 22+, no dependencies)
npm run coverage         # with coverage of src/
npm run serve:fixtures   # local test page at http://127.0.0.1:8080/
```

The test page probes blocked endpoints and checks that ad-like elements are hidden and look-alike elements (`.adventure`, `.header`) are not. Run it with protection on, off, and with `127.0.0.1` allowlisted.

## Filter-list attribution

EasyList and EasyPrivacy are maintained by the EasyList authors (<https://easylist.to/>) and dual-licensed under GPLv3 and CC BY-SA 3.0. ClearShield downloads them directly from easylist.to and does not redistribute them. If you package them with `build-static-ruleset.mjs`, follow their licence terms.
