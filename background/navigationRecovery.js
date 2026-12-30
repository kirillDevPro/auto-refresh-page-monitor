/**
 * Provides opt-in auto-recovery for monitored tabs whose main-frame page load fails or hangs.
 *
 * Uses chrome.webNavigation, an optional permission requested at runtime from a user gesture when
 * the user enables recovery. When the permission is absent, this module leaves all other refresh
 * features untouched and no navigation listeners are registered.
 *
 * Detection is gated to main-frame http(s) URLs on active, unpaused tabs whose recoverMode resolves
 * on. Recoverable onErrorOccurred failures schedule a backed-off reload, onCommitted writes the
 * stuck-load marker, and onCompleted resets the marker, retry record, and pending recovery alarm.
 *
 * Reload state is persisted per tab in chrome.storage.local and uses one-shot recover_tab_<id> alarms
 * following a fixed backoff schedule (RECOVERY_BACKOFF_SCHEDULE_SECONDS, jittered) that never gives up:
 * after the schedule is exhausted it keeps retrying at the last step (every 30 min) until a load succeeds.
 *
 * On a network reconnect, pending recoveries are fast-forwarded (accelerateRecoveriesOnReconnect) so a
 * tab that failed while offline reloads as soon as connectivity returns rather than waiting out the
 * remaining backoff - driven by a top-level 'online' listener (worker alive) and checkReconnect() on the
 * keepalive tick using a persisted online baseline, covering the suspended/terminated worker (since
 * 'online' does not wake a dormant MV3 service worker).
 */
import { getTabState, updateTabStorageAndState, serializeTabUpdates } from './state.js';
import { resolveRecoverMode, ensureGlobalSettingsLoaded, isAllowedByUrlRules } from './settings.js';
import { isRefreshableUrl } from './scheduler.js';
import { scheduleAlarm, scheduleTabRefresh } from './alarmUtils.js';
import { tryAcquireTab, releaseTab, isReloadCancelled } from './inFlightTabs.js';
import { prepareReload, clearReloadMarker } from './reload.js';
import { applyJitter } from './jitter.js';
import { updateIcon, isTabClosed, markTabAsClosed } from './iconController.js';
import { isTabNotFoundError } from './actionUtils.js';
import {
    RECOVER_ALARM_PREFIX,
    recoverAlarmName,
    tabAlarmName,
    clampInterval,
    RECOVERY_BACKOFF_SCHEDULE_SECONDS,
    RECOVERY_BACKOFF_JITTER_PERCENT,
    STUCK_LOAD_TIMEOUT_SECONDS
} from './constants.js';

// Injected activity-log writer, set by initializeNavigationRecovery.
let logActivityFunc;
// Prevents duplicate webNavigation listeners across startup and runtime permission grants.
let webNavListenersRegistered = false;
// Re-entrancy guard for overlapping keepalive stuck-load sweeps.
let stuckCheckInProgress = false;
// Re-entrancy guard for overlapping reconnect-acceleration sweeps.
let reconnectInProgress = false;
// All work belonging to one failed navigation shares a cancellation signal.
// A successful load invalidates even the events still waiting for the tab queue.
const pendingRecoveries = new Map();
const completionCleanup = new Map();
// chrome.storage.local key holding the last observed navigator.onLine value (boolean). Persisted (not
// in-memory) so an offline->online transition is still detected after the MV3 service worker was fully
// torn down between keepalive ticks (the common case), not only while it stayed alive.
const LAST_ONLINE_KEY = 'pau_last_online';

// net::ERR_* values that must NOT trigger a reload (a reload would fight the user or loop forever).
// ERR_BLOCKED_* and ERR_CERT_* are matched by prefix in isRecoverableError, not listed here.
const NON_RETRYABLE_ERRORS = new Set([
    'net::ERR_ABORTED',                       // user cancelled or a new navigation superseded this one
    'net::ERR_CACHE_MISS',                    // benign back/forward POST re-submit prompt
    'net::ERR_UNSAFE_REDIRECT',               // structural, will not self-heal
    'net::ERR_INVALID_REDIRECT',              // structural
    'net::ERR_TOO_MANY_REDIRECTS',            // reloading just repeats the loop
    'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH' // server misconfig, not transient
]);

