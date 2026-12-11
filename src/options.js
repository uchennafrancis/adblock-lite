import { normalizeDomain } from "./domain-utils.js";
import { byId, el, formatCount, formatTime, send } from "./ui-common.js";
import { LIMITS, normalizeListUrl } from "./validation.js";

const CATEGORY_LABELS = Object.freeze({ ads: "Advertising", privacy: "Tracking & privacy", other: "Other" });
const TOAST_DURATION_MS = 5_000;
const MAX_REJECTED_SHOWN = 50;

let state = null;
let customDirty = false;
let toastTimer = null;

// ---------------------------------------------------------------------------
// Rendering

async function refresh() {
  state = await send("GET_STATE");
  renderProtection(state);
  renderCapacity(state);
  renderLists(state);
  renderAllowlist(state);
  byId("autoUpdate").checked = state.autoUpdate;
  if (!customDirty) byId("customFilters").value = state.customFilters;
}

function renderProtection(s) {
  const node = byId("protection");
  node.dataset.state = s.enabled ? "on" : "off";
  node.textContent = s.enabled ? "Protection is on" : "Protection is off — nothing is being blocked";
}

function meter(label, used, max, detail) {
  const ratio = max > 0 ? Math.min(used / max, 1) : 0;
  return el("div", { className: "meter" }, [
    el("div", { className: "meter-label" }, [el("span", { text: label }), el("strong", { text: `${formatCount(used)} / ${formatCount(max)}` })]),
    el("div", { className: "meter-bar", role: "img", "aria-label": `${Math.round(ratio * 100)}% used` }, [
      el("span", { style: `--fill: ${ratio}`, "data-level": ratio > 0.9 ? "high" : "normal" })
    ]),
    detail ? el("p", { className: "hint", text: detail }) : null
  ]);
}

function renderCapacity(s) {
  const report = s.ruleReport;
  const counts = Object.values(report?.bySource ?? {});
  const deferred = counts.reduce((sum, c) => sum + c.deferred + c.regexDeferred, 0);
  const active = counts.reduce((sum, c) => sum + c.accepted, 0);
  byId("capacity").replaceChildren(
    meter("Dynamic rules", report?.dynamicRules ?? 0, s.limits.maxRules,
      `${formatCount(active)} filters active · ${deferred > 0 ? `${formatCount(deferred)} deferred by the quota` : "none deferred"}`),
    meter("Regex rules", report?.regexRules ?? 0, s.limits.maxRegexRules),
    el("div", { className: "meter" }, [
      el("div", { className: "meter-label" }, [el("span", { text: "Packaged rules" }), el("strong", { text: formatCount(s.staticRuleCount) })]),
      el("p", { className: "hint", text: `Last applied: ${formatTime(report?.appliedAt)}` })
    ])
  );
  const error = byId("syncError");
  error.hidden = !s.lastSyncError;
  error.textContent = s.lastSyncError
    ? `The last rule update failed and the previous rules were kept: ${s.lastSyncError.message}`
    : "";
}

function listStatsText(list, report) {
  if (list.kind === "static") return "Packaged with the extension";
  if (!list.stats) return list.enabled ? "Not downloaded yet" : "Disabled";
  const counts = report?.bySource?.[list.id];
  const parts = [
    `${formatCount(list.stats.network)} network`,
    `${formatCount(list.stats.cosmetic)} cosmetic`,
    `${formatCount(list.stats.rejected)} unsupported`
  ];
  if (counts && counts.deferred + counts.regexDeferred > 0) {
    parts.push(`${formatCount(counts.deferred + counts.regexDeferred)} deferred (quota)`);
  }
  return parts.join(" · ");
}

