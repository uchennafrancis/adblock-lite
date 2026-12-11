// Helpers shared by the popup and options page.

/** Sends a message to the service worker and unwraps the { ok, data, error } envelope. */
export async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response) throw new Error("No response from the ClearShield service worker");
  if (!response.ok) throw new Error(response.error ?? "Request failed");
  return response.data;
}

/** Builds DOM nodes without innerHTML, so list titles and filter text are always rendered as text. */
export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key === "className") node.className = value;
    else if (key === "checked" || key === "disabled" || key === "value") node[key] = value;
    else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of [children].flat()) {
    if (child !== null && child !== undefined && child !== false) node.append(child);
  }
  return node;
}

export const byId = id => document.getElementById(id);

const numberFormat = new Intl.NumberFormat();
export const formatCount = value => (Number.isFinite(value) ? numberFormat.format(value) : "—");

export function formatTime(timestamp) {
  return timestamp ? new Date(timestamp).toLocaleString() : "Never";
}