/**
 * Storage key for a tab's recovery retry record ({count, nextAt?, issued?}). `issued` marks a retry
 * whose reload Chrome has accepted, so a tab that still loads at nextAt is waiting for that request.
 * @param {number} tabId
 * @returns {string}
 */
function recoveryRecordKey(tabId) {
    return `tab_${tabId}_recovery`;
}

/**
 * Storage key for a tab's "main-frame load started" timestamp (the stuck-load marker).
 * @param {number} tabId
 * @returns {string}
 */
function loadStartedKey(tabId) {
    return `tab_${tabId}_loadStartedAt`;
}

/**
 * Decide whether a webNavigation.onErrorOccurred error warrants an auto-reload.
 * Defaults to TRUE for genuine network errors (so new net::ERR_* codes are handled), excluding the
 * explicit non-retryable set and the ERR_BLOCKED and ERR_CERT families (interstitials/blocks a reload
 * cannot clear).
 * @param {string} error - the details.error string (e.g. 'net::ERR_NAME_NOT_RESOLVED')
 * @returns {boolean}
 */
function isRecoverableError(error) {
    if (typeof error !== 'string' || !error.startsWith('net::')) return false;
    if (NON_RETRYABLE_ERRORS.has(error)) return false;
    if (error.startsWith('net::ERR_CERT')) return false;
    if (error.startsWith('net::ERR_BLOCKED')) return false;
    return true;
}

/**
 * Read a tab's recovery retry record, defaulting to {count: 0} when absent or on error.
 * @param {number} tabId
 * @returns {Promise<{count: number, nextAt?: number, issued?: boolean}>}
 */
async function getRecoveryRecord(tabId) {
    try {
        const key = recoveryRecordKey(tabId);
        const stored = await chrome.storage.local.get(key);
        return stored[key] || { count: 0 };
    } catch (e) {
        return { count: 0 };
    }
}

/**
 * Capture the current navigation before the first await. Jobs release the
 * per-tab entry on exit so neither completed nor closed tabs accumulate.
 * @param {Function} operation - Receives tabId, a validity check and its arguments.
 * @returns {Function} The cancellable operation.
 */
function trackRecovery(operation) {
    return async (tabId, ...args) => {
        const batch = pendingRecoveries.get(tabId) || { jobs: 0 };
        pendingRecoveries.set(tabId, batch);
        batch.jobs++;
        const isCurrent = () => pendingRecoveries.get(tabId) === batch;
        try {
            // An error arriving after a completion belongs to the next load.
            // Let the earlier cleanup finish before inspecting its old alarm.
            if (completionCleanup.has(tabId)) await completionCleanup.get(tabId);
            if (!isCurrent()) return;
            return await operation(tabId, isCurrent, ...args);
        } finally {
            if (--batch.jobs === 0 && isCurrent()) pendingRecoveries.delete(tabId);
        }
    };
}

/**
 * Persist a retry before arming its one-shot. Retry a transient storage error
 * once so a single failure cannot leave an unrecognizable alarm.
 * @param {number} tabId
 * @param {{count: number, nextAt?: number, issued?: boolean}} record
 * @param {Function} isCurrent - Whether the failed load is still current.
 * @returns {Promise<boolean>} False if the load completed during the write.
 */
async function setRecoveryRecord(tabId, record, isCurrent) {
    if (!isCurrent()) return false;
    const update = { [recoveryRecordKey(tabId)]: record };
    try {
        await chrome.storage.local.set(update);
    } catch {
        if (!isCurrent()) return false;
        await chrome.storage.local.set(update);
    }
    if (isCurrent()) return true;
    await chrome.storage.local.remove(recoveryRecordKey(tabId));
    return false;
}

