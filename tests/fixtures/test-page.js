// Drives the manual test page: probes blocked endpoints and reports element visibility.
const NETWORK_PROBES = [
  { label: "doubleclick.net (should be blocked)", url: "https://googleads.g.doubleclick.net/pagead/id", expectBlocked: true },
  { label: "googlesyndication.com (should be blocked)", url: "https://pagead2.googlesyndication.com/pagead/show_ads.js", expectBlocked: true },
  { label: "example.com (control, must load)", url: "https://example.com/", expectBlocked: false }
];
const DYNAMIC_DELAY_MS = 1500;
const CHECK_DELAY_MS = 3000;

function row(label, ok, detail) {
  const node = document.createElement("div");
  node.className = "case";
  const name = document.createElement("span");
  name.textContent = label;
  const result = document.createElement("span");
  result.className = `result ${ok ? "pass" : "fail"}`;
  result.textContent = `${ok ? "PASS" : "FAIL"} · ${detail}`;
  node.append(name, result);
  return node;
}

async function probe({ label, url, expectBlocked }) {
  let blocked;
  try {
    await fetch(url, { mode: "no-cors", cache: "no-store" });
    blocked = false;
  } catch {
    blocked = true; // a blocked request rejects; an offline network does too, so check the control row
  }
  return row(label, blocked === expectBlocked, blocked ? "blocked" : "loaded");
}

function addDynamicAd() {
  const node = document.createElement("div");
  node.className = "ad-banner case";
  node.dataset.expect = "hidden";
  node.textContent = "Dynamically inserted .ad-banner — should hide";
  document.getElementById("dynamic").append(node);
}

function checkElements() {
  const results = document.getElementById("results");
  for (const element of document.querySelectorAll("[data-expect]")) {
    const hidden = getComputedStyle(element).display === "none";
    const expect = element.dataset.expect;
    const label = element.textContent.split("—")[0].trim();
    if (expect === "custom") {
      results.append(row(`${label} (custom filter)`, true, hidden ? "hidden" : "visible — add the custom filter to test"));
    } else {
      results.append(row(label, (expect === "hidden") === hidden, hidden ? "hidden" : "visible"));
    }
  }
}

(async () => {
  const network = document.getElementById("network");
  for (const item of NETWORK_PROBES) network.append(await probe(item));
  setTimeout(addDynamicAd, DYNAMIC_DELAY_MS);
  setTimeout(checkElements, CHECK_DELAY_MS);
})();
