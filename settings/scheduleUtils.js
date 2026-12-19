/**
 * Pure, dependency-free helpers for scheduled-refresh URL patterns.
 *
 * No chrome.* and no DOM access, so this settings-tree leaf can be imported directly in a
 * Node unit test. Used by settings.scheduledRefreshes.js for exact-duplicate detection
 * (normalizeUrl) and for pattern-overlap detection (schedulePatternsOverlap).
 */
import { parseSchedulePattern, readSchedulePattern, matchesSchedulePattern } from '../shared/schedulePattern.js';

/** Only persist intervals the worker can honor without clamping. */
export function isValidScheduleInterval(seconds) {
    return Number.isInteger(seconds) && seconds >= 30 && seconds <= 86400;
}

/**
 * Validate the three time fields before combining them. Empty fields count
 * as zero, but negative and overflowing components cannot offset each other.
 */
export function parseScheduleTime(hours, minutes, seconds) {
    const parts = [hours, minutes, seconds].map(Number);
    if (parts.some(value => !Number.isInteger(value) || value < 0)) return null;
    const [h, m, s] = parts;
    if (m >= 60 || s >= 60) return null;
    const total = h * 3600 + m * 60 + s;
    return isValidScheduleInterval(total) ? total : null;
}

/**
 * Normalize a URL for exact-duplicate comparison: lowercase it and strip the protocol
 * and a leading "www.". A trailing "*" wildcard is preserved.
 * @param {string} url - The raw URL/pattern to normalize.
 * @returns {string} The normalized string used for exact-duplicate detection.
 */
export function normalizeUrl(url) {
    return url
        .toLowerCase()
        .replace(/^https?:\/\//, '')  // remove protocol
        .replace(/^www\./, '');        // remove leading www.
}

/**
 * Two rules intersect if either matches a concrete target of the other.
 * For two prefixes, the longer prefix is itself such a target.
 * @param {string} a - First pattern.
 * @param {string} b - Second pattern.
 * @returns {boolean}
 */
export function schedulePatternsOverlap(a, b) {
    const first = readSchedulePattern(a);
    const second = readSchedulePattern(b);
    if (!first || !second) return false;
    return first.targets.some(url => matchesSchedulePattern(url, second))
        || second.targets.some(url => matchesSchedulePattern(url, first));
}

/**
 * Validate the same optional-scheme pattern the service worker will use.
 * @param {string} pattern - Trimmed schedule input.
 * @returns {boolean}
 */
export function isValidSchedulePattern(pattern) {
    return parseSchedulePattern(pattern) !== null;
}