/**
 * Clear a tab's stuck-load marker (best-effort). The recovery retry record is left intact.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function clearLoadMarker(tabId) {
    try {
        await chrome.storage.local.remove(loadStartedKey(tabId));
    } catch (e) {
        // Best-effort cleanup; stale markers are guarded by fresh tab state checks.
    }
}

/**
 * Reset all recovery state for a tab after a SUCCESSFUL load: clear the pending recovery alarm, the
 * retry record and the stuck marker, so a future failure starts the backoff schedule fresh. Exported as
 * the per-tab teardown is otherwise handled inline by alarmUtils.clearTabAlarms (stop/close/deactivate).
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function resetRecovery(tabId) {
    try {
        await chrome.alarms.clear(recoverAlarmName(tabId));
    } catch (e) {
        // Best-effort alarm cleanup; storage cleanup below is the durable reset.
    }
    try {
        await chrome.storage.local.remove([recoveryRecordKey(tabId), loadStartedKey(tabId)]);
    } catch (e) {
        // Best-effort storage cleanup; callers re-check state before any later reload.
    }
}

/**
 * Record a failed/stuck load for a tab and arm a one-shot recovery alarm at the next backoff delay.
 * De-duped against an already-pending recovery alarm so a burst of error events for the same outage
 * counts once. Recovery NEVER gives up: it walks RECOVERY_BACKOFF_SCHEDULE_SECONDS and then keeps
 * retrying at the last step (every 30 min) until a successful load resets the record.
 * @param {number} tabId
 * @param {string} url - the URL whose load failed (for the activity log)
 * @param {string} reason - the net::ERR_* code, 'stuck-load' or 'no-response'
 * @param {{startedAt?: number, nextAt?: number}} [observed] - Load marker and retry deadline seen by the sweep.
 * @returns {Promise<void>}
 */
const registerFailure = trackRecovery(serializeTabUpdates(async (tabId, isCurrent, url, reason, observed) => {
    if (!isCurrent() || !await ensureGlobalSettingsLoaded('navigationError')) return;
    const settings = await getTabState(tabId);
    if (!settings.isActive || settings.isPaused || !resolveRecoverMode(settings.recoverMode)) return;
    if (observed) {
        // The load may have been answered, finished or replaced since the sweep
        // took its snapshot. Compare inside the same queue as recordLoadStart.
        const key = loadStartedKey(tabId);
        const live = await chrome.storage.local.get(key);
        const { nextAt } = await getRecoveryRecord(tabId);
        if (live[key] !== observed.startedAt || nextAt !== observed.nextAt || !isCurrent()) return;
    }
    if (!isAllowedByUrlRules(url)) {
        await resetRecovery(tabId);
        return;
    }
    // De-dupe: a recovery reload is already scheduled, so this failure belongs to the same outage burst.
    // Durable across SW suspension (unlike an in-memory guard), since the alarm lives in chrome.alarms.
    if (await chrome.alarms.get(recoverAlarmName(tabId))) return;

    const record = await getRecoveryRecord(tabId);

    // The failing load has resolved into an error; drop its stuck marker (the recovery reload's own
    // onCommitted sets a fresh one).
    await clearLoadMarker(tabId);

    const prevCount = record.count || 0;
    const attempt = prevCount + 1;
    // Index into the schedule, clamped at the last step so once it is exhausted recovery keeps retrying
    // at the final delay (every 30 min) instead of giving up.
    const idx = Math.min(prevCount, RECOVERY_BACKOFF_SCHEDULE_SECONDS.length - 1);
    const delaySeconds = applyJitter(RECOVERY_BACKOFF_SCHEDULE_SECONDS[idx], RECOVERY_BACKOFF_JITTER_PERCENT);
    // Stored count clamps at the schedule length so the integer stops growing on the 30-min plateau
    // (it is only ever used as the clamped schedule index above).
    const nextCount = Math.min(attempt, RECOVERY_BACKOFF_SCHEDULE_SECONDS.length);
    if (!await setRecoveryRecord(tabId, { count: nextCount, nextAt: Date.now() + delaySeconds * 1000 }, isCurrent)) return;
    await scheduleAlarm(recoverAlarmName(tabId), delaySeconds, { initialDelaySeconds: delaySeconds, oneShot: true });
    if (!isCurrent()) {
        await chrome.alarms.clear(recoverAlarmName(tabId));
        return;
    }
    if (logActivityFunc) {
        logActivityFunc(tabId, `Auto-recovery: load failed (${reason}); reload attempt ${attempt} in ~${Math.round(delaySeconds)}s: ${url}`);
    }
}));

/**
 * A normal one-shot may be consumed while recovery owns the reload lock.
 * Restore it without the watchdog grace period, provided the last-armed
 * stamp still exists. Keep an existing periodic or one-shot deadline.
 * @param {number} tabId - The recovering tab.
 */
