/**
 * Converts Adblock Plus–style filter lines into Chrome declarativeNetRequest
 * rules (network filters) or selector entries (cosmetic filters).
 *
 * The parser is deliberately conservative: anything it cannot translate
 * exactly is reported as unsupported with a reason, never widened into a
 * broader rule that could block more than the original filter intended.
 * Filter text is treated purely as data — nothing in it is ever executed.
 */
import { normalizeDomain } from "./domain-utils.js";

export const CATEGORY = Object.freeze({
  COMMENT: "comment",
  NETWORK: "network",
  NETWORK_EXCEPTION: "network-exception",
  COSMETIC: "cosmetic",
  COSMETIC_EXCEPTION: "cosmetic-exception",
  PAGE_EXCEPTION: "page-exception",
  EXTENDED_COSMETIC: "extended-cosmetic",
  SNIPPET: "snippet",
  SCRIPTLET: "scriptlet",
  HTML_FILTER: "html-filter",
  REDIRECT: "redirect",
  HEADER: "header-csp",
  UNSUPPORTED_OPTION: "unsupported-option",
  INVALID: "invalid"
});

/** Higher numbers win. The user's site allowlist (rule-compiler.js) sits above all of these. */
export const PRIORITY = Object.freeze({
  BLOCK: 10,
  ALLOW: 20,
  IMPORTANT_BLOCK: 30,
  IMPORTANT_ALLOW: 35,
  DOCUMENT_ALLOW: 40
});

const MAX_SELECTOR_LENGTH = 1024;
const DEFAULT_REJECTED_SAMPLES = 200;

