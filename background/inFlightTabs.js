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

const inFlight = new Map();

/**
 * Try to mark a tab as having a reload in flight.
 * @param {number} tabId
 * @param {boolean} [refresh] - A normal refresh owns the next regular alarm.
 * @returns {boolean} true if the lock was acquired (caller must release it), false if already held.
 */
export function tryAcquireTab(tabId, refresh = false) {
    if (inFlight.has(tabId)) return false;
    inFlight.set(tabId, { refresh, cancelled: false, phase: 'preparing' });
    return true;
}

/**
 * A navigation received before the reload request was issued belongs to the
 * page. Skip this attempt but let the owner rearm its consumed alarm.
 */
export function interruptPreparingReload(tabId) {
    const owner = inFlight.get(tabId);
    if (!owner || owner.phase === 'issued') return false;
    owner.phase = 'interrupted';
    return true;
}

/** Claim the next load only after all asynchronous target checks succeeded. */
export function claimReloadStart(tabId) {
    const owner = inFlight.get(tabId);
    if (owner?.phase !== 'preparing' || owner.cancelled) return false;
    owner.phase = 'issued';
    return true;
}

/**
 * Invalidate the current reload if its timer was replaced or cancelled.
 * The owner retains the lock until its own finally block runs.
 * @param {number} tabId
 */
export function cancelPendingReload(tabId) {
    const owner = inFlight.get(tabId);
    if (owner) owner.cancelled = true;
}

/** @returns {boolean} Whether a newer control superseded this reload. */
export function isReloadCancelled(tabId) {
    return inFlight.get(tabId)?.cancelled === true;
}

/** Recovery owns a separate alarm and must not prevent startup repair. */
export function isRefreshInFlight(tabId) {
    const owner = inFlight.get(tabId);
    return !!owner?.refresh && !owner.cancelled;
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