const restoreRefreshAlarmIfConsumed = serializeTabUpdates(async tabId => {
    if (isTabClosed(tabId) || isReloadCancelled(tabId)) return;
    try {
        const settings = await getTabState(tabId);
        if (!settings.isActive || settings.isPaused || !settings.interval) return;
        const name = tabAlarmName(tabId);
        if (await chrome.alarms.get(name)) return;
        const key = `tab_${tabId}_lastArmed`;
        const stored = await chrome.storage.local.get(key);
        if (!stored[key]) return;
        const interval = clampInterval(settings.interval);
        await scheduleTabRefresh(name, interval, settings.jitterMode, { jitterPercent: settings.jitterPercent });
        const fresh = await getTabState(tabId);
        if (!fresh.isActive || fresh.isPaused || !fresh.interval) return;
        fresh.interval = interval;
        await updateTabStorageAndState(tabId, fresh);
        if (logActivityFunc) {
            logActivityFunc(tabId, `Restored normal refresh timer consumed during auto-recovery (${interval}s)`);
        }
    } catch (error) {
        // The orphan watchdog can still repair the timer on a later tick.
        console.warn(`restoreRefreshAlarmIfConsumed failed for tab ${tabId}:`, error.message);
    }
});

/**
 * Perform a recovery reload of a tab, serialized through the shared per-tab in-flight lock so it cannot
 * race a normal refresh fire (alarmHandler) or another recovery path (alarm delivery, the stuck-load
 * sweep, reconnect acceleration). If another reload for this tab is already running, this is a no-op:
 * the recovery record persists and the watchdog / a fresh onErrorOccurred will retry. The actual work is
 * in doRecoveryReloadImpl.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
async function doRecoveryReload(tabId) {
    if (isTabClosed(tabId)) return;
    if (!tryAcquireTab(tabId)) return;
    try {
        await doRecoveryReloadImpl(tabId);
    } finally {
        // Even a cancelled attempt can have consumed a concurrent refresh.
        try {
            await restoreRefreshAlarmIfConsumed(tabId);
        } finally {
            releaseTab(tabId);
        }
    }
}

/** Claim a consumed one-shot and leave a watchdog deadline while holding the state queue. */
const claimRecovery = serializeTabUpdates(async (tabId, isCurrent) => {
    // A real one-shot was consumed before dispatch. A live alarm here is
    // a newer attempt, which must retain its own backoff and record.
    if (isReloadCancelled(tabId) || await chrome.alarms.get(recoverAlarmName(tabId))) return;
    const record = await getRecoveryRecord(tabId);
    if (!(record.count > 0)) return;
    record.nextAt = Date.now() + STUCK_LOAD_TIMEOUT_SECONDS * 1000;
    delete record.issued;
    if (!await setRecoveryRecord(tabId, record, isCurrent)) return;
    // A marker left by the load this retry replaces must not count against the retry.
    await clearLoadMarker(tabId);
    return record;
});

/** Record that Chrome accepted the reload, unless the page has already completed or failed. */
const markRetryIssued = serializeTabUpdates(async (tabId, isCurrent, { count, nextAt }) => {
    const live = await getRecoveryRecord(tabId);
    if (live.count !== count || live.nextAt !== nextAt) return;
    await setRecoveryRecord(tabId, { count, nextAt, issued: true }, isCurrent);
});

