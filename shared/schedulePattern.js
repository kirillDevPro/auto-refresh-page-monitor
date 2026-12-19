/**
 * URL grammar shared by the schedule editor and the service worker.
 * The stored pattern stays verbatim. Compare browser-serialized URLs so host
 * case, IDNs, empty paths, escaped characters and default ports agree.
 */

/**
 * Expand a scheme-less target separately for each protocol, since the same
 * explicit port may be the default for only one of them. A trailing '*' is
 * applied after serialization, so a host prefix ends at its root slash.
 * @param {string} pattern - Trimmed schedule input.
 * @returns {{targets: string[], prefix: boolean}|null} null for invalid input.
 */
export function parseSchedulePattern(pattern) {
    if (typeof pattern !== 'string' || !pattern || /\s/.test(pattern)) return null;
    const prefix = pattern.endsWith('*');
    const base = prefix ? pattern.slice(0, -1) : pattern;
    const explicit = /^https?:\/\//i.test(base);
    if (!explicit && /^[a-z][a-z0-9+.-]*:\/\//i.test(base)) return null;
    try {
        const url = new URL(explicit ? base : 'https://' + base);
        // A single-label host such as localhost needs an explicit scheme.
        if (!url.hostname || url.hostname.includes('*') || (!explicit && !url.hostname.includes('.'))) return null;
        const targets = explicit ? [url.href] : [url.href, new URL('http://' + base).href];
        return { targets, prefix };
    } catch {
        return null;
    }
}

/**
 * Keep the original literal prefix semantics for rules stored before URL
 * validation (including a bare '*'). New input always requires a valid URL.
 * @param {string} pattern - Stored, possibly legacy pattern.
 * @returns {{targets: string[], prefix: boolean}|null}
 */
export function readSchedulePattern(pattern) {
    const rule = parseSchedulePattern(pattern);
    if (!rule && typeof pattern === 'string' && pattern.endsWith('*')) {
        return { targets: [pattern.slice(0, -1)], prefix: true };
    }
    return rule;
}

/**
 * Test a serialized tab URL against an exact or trailing-wildcard rule.
 * @param {string} href - The serialized, absolute URL.
 * @param {object|null} rule - Parsed schedule.
 * @returns {boolean}
 */
export function matchesSchedulePattern(href, rule) {
    return !!rule && rule.targets.some(target => rule.prefix ? href.startsWith(target) : href === target);
}
