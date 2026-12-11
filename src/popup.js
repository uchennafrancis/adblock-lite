import { findCoveringDomain, normalizeDomain } from "./domain-utils.js";
import { byId, formatCount, send } from "./ui-common.js";

const ui = {
  enabled: byId("enabled"),
  status: byId("status"),
  siteHost: byId("siteHost"),
  siteToggle: byId("siteToggle"),
  reloadTab: byId("reloadTab"),
  tabBlocked: byId("tabBlocked"),
  ruleCount: byId("ruleCount"),
  cosmeticCount: byId("cosmeticCount"),
  observedCount: byId("observedCount"),
  statsNote: byId("statsNote"),
  message: byId("message"),
  openOptions: byId("openOptions")
};

let view = { tabId: null, hostname: null, coveringDomain: null };

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let hostname = null;
  try {
    const url = new URL(tab?.url ?? "");
    if (url.protocol === "http:" || url.protocol === "https:") hostname = normalizeDomain(url.hostname);
  } catch {
    hostname = null; // chrome://, file:// and blank tabs cannot be allowlisted
  }
  return { tabId: tab?.id ?? null, hostname };
}

function describeState(state, coveringDomain) {
  if (!state.enabled) return { key: "off", text: "Protection is off everywhere" };
  if (coveringDomain) return { key: "paused", text: `Paused on ${coveringDomain}` };
  return { key: "on", text: "Protection is on" };
}

async function render() {
  const [state, tab] = await Promise.all([send("GET_STATE"), getActiveTab()]);
  const coveringDomain = tab.hostname ? findCoveringDomain(tab.hostname, state.allowlistedSites) : null;
  view = { ...tab, coveringDomain };

  const described = describeState(state, coveringDomain);
  document.body.dataset.state = described.key;
  ui.status.textContent = state.lastSyncError
    ? `${described.text} — last rule update failed`
    : described.text;

  ui.enabled.checked = state.enabled;
  ui.enabled.disabled = false;

  ui.siteHost.textContent = tab.hostname ?? "Not available on this page";
  ui.siteToggle.disabled = !tab.hostname;
  ui.siteToggle.textContent = coveringDomain ? "Resume blocking on this site" : "Allow ads on this site";

  const dynamicRules = state.enabled ? state.ruleReport?.dynamicRules ?? 0 : 0;
  ui.ruleCount.textContent = formatCount(state.staticRuleCount + dynamicRules);
  ui.cosmeticCount.textContent = formatCount(state.cosmeticFilterCount);
  ui.observedCount.textContent = state.isDevelopmentBuild ? formatCount(state.observedBlockedCount) : "n/a";
  ui.statsNote.textContent = state.isDevelopmentBuild
    ? "Observed total counts blocks seen while the extension runs unpacked."
    : "Chrome only reports per-page counts for packaged installs; see the toolbar badge.";

  if (tab.tabId !== null) renderTabStats(tab.tabId);
}

async function renderTabStats(tabId) {
  try {
    const stats = await send("GET_TAB_STATS", { tabId });
    ui.tabBlocked.textContent = stats.blocked === null ? "—" : formatCount(stats.blocked);
    ui.tabBlocked.title = stats.unavailableReason ?? "Requests blocked on this tab in the last few minutes";
  } catch (error) {
    ui.tabBlocked.textContent = "—";
    ui.tabBlocked.title = error.message;
  }
}

function showMessage(text, isError = false) {
  ui.message.textContent = text;
  ui.message.classList.toggle("message--error", isError);
}

ui.enabled.addEventListener("change", async () => {
  ui.enabled.disabled = true;
  try {
    await send("SET_ENABLED", { enabled: ui.enabled.checked });
    showMessage(ui.enabled.checked ? "Protection enabled." : "Protection disabled on all sites.");
  } catch (error) {
    showMessage(`Could not update protection: ${error.message}`, true);
  }
  await render().catch(error => showMessage(error.message, true));
});

ui.siteToggle.addEventListener("click", async () => {
  if (!view.hostname) return;
  ui.siteToggle.disabled = true;
  try {
    const allow = !view.coveringDomain;
    await send("SET_SITE_ALLOWED", { domain: view.coveringDomain ?? view.hostname, allowed: allow });
    showMessage(allow ? "Ads allowed on this site." : "Blocking resumed on this site.");
    ui.reloadTab.hidden = view.tabId === null;
  } catch (error) {
    showMessage(`Could not update site: ${error.message}`, true);
  }
  await render().catch(error => showMessage(error.message, true));
});

ui.reloadTab.addEventListener("click", async () => {
  if (view.tabId === null) return;
  await chrome.tabs.reload(view.tabId);
  window.close();
});

ui.openOptions.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

render().catch(error => {
  document.body.dataset.state = "off";
  ui.status.textContent = "Could not load settings";
  showMessage(error.message, true);
});