/**
 * Inner recovery reload, run while holding the per-tab in-flight lock (see doRecoveryReload). Re-validates
 * that the tab is still a monitored, recovery-enabled, refreshable tab (recovery may have been turned off,
 * or the tab stopped/paused, during the backoff wait), then hard-reloads it. Sets isAutoRefresh first so
 * tabLifecycle's 'complete' handler does not reset the normal refresh timer.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
const doRecoveryReloadImpl = trackRecovery(async (tabId, isCurrent) => {
    // If the optional webNavigation permission was revoked while this recovery was pending (the
    // namespace goes undefined on revoke), the feature is off - honor the opt-in boundary: do NOT
    // reload, and clear the leftover record/alarm so a stale recovery can't fire after revocation.
    if (!chrome.webNavigation) {
        await resetRecovery(tabId);
        return;
    }

    if (!await ensureGlobalSettingsLoaded('recovery')) return;
    const record = await claimRecovery(tabId, isCurrent);
    if (!record) return;
    const stillPending = async () => {
        const current = await getRecoveryRecord(tabId);
        return isCurrent() && current.count === record.count && current.nextAt === record.nextAt
            && !await chrome.alarms.get(recoverAlarmName(tabId));
    };

    try {
        const target = await prepareReload(tabId, stillPending);
        if (!isCurrent()) {
            await clearReloadMarker(tabId);
            return;
        }
        if (!target || isReloadCancelled(tabId) || isTabClosed(tabId)) {
            if (await stillPending()) await resetRecovery(tabId);
            return;
        }
        // Never hold the state queue while Chrome reloads the page.
        await chrome.tabs.reload(tabId, { bypassCache: true });
        // Without the mark an unanswered retry is only issued once more.
        await markRetryIssued(tabId, isCurrent, record).catch(() => {});
        if (!isReloadCancelled(tabId)) {
            await updateIcon(tabId, 'updated');
            setTimeout(() => {
                if (!isTabClosed(tabId)) updateIcon(tabId, 'active').catch(() => {});
            }, 2000);
        }
        if (logActivityFunc) logActivityFunc(tabId, `Auto-recovery: reloaded after failed load: ${target.url}`);
    } catch (error) {
        if (isTabNotFoundError(error)) markTabAsClosed(tabId);
        await clearReloadMarker(tabId);
        if (await stillPending()) await resetRecovery(tabId);
        if (logActivityFunc) logActivityFunc(tabId, `Auto-recovery reload failed (${error.message})`);
    }
});

/**
 * Handle a fired recovery alarm (recover_tab_<id>), routed here by alarmHandler's onAlarm dispatcher.
 * Parses the tab id and performs the recovery reload. The retry counter was already incremented when
 * the alarm was scheduled, so this only reloads; success/failure of the reload drives the next step
 * via onCompleted/onErrorOccurred.
 * @param {chrome.alarms.Alarm} alarm
 * @returns {Promise<void>}
 */
export async function handleRecoveryAlarm(alarm) {
    try {
        if (!alarm || typeof alarm.name !== 'string' || !alarm.name.startsWith(RECOVER_ALARM_PREFIX)) return;
        const tabId = parseInt(alarm.name.slice(RECOVER_ALARM_PREFIX.length), 10);
        if (!Number.isInteger(tabId) || tabId <= 0) return;
        await doRecoveryReload(tabId);
    } catch (e) {
        console.error('handleRecoveryAlarm error:', e);
    }
}

/** Track the marker across a concurrent completion, including a delayed storage write. */
const recordLoadStart = trackRecovery(serializeTabUpdates(async (tabId, isCurrent, url) => {
    if (!await ensureGlobalSettingsLoaded('committed') || !isAllowedByUrlRules(url)) return;
    const settings = await getTabState(tabId);
    if (!settings.isActive || settings.isPaused || !resolveRecoverMode(settings.recoverMode) || !isCurrent()) return;
    await chrome.storage.local.set({ [loadStartedKey(tabId)]: Date.now() });
    if (!isCurrent()) await clearLoadMarker(tabId);
}));

/**
 * webNavigation.onCommitted handler that records the start of a main-frame load for a monitored,
 * recovery-enabled tab so the stuck-load sweep can detect a load that never completes/errors.
 * @param {chrome.webNavigation.WebNavigationFramedCallbackDetails} details
 * @returns {Promise<void>}
 */
async function handleCommitted(details) {
    try {
        if (details.frameId !== 0 || !isRefreshableUrl(details.url)) return;
        await recordLoadStart(details.tabId, details.url);
    } catch (e) {
        // Navigation event handlers must never throw.
    }
}

/**
 * Invalidate outstanding navigation work before any await. The next failure
 * must wait for all older cleanups, including overlapping completions.
 * @param {number} tabId
 * @returns {Promise<void>}
 */
export async function cancelTabRecovery(tabId) {
    pendingRecoveries.delete(tabId);
    const previous = completionCleanup.get(tabId);
    const current = getTabState(tabId).then(settings => {
        if (settings.isActive) return resetRecovery(tabId);
    }).catch(() => {}); // Navigation listeners must not reject.
    const cleanup = previous ? Promise.all([previous, current]) : current;
    completionCleanup.set(tabId, cleanup);
    try {
        await cleanup;
    } finally {
        if (completionCleanup.get(tabId) === cleanup) completionCleanup.delete(tabId);
    }
}

/** A successful main-frame load resets recovery and the stuck-load marker. */
function handleCompleted(details) {
    if (details.frameId !== 0 || !isRefreshableUrl(details.url)) return;
    return cancelTabRecovery(details.tabId);
}

