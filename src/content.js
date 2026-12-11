// ClearShield cosmetic engine (content script).
// Receives validated selectors from the service worker and hides matching
// elements with a stylesheet. Imported filter text is never executed.
(() => {
  "use strict";

  if (globalThis.__clearShieldCosmetics) return;
  globalThis.__clearShieldCosmetics = true;

  const STYLE_ID = "clearshield-cosmetic-rules";
  const QUERY_DELAY_MS = 150;
  const RETRY_DELAY_MS = 1_000;
  const MAX_START_RETRIES = 3;
  const MAX_TOKENS_PER_QUERY = 500;
  const TOKEN_PATTERN = /^[.#][A-Za-z_-][\w-]*$/;
  const WATCHED_KEYS = ["enabled", "allowlistedSites", "cosmeticRevision"];

  let session = null;
  let startRetries = 0;

  function createSession() {
    return {
      selectors: new Set(),
      seenTokens: new Set(),
      pendingTokens: new Set(),
      style: null,
      observer: null,
      flushTimer: null,
      generic: false
    };
  }

  async function start() {
    const current = createSession();
    session = current;
    const response = await chrome.runtime.sendMessage({ type: "GET_COSMETICS" });
    if (session !== current) return; // superseded by a restart
    startRetries = 0;
    if (!response?.ok || !response.data.active) {
      stop();
      return;
    }

    current.generic = response.data.generic;
    addSelectors(current, response.data.selectors);
    if (!current.generic && current.selectors.size === 0) {
      stop(); // nothing applies to this page, so there is nothing to observe
      return;
    }

    current.observer = new MutationObserver(records => onMutations(current, records));
    observe(current);
    if (current.generic) collectTokens(current, document.documentElement);
  }

  function observe(current) {
    if (current.generic) {
      current.observer.observe(document.documentElement, {
        childList: true, subtree: true, attributes: true, attributeFilter: ["class", "id"]
      });
    } else if (current.style?.parentNode) {
      // Only watch for the page removing our stylesheet.
      current.observer.observe(current.style.parentNode, { childList: true });
    }
  }

  function stop() {
    if (!session) return;
    session.observer?.disconnect();
    clearTimeout(session.flushTimer);
    session.style?.remove();
    session = null;
  }

  function restart() {
    stop();
    start().catch(handleStartError);
  }

  function handleStartError(error) {
    handleMessagingError(error);
    if (!session) return;
    if (startRetries >= MAX_START_RETRIES) {
      stop();
      return;
    }
    startRetries += 1;
    setTimeout(restart, RETRY_DELAY_MS); // the worker may still be starting up
  }

  function onMutations(current, records) {
    if (current.style && !current.style.isConnected) attachStyle(current);
    if (!current.generic) return;
    for (const record of records) {
      if (record.type === "attributes") {
        addElementTokens(current, record.target);
        continue;
      }
      for (const node of record.addedNodes) collectTokens(current, node);
    }
  }

  function collectTokens(current, root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    addElementTokens(current, root);
    for (const element of root.querySelectorAll("[id],[class]")) addElementTokens(current, element);
  }

  function addElementTokens(current, element) {
    if (element.id) queueToken(current, `#${element.id}`);
    for (const name of element.classList ?? []) queueToken(current, `.${name}`);
  }

  function queueToken(current, token) {
    if (current.seenTokens.has(token) || !TOKEN_PATTERN.test(token)) return;
    current.seenTokens.add(token);
    current.pendingTokens.add(token);
    scheduleFlush(current);
  }

  function scheduleFlush(current, delay = QUERY_DELAY_MS) {
    if (current.flushTimer !== null) return;
    current.flushTimer = setTimeout(() => {
      current.flushTimer = null;
      flushTokens(current);
    }, delay);
  }

  async function flushTokens(current) {
    const tokens = [...current.pendingTokens].slice(0, MAX_TOKENS_PER_QUERY);
    tokens.forEach(token => current.pendingTokens.delete(token));
    if (current.pendingTokens.size > 0) scheduleFlush(current);
    try {
      const response = await chrome.runtime.sendMessage({ type: "QUERY_GENERIC", tokens });
      if (session !== current || !response?.ok) return;
      addSelectors(current, response.data.selectors);
    } catch (error) {
      handleMessagingError(error);
      if (session !== current) return;
      // Transient failure (e.g. the service worker restarted): keep current hiding and retry these tokens.
      tokens.forEach(token => current.pendingTokens.add(token));
      scheduleFlush(current, RETRY_DELAY_MS);
    }
  }

  /** Stops only when the extension itself is gone; otherwise the error is treated as transient. */
  function handleMessagingError(error) {
    if (!chrome.runtime?.id) stop();
    return error;
  }

  function addSelectors(current, selectors) {
    const before = current.selectors.size;
    for (const selector of selectors) current.selectors.add(selector);
    if (current.selectors.size !== before) render(current);
  }

  function attachStyle(current) {
    (document.head ?? document.documentElement).appendChild(current.style);
  }

  function render(current) {
    if (!current.style) {
      current.style = document.createElement("style");
      current.style.id = STYLE_ID;
      attachStyle(current);
    }
    // One rule per selector: an invalid selector only invalidates its own rule.
    current.style.textContent = [...current.selectors]
      .map(selector => `${selector} { display: none !important; }`)
      .join("\n");
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && WATCHED_KEYS.some(key => key in changes)) restart();
  });

  start().catch(handleStartError);
})();