const REGEX_PATTERN = /^\/.+\/$/;
const PRINTABLE_ASCII = /^[\x21-\x7e]*$/;
const UNSUPPORTED_REGEX = /\(\?<?[=!]|\\[1-9]/;
const COSMETIC_PATTERN = /^([^#]*)(#@?(?:\$\?|\$|\?|%)?#)([\s\S]*)$/;
const COSMETIC_DOMAIN_PREFIX = /^[a-z0-9.,~*_-]*$/i;
const HTML_FILTER_PATTERN = /^[a-z0-9.,~*_-]*\$@?\$/i;
const HOSTS_LINE = /^(?:0\.0\.0\.0|127\.0\.0\.1|::1|::)\s+([^\s#]+)/;
const PAGE_EXCEPTION_PATTERN = /^\|\|([a-z0-9.-]+)\^?\|?$/i;
const META_PATTERN = /^!\s*(Title|Version)\s*:\s*(.+)$/i;
const EXTENDED_PSEUDO = new RegExp(
  ":(?:-abp-[a-z-]+|has-text|contains|matches-[a-z-]+|xpath|upward|remove(?:-attr|-class)?|" +
    "style|watch-attr|min-text-length|nth-ancestor|others|if(?:-not)?|properties)\\(",
  "i"
);

const RESERVED_HOSTS = new Set([
  "localhost", "localhost.localdomain", "local", "broadcasthost", "0.0.0.0"
]);

const RESOURCE_TYPE_OPTIONS = Object.freeze({
  script: "script",
  image: "image",
  stylesheet: "stylesheet",
  css: "stylesheet",
  object: "object",
  xmlhttprequest: "xmlhttprequest",
  xhr: "xmlhttprequest",
  subdocument: "sub_frame",
  frame: "sub_frame",
  ping: "ping",
  beacon: "ping",
  media: "media",
  font: "font",
  websocket: "websocket",
  other: "other"
});

const PAGE_COSMETIC_OPTIONS = Object.freeze({
  elemhide: "elemhide",
  ehide: "elemhide",
  generichide: "generichide",
  ghide: "generichide"
});

const REQUEST_METHODS = new Set([
  "connect", "delete", "get", "head", "options", "patch", "post", "put"
]);

const failure = (category, reason) => ({ category, reason });
const invalidFailure = reason => failure(CATEGORY.INVALID, reason);

const UNSUPPORTED_OPTIONS = Object.freeze({
  redirect: failure(CATEGORY.REDIRECT, "Redirect rules are not supported"),
  "redirect-rule": failure(CATEGORY.REDIRECT, "Redirect rules are not supported"),
  rewrite: failure(CATEGORY.REDIRECT, "Rewrite rules are not supported"),
  empty: failure(CATEGORY.REDIRECT, "Deprecated redirect option"),
  mp4: failure(CATEGORY.REDIRECT, "Deprecated redirect option"),
  csp: failure(CATEGORY.HEADER, "Content-Security-Policy injection is not supported"),
  header: failure(CATEGORY.HEADER, "Header-matching rules are not supported"),
  removeheader: failure(CATEGORY.HEADER, "Header modification is not supported"),
  permissions: failure(CATEGORY.HEADER, "Permissions-Policy injection is not supported"),
  "inline-script": failure(CATEGORY.HEADER, "Inline-script blocking requires CSP injection"),
  "inline-font": failure(CATEGORY.HEADER, "Inline-font blocking requires CSP injection"),
  removeparam: failure(CATEGORY.UNSUPPORTED_OPTION, "Query-parameter removal is not supported"),
  replace: failure(CATEGORY.UNSUPPORTED_OPTION, "Response rewriting is not supported"),
  popup: failure(CATEGORY.UNSUPPORTED_OPTION, "Popup blocking is not supported"),
  popunder: failure(CATEGORY.UNSUPPORTED_OPTION, "Popunder blocking is not supported"),
  webrtc: failure(CATEGORY.UNSUPPORTED_OPTION, "WebRTC filtering is not supported"),
  sitekey: failure(CATEGORY.UNSUPPORTED_OPTION, "Sitekey exceptions are not supported"),
  genericblock: failure(
    CATEGORY.UNSUPPORTED_OPTION,
    "Generic-block exceptions cannot be expressed with declarativeNetRequest"
  ),
  badfilter: failure(CATEGORY.UNSUPPORTED_OPTION, "Filter negation ($badfilter) is not supported"),
  denyallow: failure(CATEGORY.UNSUPPORTED_OPTION, "$denyallow is not supported"),
  all: failure(
    CATEGORY.UNSUPPORTED_OPTION,
    "$all includes popups and documents and cannot be mapped safely"
  ),
  "object-subrequest": failure(CATEGORY.UNSUPPORTED_OPTION, "Obsolete resource type"),
  strict1p: failure(CATEGORY.UNSUPPORTED_OPTION, "Strict party matching is not supported"),
  strict3p: failure(CATEGORY.UNSUPPORTED_OPTION, "Strict party matching is not supported")
});

const SEPARATOR_REJECTIONS = Object.freeze({
  "#?#": failure(CATEGORY.EXTENDED_COSMETIC, "Requires extended (procedural) cosmetic-filter evaluation"),
  "#@?#": failure(CATEGORY.EXTENDED_COSMETIC, "Requires extended (procedural) cosmetic-filter evaluation"),
  "#$#": failure(CATEGORY.SNIPPET, "Snippet and CSS-injection filters are never executed"),
  "#@$#": failure(CATEGORY.SNIPPET, "Snippet and CSS-injection filters are never executed"),
  "#$?#": failure(CATEGORY.SNIPPET, "Snippet and CSS-injection filters are never executed"),
  "#@$?#": failure(CATEGORY.SNIPPET, "Snippet and CSS-injection filters are never executed"),
  "#%#": failure(CATEGORY.SCRIPTLET, "JavaScript filters are never executed"),
  "#@%#": failure(CATEGORY.SCRIPTLET, "JavaScript filters are never executed")
});

const COSMETIC_BUCKETS = Object.freeze({
  hide: "hide",
  unhide: "unhide",
  elemhide: "pageExceptions",
  generichide: "pageExceptions"
});

// ---------------------------------------------------------------------------
// Result helpers

function accepted(category, source, { rule = null, cosmetic = null }) {
  return { supported: true, category, source, rule, cosmetic, warnings: [] };
}

function rejected(category, source, reason) {
  return { supported: false, category, source, rule: null, cosmetic: null, warnings: [reason] };
}

function ignored(source) {
  return { supported: false, category: CATEGORY.COMMENT, source, rule: null, cosmetic: null, warnings: [] };
}

// ---------------------------------------------------------------------------
// Public API

/** Parses a single filter line. Always returns a result object; never throws. */
export function parseFilterLine(rawLine) {
  const source = typeof rawLine === "string" ? rawLine.trim() : "";
  if (source === "" || source.startsWith("!") || /^\[[^\]]*\]$/.test(source)) {
    return ignored(source);
  }
  if (HTML_FILTER_PATTERN.test(source)) {
    return rejected(CATEGORY.HTML_FILTER, source, "HTML filtering requires response rewriting");
  }
  const cosmeticMatch = COSMETIC_PATTERN.exec(source);
  if (cosmeticMatch && COSMETIC_DOMAIN_PREFIX.test(cosmeticMatch[1])) {
    return parseCosmetic(source, cosmeticMatch);
  }
  if (source.startsWith("#")) return ignored(source); // hosts-file comment
  const hostsMatch = HOSTS_LINE.exec(source);
  if (hostsMatch) return parseHostsEntry(source, hostsMatch[1]);
  return parseNetwork(source);
}

/** Parses a whole filter list and returns supported rules plus a compatibility report. */
export function parseFilterList(text, { maxRejectedSamples = DEFAULT_REJECTED_SAMPLES } = {}) {
  if (typeof text !== "string") throw new TypeError("Filter list text must be a string");

  const network = [];
  const cosmetic = { hide: [], unhide: [], pageExceptions: [] };
  const rejectedSamples = [];
  const seen = new Set();
  const meta = { title: null, version: null };
  const stats = {
    lines: 0, ignored: 0, network: 0, cosmetic: 0, rejected: 0, duplicates: 0,
    rejectedByCategory: {}
  };

  text.split(/\r?\n/).forEach((line, index) => {
    stats.lines += 1;
    collectMetadata(line, meta);
    const result = parseFilterLine(line);

    if (result.category === CATEGORY.COMMENT) {
      stats.ignored += 1;
      return;
    }
    if (!result.supported) {
      stats.rejected += 1;
      stats.rejectedByCategory[result.category] = (stats.rejectedByCategory[result.category] ?? 0) + 1;
      if (rejectedSamples.length < maxRejectedSamples) {
        rejectedSamples.push({
          line: index + 1, source: result.source, category: result.category, reason: result.warnings[0]
        });
      }
      return;
    }

    const key = JSON.stringify(result.rule ?? result.cosmetic);
    if (seen.has(key)) {
      stats.duplicates += 1;
      return;
    }
    seen.add(key);

    if (result.rule) {
      network.push(result.rule);
      stats.network += 1;
    } else {
      cosmetic[COSMETIC_BUCKETS[result.cosmetic.type]].push(result.cosmetic);
      stats.cosmetic += 1;
    }
  });

  return { meta, network, cosmetic, rejected: rejectedSamples, stats };
}

function collectMetadata(line, meta) {
  const match = META_PATTERN.exec(line.trim());
  if (!match) return;
  const key = match[1].toLowerCase();
  if (meta[key] === null) meta[key] = match[2].trim().slice(0, 120);
}

// ---------------------------------------------------------------------------
// Cosmetic filters

function parseCosmetic(source, [, domainText, separator, body]) {
  const separatorRejection = SEPARATOR_REJECTIONS[separator];
  if (separatorRejection) return rejected(separatorRejection.category, source, separatorRejection.reason);

  const isException = separator === "#@#";
  const category = isException ? CATEGORY.COSMETIC_EXCEPTION : CATEGORY.COSMETIC;
  const selector = body.trim();

  const selectorProblem = classifySelector(selector);
  if (selectorProblem) return rejected(selectorProblem.category ?? category, source, selectorProblem.reason);

  const domains = parseDomainList(domainText, ",");
  if (domains.failure) return rejected(domains.failure.category ?? category, source, domains.failure.reason);

  return accepted(category, source, {
    cosmetic: {
      type: isException ? "unhide" : "hide",
      selector,
      include: domains.include,
      exclude: domains.exclude
    }
  });
}

function classifySelector(selector) {
  if (!selector) return invalidFailure("Empty selector");
  if (selector.startsWith("+js(")) return failure(CATEGORY.SCRIPTLET, "Scriptlet injection is never executed");
  if (selector.startsWith("^")) return failure(CATEGORY.HTML_FILTER, "HTML filtering requires response rewriting");
  if (EXTENDED_PSEUDO.test(selector)) {
    return failure(CATEGORY.EXTENDED_COSMETIC, "Requires extended (procedural) cosmetic-filter evaluation");
  }
  if (selector.length > MAX_SELECTOR_LENGTH) return invalidFailure("Selector is too long");
  if (/[{}]/.test(selector) || selector.includes("/*")) {
    return invalidFailure("Selector contains CSS block or comment characters");
  }
  return null;
}

function parseDomainList(text, separator) {
  const include = [];
  const exclude = [];
  for (const raw of text.split(separator)) {
    const item = raw.trim();
    if (!item) continue;
    const negated = item.startsWith("~");
    const name = negated ? item.slice(1) : item;
    if (name.includes("*")) {
      return { failure: failure(null, "Wildcard (entity) domains such as example.* are not supported") };
    }
    if (name.startsWith("/")) return { failure: failure(null, "Regular-expression domains are not supported") };
    const domain = normalizeDomain(name, { requireDot: false });
    if (!domain) return { failure: invalidFailure(`Invalid domain "${name}"`) };
    (negated ? exclude : include).push(domain);
  }
  return { include: [...new Set(include)].sort(), exclude: [...new Set(exclude)].sort() };
}

// ---------------------------------------------------------------------------
// Hosts-file entries (0.0.0.0 ads.example)

function parseHostsEntry(source, host) {
  const name = host.toLowerCase();
  if (RESERVED_HOSTS.has(name)) return ignored(source);
  const domain = normalizeDomain(name);
  if (!domain) return rejected(CATEGORY.INVALID, source, "Invalid hosts-file domain");
  return accepted(CATEGORY.NETWORK, source, {
    rule: {
      priority: PRIORITY.BLOCK,
      action: { type: "block" },
      condition: { urlFilter: `||${domain}^`, isUrlFilterCaseSensitive: false }
    }
  });
}

// ---------------------------------------------------------------------------
// Network filters

function parseNetwork(source) {
  const isException = source.startsWith("@@");
  const category = isException ? CATEGORY.NETWORK_EXCEPTION : CATEGORY.NETWORK;
  const { pattern, optionsText } = splitOptions(isException ? source.slice(2) : source);

  const parsed = parseOptions(optionsText);
  if (parsed.failure) return rejected(parsed.failure.category ?? category, source, parsed.failure.reason);

  if (parsed.options.pageCosmetic.length > 0) {
    return buildPageException(source, isException, pattern, parsed.options);
  }

  const built = buildRule(pattern, parsed.options, isException);
  if (built.failure) return rejected(built.failure.category ?? category, source, built.failure.reason);
  return accepted(category, source, { rule: built.rule });
}

function splitOptions(text) {
  if (REGEX_PATTERN.test(text)) return { pattern: text, optionsText: null };
  const index = text.lastIndexOf("$");
  if (index === -1) return { pattern: text, optionsText: null };
  return { pattern: text.slice(0, index), optionsText: text.slice(index + 1) };
}

function createOptions() {
  return {
    include: new Set(),
    exclude: new Set(),
    domainType: null,
    initiator: { include: [], exclude: [] },
    request: { include: [], exclude: [] },
    methods: { include: [], exclude: [] },
    matchCase: false,
    important: false,
    document: false,
    pageCosmetic: []
  };
}

function parseOptions(optionsText) {
  const options = createOptions();
  if (optionsText === null) return { options };
  for (const raw of optionsText.split(",")) {
    const problem = applyOption(options, raw.trim());
    if (problem) return { failure: problem };
  }
  return { options };
}

function applyOption(options, option) {
  if (!option) return invalidFailure("Empty filter option");
  const negated = option.startsWith("~");
  const body = negated ? option.slice(1) : option;
  const separator = body.indexOf("=");
  const name = (separator === -1 ? body : body.slice(0, separator)).toLowerCase();
  const value = separator === -1 ? null : body.slice(separator + 1);

  if (Object.hasOwn(UNSUPPORTED_OPTIONS, name)) return UNSUPPORTED_OPTIONS[name];
  if (Object.hasOwn(RESOURCE_TYPE_OPTIONS, name) && value === null) {
    (negated ? options.exclude : options.include).add(RESOURCE_TYPE_OPTIONS[name]);
    return null;
  }

  switch (name) {
    case "document":
    case "doc":
      if (negated || value !== null) return failure(null, "Negated or valued $document is not supported");
      options.document = true;
      return null;
    case "third-party":
    case "3p":
      return setDomainType(options, negated ? "firstParty" : "thirdParty");
    case "first-party":
    case "1p":
      return setDomainType(options, negated ? "thirdParty" : "firstParty");
    case "match-case":
      if (negated) return failure(null, "Negated $match-case is not supported");
      options.matchCase = true;
      return null;
    case "important":
      options.important = true;
      return null;
    case "domain":
    case "from":
      return applyDomainOption(options.initiator, value);
    case "to":
      return applyDomainOption(options.request, value);
    case "method":
      return applyMethodOption(options.methods, value);
    case "elemhide":
    case "ehide":
    case "generichide":
    case "ghide":
      options.pageCosmetic.push(PAGE_COSMETIC_OPTIONS[name]);
      return null;
    default:
      return failure(CATEGORY.UNSUPPORTED_OPTION, `Unknown option "$${name}"`);
  }
}

function setDomainType(options, type) {
  if (options.domainType && options.domainType !== type) {
    return invalidFailure("Conflicting first-party / third-party options");
  }
  options.domainType = type;
  return null;
}

function applyDomainOption(target, value) {
  if (!value) return invalidFailure("Domain option requires a value");
  const domains = parseDomainList(value, "|");
  if (domains.failure) return domains.failure;
  target.include.push(...domains.include);
  target.exclude.push(...domains.exclude);
  return null;
}

function applyMethodOption(methods, value) {
  if (!value) return invalidFailure("$method requires a value");
  for (const raw of value.split("|")) {
    const negated = raw.startsWith("~");
    const name = (negated ? raw.slice(1) : raw).toLowerCase();
    if (!REQUEST_METHODS.has(name)) return invalidFailure(`Unknown request method "${name}"`);
    (negated ? methods.exclude : methods.include).push(name);
  }
  return null;
}

function buildRule(pattern, options, isException) {
  const target = convertPattern(pattern);
  if (target.failure) return target;
  const types = resolveResourceTypes(options, isException);
  if (types.failure) return types;

  const hasPattern = Boolean(target.condition.urlFilter || target.condition.regexFilter);
  const hasPositiveScope = options.initiator.include.length > 0 || options.request.include.length > 0;
  if (!hasPattern && !hasPositiveScope) {
    return { failure: invalidFailure("Filter would match every URL; refusing an overly broad rule") };
  }

  const condition = {
    ...target.condition,
    ...(hasPattern ? { isUrlFilterCaseSensitive: options.matchCase } : {}),
    ...types.condition,
    ...scopeCondition(options)
  };
  return {
    rule: {
      priority: priorityFor(options, isException),
      action: { type: actionFor(options, isException) },
      condition
    }
  };
}

function convertPattern(pattern) {
  if (REGEX_PATTERN.test(pattern)) return convertRegex(pattern.slice(1, -1));
  if (/\s/.test(pattern)) return { failure: invalidFailure("URL pattern contains whitespace") };
  if (!PRINTABLE_ASCII.test(pattern)) return { failure: failure(null, "Non-ASCII URL patterns are not supported") };
  if (pattern.replace(/[*|^]/g, "") === "") return { condition: {} };
  if (pattern.startsWith("||*")) {
    return { failure: failure(null, "Patterns starting with ||* cannot be expressed in declarativeNetRequest") };
  }
  const inner = pattern.replace(/^\|\|?/, "").replace(/\|$/, "");
  if (inner.includes("|")) {
    return { failure: failure(null, "Pipe anchors are only supported at the start or end of a pattern") };
  }
  return { condition: { urlFilter: pattern } };
}

function convertRegex(body) {
  if (UNSUPPORTED_REGEX.test(body)) {
    return { failure: failure(null, "Regex uses lookaround or back-references, which Chrome (RE2) does not support") };
  }
  try {
    new RegExp(body); // syntax check only
  } catch {
    return { failure: invalidFailure("Malformed regular expression") };
  }
  return { condition: { regexFilter: body } };
}

function resolveResourceTypes(options, isException) {
  if (options.document) {
    if (!isException) return { failure: failure(null, "Blocking entire documents ($document) is not supported") };
    if (options.include.size || options.exclude.size) {
      return { failure: failure(null, "$document combined with resource types is not supported") };
    }
    return { condition: { resourceTypes: ["main_frame", "sub_frame"] } };
  }
  if (options.include.size > 0) {
    const types = [...options.include].filter(type => !options.exclude.has(type)).sort();
    return types.length > 0
      ? { condition: { resourceTypes: types } }
      : { failure: invalidFailure("Resource-type options cancel each other out") };
  }
  if (options.exclude.size > 0) {
    // DNR's excludedResourceTypes would otherwise start matching top-level documents.
    return { condition: { excludedResourceTypes: [...options.exclude, "main_frame"].sort() } };
  }
  return { condition: {} };
}

const listProperty = (key, values) => (values.length > 0 ? { [key]: [...new Set(values)].sort() } : {});

function scopeCondition({ domainType, initiator, request, methods }) {
  return {
    ...(domainType ? { domainType } : {}),
    ...listProperty("initiatorDomains", initiator.include),
    ...listProperty("excludedInitiatorDomains", initiator.exclude),
    ...listProperty("requestDomains", request.include),
    ...listProperty("excludedRequestDomains", request.exclude),
    ...listProperty("requestMethods", methods.include),
    ...listProperty("excludedRequestMethods", methods.exclude)
  };
}

function actionFor(options, isException) {
  if (!isException) return "block";
  return options.document ? "allowAllRequests" : "allow";
}

function priorityFor(options, isException) {
  if (options.document) return PRIORITY.DOCUMENT_ALLOW;
  if (isException) return options.important ? PRIORITY.IMPORTANT_ALLOW : PRIORITY.ALLOW;
  return options.important ? PRIORITY.IMPORTANT_BLOCK : PRIORITY.BLOCK;
}

function buildPageException(source, isException, pattern, options) {
  if (!isException) {
    return rejected(CATEGORY.INVALID, source, "$elemhide and $generichide are only valid on exception filters");
  }
  if (hasNonCosmeticOptions(options)) {
    return rejected(CATEGORY.PAGE_EXCEPTION, source, "Combining $elemhide/$generichide with other options is not supported");
  }
  const match = PAGE_EXCEPTION_PATTERN.exec(pattern);
  const domain = match ? normalizeDomain(match[1], { requireDot: false }) : null;
  if (!domain) {
    return rejected(
      CATEGORY.PAGE_EXCEPTION,
      source,
      "Only domain-anchored page exceptions (@@||example.com^$generichide) are supported"
    );
  }
  const type = options.pageCosmetic.includes("elemhide") ? "elemhide" : "generichide";
  return accepted(CATEGORY.PAGE_EXCEPTION, source, { cosmetic: { type, domain } });
}

function hasNonCosmeticOptions(options) {
  return (
    options.include.size > 0 ||
    options.exclude.size > 0 ||
    options.document ||
    options.domainType !== null ||
    options.matchCase ||
    options.important ||
    [options.initiator, options.request, options.methods].some(
      scope => scope.include.length > 0 || scope.exclude.length > 0
    )
  );
}