function renderListRow(list, s) {
  const isUpdating = s.updating.includes(list.id);
  const isUserList = list.id.startsWith("user-");
  const details = el("details", { className: "list-details", ontoggle: event => loadDetails(event.currentTarget, list) }, [
    el("summary", { text: "Compatibility report" })
  ]);

  return el("article", { className: "list-row", "data-enabled": String(list.enabled) }, [
    el("label", { className: "switch", title: `Enable ${list.title}` }, [
      el("input", { type: "checkbox", role: "switch", checked: list.enabled, onchange: event => toggleList(list, event.currentTarget.checked) }),
      el("span", { className: "switch-track", "aria-hidden": "true" }),
      el("span", { className: "visually-hidden", text: `Enable ${list.title}` })
    ]),
    el("div", { className: "list-main" }, [
      el("h3", { text: list.title }),
      list.url ? el("a", { href: list.homepage ?? list.url, target: "_blank", rel: "noopener noreferrer", className: "list-url", text: list.url }) : null,
      el("p", { className: "list-stats", text: listStatsText(list, s.ruleReport) }),
      list.kind === "remote"
        ? el("p", { className: "hint", text: `Updated: ${formatTime(list.lastUpdated)}${list.version ? ` · version ${list.version}` : ""}` })
        : null,
      list.lastError ? el("p", { className: "list-error", text: `Last update failed: ${list.lastError}` }) : null,
      list.stats ? details : null
    ]),
    el("div", { className: "list-actions" }, [
      list.kind === "remote"
        ? isUpdating
          ? el("button", { type: "button", className: "btn btn--ghost", text: "Cancel", onclick: () => cancelList(list) })
          : el("button", { type: "button", className: "btn", text: "Update", onclick: () => updateOne(list) })
        : null,
      isUserList ? el("button", { type: "button", className: "btn btn--danger", text: "Remove", onclick: () => removeOne(list) }) : null
    ])
  ]);
}

function renderLists(s) {
  const groups = Object.keys(CATEGORY_LABELS).map(category => {
    const lists = s.filterLists.filter(list => list.category === category);
    if (lists.length === 0) return null;
    return el("div", { className: "list-group" }, [
      el("h3", { className: "eyebrow", text: CATEGORY_LABELS[category] }),
      ...lists.map(list => renderListRow(list, s))
    ]);
  });
  byId("listGroups").replaceChildren(...groups.filter(Boolean));
}

async function loadDetails(details, list) {
  if (!details.open || details.dataset.loaded) return;
  details.dataset.loaded = "true";
  try {
    const { rejected, stats } = await send("LIST_DETAILS", { id: list.id });
    const byCategory = Object.entries(stats?.rejectedByCategory ?? {})
      .sort((a, b) => b[1] - a[1])
      .map(([category, count]) => el("li", { className: "chip", text: `${category}: ${formatCount(count)}` }));
    details.append(
      el("p", { className: "hint", text: `${formatCount(stats?.lines)} lines · ${formatCount(stats?.duplicates)} duplicates · ${formatCount(stats?.ignored)} comments` }),
      el("ul", { className: "chips" }, byCategory),
      renderRejected(rejected.slice(0, MAX_REJECTED_SHOWN))
    );
  } catch (error) {
    details.append(el("p", { className: "list-error", text: error.message }));
  }
}

function renderRejected(rejected) {
  return el("ul", { className: "rejected-list" }, rejected.map(item =>
    el("li", {}, [
      el("code", { text: item.source }),
      el("span", { text: `${item.line ? `line ${item.line} · ` : ""}${item.reason}` })
    ])
  ));
}

function renderAllowlist(s) {
  const items = s.allowlistedSites.map(domain =>
    el("li", {}, [
      el("span", { className: "site-name", text: domain }),
      el("button", { type: "button", className: "btn btn--link", text: "Remove", onclick: () => setSite(domain, false) })
    ])
  );
  byId("siteList").replaceChildren(...(items.length ? items : [el("li", { className: "hint", text: "No sites allowlisted." })]));
}

// ---------------------------------------------------------------------------
// Actions

function toast(text, isError = false) {
  const node = byId("toast");
  node.textContent = text;
  node.classList.toggle("toast--error", isError);
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, TOAST_DURATION_MS);
}

/** Runs an action, reports the outcome and re-renders whether it succeeded or not. */
async function run(action, describeSuccess) {
  try {
    const result = await action();
    if (describeSuccess) toast(describeSuccess(result));
  } catch (error) {
    toast(error.message, true);
  }
  await refresh().catch(error => toast(`Could not refresh: ${error.message}`, true));
}

/** Must be the first await in a click handler so Chrome still sees the user gesture. */
async function requestListPermission(url) {
  const granted = await chrome.permissions.request({ origins: [`${new URL(url).origin}/*`] });
  if (!granted) throw new Error("Permission to download from this site was declined");
}

function toggleList(list, enabled) {
  run(async () => {
    if (enabled && list.kind === "remote") await requestListPermission(list.url);
    return send("LIST_SET_ENABLED", { id: list.id, enabled });
  }, () => `${list.title} ${enabled ? "enabled" : "disabled"}`);
}