/** Return the marker only if the page did not finish during the storage read. */
const readLoadStart = trackRecovery(async (tabId, isCurrent) => {
    const key = loadStartedKey(tabId);
    const stored = await chrome.storage.local.get(key);
    return isCurrent() ? stored[key] : undefined;
});

/**
 * webNavigation.onErrorOccurred handler. Acts only on a recoverable main-frame
 * network error for a monitored, recovery-enabled tab; schedules a backed-off reload (never-give-up schedule).
 * @param {chrome.webNavigation.WebNavigationFramedErrorCallbackDetails} details
 * @returns {Promise<void>}
 */
async function handleErrorOccurred(details) {
    try {
        if (details.frameId !== 0 || !isRefreshableUrl(details.url)) return;
        if (!isRecoverableError(details.error)) return;
        await registerFailure(details.tabId, details.url, details.error);
    } catch (e) {
        console.error('handleErrorOccurred error:', e);
    }
}

/** Reissue a lost retry, or schedule a new attempt for a confirmed stuck load. */
async function checkTabLoad(tab, now, timeoutMs) {
    if (!tab || !Number.isInteger(tab.id) || tab.id <= 0) return;
    if (!isRefreshableUrl(tab.url)) return;
    const settings = await getTabState(tab.id);
    if (!settings || !settings.isActive || settings.isPaused) return;
    if (!resolveRecoverMode(settings.recoverMode)) return;

    if (await chrome.alarms.get(recoverAlarmName(tab.id))) return; // The next retry is already scheduled.
    const record = await getRecoveryRecord(tab.id);
    const startedAt = await readLoadStart(tab.id);
    if ((record.count || 0) > 0 && !startedAt) {
        // Recovery already underway. Re-issue a recovery reload whose one-shot alarm was lost to
        // a worker restart (nextAt passed, no alarm); otherwise leave it to the webNavigation
        // events. Once the retry has committed, its marker shows that it was not lost: a hanging
        // retry then counts as the next failure below, so the backoff keeps growing.
        if (record.nextAt && record.nextAt <= now) {
            // A request the server never answers does not commit, so it leaves no marker either.
            // The tab still loads past the deadline of an issued retry: count that as a failure too.
            if (record.issued && tab.status === 'loading') {
                await registerFailure(tab.id, tab.url, 'no-response', { startedAt, nextAt: record.nextAt });
                return;
            }
            if (logActivityFunc) {
                logActivityFunc(tab.id, `Auto-recovery: re-issuing a recovery reload lost to a worker restart: ${tab.url}`);
            }
            await doRecoveryReload(tab.id);
        }
        return;
    }

    if (!startedAt || (now - startedAt) < timeoutMs) return;

    if (logActivityFunc) {
        logActivityFunc(tab.id, `Auto-recovery: load appears stuck (>${STUCK_LOAD_TIMEOUT_SECONDS}s): ${tab.url}`);
    }
    await registerFailure(tab.id, tab.url, 'stuck-load', { startedAt, nextAt: record.nextAt });
}

/**
 * Keepalive-tick sweep (routed from alarmHandler), doing two jobs for monitored, recovery-enabled,
 * active/unpaused tabs:
 *   1. Orphan-recovery watchdog: if a recovery is in progress (record.count > 0) whose backoff time
 *      (record.nextAt) has passed but no recover_tab_<id> alarm exists, the
 *      one-shot alarm was lost, most likely because the MV3 service worker was killed between the alarm
 *      firing and the reload, so re-issue the reload. This is what makes the persisted nextAt load-bearing
 *      and prevents a failed tab from staying broken forever after a worker restart.
 *   2. Stuck-load detection: a main-frame load, including a retry, that committed but never
 *      completed/errored within STUCK_LOAD_TIMEOUT_SECONDS is treated as hung and recovered at the
 *      next backoff step. So is a retry the server has not answered within that time.
 * A retry that committed recently is left alone, so the sweep can't pile a second recovery onto a
 * reload that is still loading. No-op when the webNavigation permission is absent.
 * @returns {Promise<void>}
 */
