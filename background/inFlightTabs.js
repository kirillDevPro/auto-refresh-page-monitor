/**
 * Shared per-tab "reload in flight" lock.
 *
 * A single source of truth so every code path that reloads a tab is serialized against the others:
 * the normal refresh alarm (alarmHandler.handleAlarm) and every recovery reload (navigationRecovery's
 * alarm delivery, stuck-load sweep, and reconnect acceleration all funnel through doRecoveryReload).
 * Without one shared lock a recovery reload triggered directly (not via the alarm dispatcher) could race
 * a normal refresh or another recovery for the same tab and cause a duplicate/aborted reload.
 *
 * tryAcquireTab is atomic in JS's single-threaded model (the has()+set() pair has no await between them),
 * so two interleaved async callers cannot both acquire the same tab.
 */

const inFlight = new Map(); // tabId -> whether this reload has been superseded

/**
 * Try to mark a tab as having a reload in flight.
 * @param {number} tabId
 * @returns {boolean} true if the lock was acquired (caller must release it), false if already held.
 */
export function tryAcquireTab(tabId) {
    if (inFlight.has(tabId)) return false;
    inFlight.set(tabId, false);
    return true;
}

/**
 * Invalidate the current reload if its timer was replaced or cancelled.
 * The owner retains the lock until its own finally block runs.
 * @param {number} tabId
 */
export function cancelPendingReload(tabId) {
    if (inFlight.has(tabId)) inFlight.set(tabId, true);
}

/** @returns {boolean} Whether a newer control superseded this reload. */
export function isReloadCancelled(tabId) {
    return inFlight.get(tabId) === true;
}

/**
 * Release a tab's in-flight lock. Safe to call even if not held.
 * @param {number} tabId
 * @returns {void}
 */
export function releaseTab(tabId) {
    inFlight.delete(tabId);
}

/**
 * Whether a tab currently has a reload in flight.
 * @param {number} tabId
 * @returns {boolean}
 */
export function isTabInFlight(tabId) {
    return inFlight.has(tabId);
}