function updateOne(list) {
  run(async () => {
    await requestListPermission(list.url);
    return send("LIST_UPDATE", { id: list.id });
  }, ({ stats }) => `${list.title} updated: ${formatCount(stats.network)} network and ${formatCount(stats.cosmetic)} cosmetic filters`);
}

function cancelList(list) {
  run(() => send("LIST_CANCEL", { id: list.id }), () => `Cancelling ${list.title}…`);
}

function removeOne(list) {
  if (!window.confirm(`Remove "${list.title}"?`)) return;
  run(() => send("LIST_REMOVE", { id: list.id }), () => `${list.title} removed`);
}

function setSite(domain, allowed) {
  run(() => send("SET_SITE_ALLOWED", { domain, allowed }), () => (allowed ? `${domain} allowlisted` : `${domain} removed`));
}

byId("autoUpdate").addEventListener("change", event => {
  const enabled = event.currentTarget.checked;
  run(() => send("SET_AUTO_UPDATE", { enabled }), () => (enabled ? "Daily updates on" : "Daily updates off"));
});

byId("updateAll").addEventListener("click", () => {
  run(() => send("LIST_UPDATE"), ({ results }) => {
    if (results.length === 0) return "No enabled lists to update";
    const failed = results.filter(result => !result.ok);
    return failed.length ? `${failed.length} of ${results.length} lists failed to update` : `${results.length} lists updated`;
  });
});

byId("addListForm").addEventListener("submit", event => {
  event.preventDefault();
  const url = normalizeListUrl(byId("listUrl").value);
  if (!url) {
    toast("Enter a valid HTTPS URL", true);
    return;
  }
  const payload = { url, title: byId("listTitle").value, category: byId("listCategory").value };
  run(async () => {
    await requestListPermission(url);
    const result = await send("LIST_ADD", payload);
    event.target.reset();
    return result;
  }, ({ stats }) => `List added: ${formatCount(stats.network)} network and ${formatCount(stats.cosmetic)} cosmetic filters`);
});

byId("customFilters").addEventListener("input", () => { customDirty = true; });

byId("saveCustom").addEventListener("click", () => {
  const text = byId("customFilters").value;
  if (text.length > LIMITS.customFiltersLength) {
    toast("Custom filters are too long", true);
    return;
  }
  run(async () => {
    const result = await send("SET_CUSTOM_FILTERS", { text });
    customDirty = false;
    byId("customSummary").textContent =
      `${formatCount(result.stats.network)} network · ${formatCount(result.stats.cosmetic)} cosmetic · ${formatCount(result.stats.rejected)} unsupported`;
    byId("customRejected").replaceChildren(...renderRejected(result.rejected).childNodes);
    return result;
  }, () => "Custom filters saved");
});

byId("addSiteForm").addEventListener("submit", event => {
  event.preventDefault();
  const domain = normalizeDomain(byId("siteInput").value);
  if (!domain) {
    toast("Enter a domain such as example.com", true);
    return;
  }
  byId("siteInput").value = "";
  setSite(domain, true);
});

byId("exportSettings").addEventListener("click", () => {
  run(async () => {
    const data = await send("EXPORT_SETTINGS");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = el("a", { href: url, download: `clearshield-settings-${new Date().toISOString().slice(0, 10)}.json` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }, () => "Settings exported");
});

byId("importFile").addEventListener("change", event => {
  const [file] = event.currentTarget.files;
  event.currentTarget.value = "";
  if (!file) return;
  run(async () => {
    if (file.size > LIMITS.importFileBytes) throw new Error("The settings file is too large");
    let data;
    try {
      data = JSON.parse(await file.text());
    } catch {
      throw new Error("The settings file is not valid JSON");
    }
    customDirty = false;
    return send("IMPORT_SETTINGS", { data });
  }, ({ warnings }) => (warnings.length ? `Imported with warnings: ${warnings.join("; ")}` : "Settings imported"));
});

byId("resetStats").addEventListener("click", () => {
  run(() => send("RESET_STATS"), () => "Statistics reset");
});

byId("resetSettings").addEventListener("click", () => {
  if (!window.confirm("Reset all ClearShield settings, lists and custom filters to their defaults?")) return;
  customDirty = false;
  run(() => send("RESET_SETTINGS"), () => "Settings reset to defaults");
});

refresh().catch(error => toast(`Could not load settings: ${error.message}`, true));