export async function checkStuckLoads() {
    if (!chrome.webNavigation) return;
    if (stuckCheckInProgress) return;
    stuckCheckInProgress = true;
    try {
        if (!await ensureGlobalSettingsLoaded('stuckLoads')) return;
        const tabs = await chrome.tabs.query({});
        const now = Date.now();
        const timeoutMs = STUCK_LOAD_TIMEOUT_SECONDS * 1000;
        for (const tab of tabs) {
            try {
                await checkTabLoad(tab, now, timeoutMs);
            } catch (error) {
                console.warn(`Load check failed for tab ${tab?.id}:`, error.message);
            }
        }
    } catch (e) {
        console.error('checkStuckLoads error:', e);
    } finally {
        stuckCheckInProgress = false;
    }
}

/**
 * Fast-forward every monitored tab with a pending recovery so it retries IMMEDIATELY instead of
 * waiting out the remaining backoff delay - invoked when the browser comes back online. Walks live
 * tabs like checkStuckLoads and, for a refreshable, active, unpaused, recovery-enabled tab whose
 * retry record is already underway (count > 0), accelerates it unless a reload is currently in flight:
 *   - alarm pending  -> waiting out its backoff: clear the one-shot alarm and reload immediately (the main case);
 *   - no alarm, nextAt PASSED -> overdue/lost: reload immediately (also covered by the keepalive watchdog);
 *   - no alarm, nextAt FUTURE -> reload in flight: skip (mirrors checkStuckLoads, avoids a double reload).
 * No-op without the webNavigation permission (recovery is off). doRecoveryReload re-validates state and
 * moves nextAt to the in-flight deadline, so a concurrent keepalive sweep won't pile on.
 * @returns {Promise<void>}
 */
export async function accelerateRecoveriesOnReconnect() {
    if (!chrome.webNavigation) return;
    if (reconnectInProgress) return;
    reconnectInProgress = true;
    try {
        if (!await ensureGlobalSettingsLoaded('reconnect')) return;
        const tabs = await chrome.tabs.query({});
        const now = Date.now();
        for (const tab of tabs) {
            if (!tab || !Number.isInteger(tab.id) || tab.id <= 0) continue;
            if (!isRefreshableUrl(tab.url)) continue;
            const settings = await getTabState(tab.id);
            if (!settings || !settings.isActive || settings.isPaused) continue;
            if (!resolveRecoverMode(settings.recoverMode)) continue;

            const record = await getRecoveryRecord(tab.id);
            if ((record.count || 0) <= 0) continue; // No recovery underway for this tab.

            const pendingAlarm = await chrome.alarms.get(recoverAlarmName(tab.id));
            // A recovery reload in flight (no alarm, future deadline) must not be reloaded again on top
            // of one still loading; mirror the checkStuckLoads guard and skip it.
            if (!pendingAlarm && record.nextAt && record.nextAt > now) continue;
            // Otherwise it is waiting out its backoff (alarm pending) or overdue/lost: retry immediately. Drop the
            // pending one-shot first so its original backoff fire can't double with the reload below.
            if (pendingAlarm) {
                try { await chrome.alarms.clear(recoverAlarmName(tab.id)); } catch (e) { /* best-effort */ }
            }
            if (logActivityFunc) {
                logActivityFunc(tab.id, `Auto-recovery: network reconnected, retrying now instead of waiting: ${tab.url}`);
            }
            await doRecoveryReload(tab.id);
        }
    } catch (e) {
        console.error('accelerateRecoveriesOnReconnect error:', e);
    } finally {
        reconnectInProgress = false;
    }
}

/**
 * Keepalive-tick reconnect detector (routed from alarmHandler). Compares navigator.onLine against the
 * last observed value PERSISTED in chrome.storage.local and, on an offline->online transition, fast-forwards
 * pending recoveries. This is the suspended/terminated-worker counterpart to the top-level 'online' listener
 * (which fires only while the worker is alive): because the baseline is persisted, the transition is still
 * detected after the MV3 worker was fully torn down between ticks. An absent baseline (first ever tick /
 * cleared storage) is treated as "not offline", so a cold start never counts as a reconnect. No-op without
 * the webNavigation permission.
 * @returns {Promise<void>}
 */
