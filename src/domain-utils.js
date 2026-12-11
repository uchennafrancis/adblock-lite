// Shared hostname helpers used by the parser, rule compiler, cosmetic engine and UI.

const MAX_DOMAIN_LENGTH = 253;
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Returns the canonical lowercase form of a hostname, or null when the value
 * is not a plain hostname (schemes, paths, ports and wildcards are rejected).
 */
export function normalizeDomain(value, { requireDot = true } = {}) {
  if (typeof value !== "string") return null;
  const domain = value.trim().toLowerCase().replace(/\.$/, "");
  if (domain.length === 0 || domain.length > MAX_DOMAIN_LENGTH) return null;
  if (requireDot && !domain.includes(".")) return null;
  return domain.split(".").every(label => LABEL_PATTERN.test(label)) ? domain : null;
}

export function isValidDomain(value) {
  return normalizeDomain(value) !== null;
}

/** "a.b.example.com" → ["a.b.example.com", "b.example.com", "example.com", "com"] */
export function hostnameCandidates(hostname) {
  const labels = hostname.toLowerCase().split(".").filter(Boolean);
  return labels.map((_, index) => labels.slice(index).join("."));
}

/** Returns the entry in `domains` that covers `hostname` (itself or a parent domain), or null. */
export function findCoveringDomain(hostname, domains) {
  const host = hostname.toLowerCase();
  return domains.find(domain => host === domain || host.endsWith(`.${domain}`)) ?? null;
}

export function isHostCovered(hostname, domains) {
  return findCoveringDomain(hostname, domains) !== null;
}