export async function checkReconnect() {
    if (!chrome.webNavigation) return;
    let online = true;
    try {
        online = (typeof navigator !== 'undefined' && 'onLine' in navigator) ? navigator.onLine : true;
    } catch (e) {
        online = true; // Assume online if the API is unavailable; never block recovery on a probe error.
    }
    let prev;
    try {
        const stored = await chrome.storage.local.get(LAST_ONLINE_KEY);
        prev = stored[LAST_ONLINE_KEY];
    } catch (e) {
        prev = undefined;
    }
    // Persist the current state first so the NEXT tick has an accurate baseline even across a worker
    // teardown. prev===undefined (first tick / cleared storage) is "not offline", so a cold start is
    // never mistaken for a reconnect.
    try {
        await chrome.storage.local.set({ [LAST_ONLINE_KEY]: online });
    } catch (e) {
        // best-effort persistence; the next tick re-reads and re-writes.
    }
    if (prev === false && online) {
        await accelerateRecoveriesOnReconnect();
    }
}

/**
 * Register the webNavigation listeners, but only if the optional permission is granted (the namespace
 * is undefined otherwise). Idempotent. Called synchronously at init (first turn of the SW event loop,
 * so a granted permission can wake a dormant SW) and again on a runtime grant.
 * @returns {void}
 */
function registerWebNavListeners() {
    if (webNavListenersRegistered || !chrome.webNavigation) return;
    chrome.webNavigation.onCommitted.addListener(handleCommitted);
    chrome.webNavigation.onCompleted.addListener(handleCompleted);
    chrome.webNavigation.onErrorOccurred.addListener(handleErrorOccurred);
    webNavListenersRegistered = true;
    console.log('navigationRecovery: webNavigation listeners registered');
}

/**
 * Remove the webNavigation listeners after the permission is revoked.
 * @returns {void}
 */
function unregisterWebNavListeners() {
    if (!webNavListenersRegistered) return;
    // ALWAYS reset the flag, even when chrome.webNavigation is already undefined (the namespace goes away
    // on revoke - the very state this runs in). Leaving the flag true would make a later re-grant's
    // registerWebNavListeners() early-return, silently keeping auto-recovery disabled after re-grant.
    // Only attempt removeListener while the namespace still exists (on revoke Chrome already drops them).
    if (chrome.webNavigation) {
        try {
            chrome.webNavigation.onCommitted.removeListener(handleCommitted);
            chrome.webNavigation.onCompleted.removeListener(handleCompleted);
            chrome.webNavigation.onErrorOccurred.removeListener(handleErrorOccurred);
        } catch (e) {
            // best-effort
        }
    }
    webNavListenersRegistered = false;
    console.log('navigationRecovery: webNavigation listeners removed (permission revoked)');
}

/**
 * Wire injected dependencies and register navigation/permission listeners. Must run synchronously in
 * the service worker's first event-loop turn (called from background.js alongside the other module
 * initializers) so that, when the webNavigation permission is already granted, its events can wake a
 * dormant SW. A runtime grant/revoke is handled via chrome.permissions.onAdded/onRemoved. Also
 * registers self online/offline listeners so a network reconnect fast-forwards pending recoveries.
 * @param {{logActivity: function(number|null, string):void}} dependencies
 * @returns {void}
 */
export function initializeNavigationRecovery(dependencies) {
    logActivityFunc = dependencies.logActivity;

    registerWebNavListeners();

    // Network reconnect: when the browser comes back online, fast-forward pending recoveries
    // instead of waiting out their backoff. These events fire only while the worker is alive; the
    // suspended-worker case is covered by checkReconnect() on the keepalive tick. Registered
    // unconditionally - accelerateRecoveriesOnReconnect no-ops without the webNavigation permission.
    self.addEventListener('online', () => {
        chrome.storage.local.set({ [LAST_ONLINE_KEY]: true }).catch(() => {});
        accelerateRecoveriesOnReconnect().catch(e => console.error('online handler error:', e));
    });
    self.addEventListener('offline', () => {
        // Persist offline so a later keepalive tick (even after a worker teardown) sees the transition.
        chrome.storage.local.set({ [LAST_ONLINE_KEY]: false }).catch(() => {});
    });

    if (chrome.permissions && chrome.permissions.onAdded) {
        chrome.permissions.onAdded.addListener((perms) => {
            if (perms && Array.isArray(perms.permissions) && perms.permissions.includes('webNavigation')) {
                registerWebNavListeners();
            }
        });
    }
    if (chrome.permissions && chrome.permissions.onRemoved) {
        chrome.permissions.onRemoved.addListener((perms) => {
            if (perms && Array.isArray(perms.permissions) && perms.permissions.includes('webNavigation')) {
                unregisterWebNavListeners();
            }
        });
    }
}
