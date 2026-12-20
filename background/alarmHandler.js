/**
 * Handles chrome.alarms events for refresh, recovery, and service-worker keepalive work.
 *
 * Per-tab refresh alarms reload tabs after whitelist/blacklist checks, scheduled-rule live-URL
 * checks, the global smart-pause gate, and per-tab cache-mode resolution. Recovery alarms are
 * routed to navigationRecovery, whose recovery reload wrapper acquires the shared inFlightTabs lock.
 * The keepalive alarm also runs missed-alarm, orphaned-alarm, stuck-load, and reconnect sweeps.
 */
import { getGlobalAppSettings, resolveBypassCache, isGlobalSettingsLoaded, ensureGlobalSettingsLoaded, isAllowedByUrlRules } from './settings.js';
import { getTabState, updateTabStorageAndState, serializeTabUpdates } from './state.js';
import { updateIcon, markTabAsClosed, isTabClosed, ensureBadgeTimer } from './iconController.js';
import { scheduleTabRefresh } from './alarmUtils.js';
import { tryAcquireTab, releaseTab, isReloadCancelled, isTabInFlight } from './inFlightTabs.js';
import { prepareReload } from './reload.js';
import { isRefreshableUrl, predatesTimerTransfer, restoredPageUrl } from './timerSession.js';
import { isUserActive, isTabFocused } from './activityGuard.js';
import { ALARM_NAMES, TAB_ALARM_PREFIX, RECOVER_ALARM_PREFIX, tabAlarmName, clampInterval } from './constants.js';
import { handleKeepaliveAlarm } from './lifecycle.js';
import { isTabNotFoundError } from './actionUtils.js';

// Dependencies injected by initializeAlarmHandler.
let playNotificationSoundFunc;
let logActivityFunc;
let cleanupRefresherFunc;
let statisticsCollectorInstance;
// Returns true if the URL matches at least one enabled scheduled rule.
// Injected from scheduler.js - needed so a scheduled tab that drifted via SPA navigation
// onto a non-matching page does not keep reloading (see handleAlarm).
let urlMatchesAnyEnabledScheduleFunc;
// Deactivates a scheduled tab (clear the alarm + reset state to idle). Also from scheduler.js -
// the single shared teardown, common with applyScheduledRefreshIfNeeded (see the SPA guard in handleAlarm).
let deactivateScheduledTabFunc;
// Auto-recovery callbacks from navigationRecovery.js: handleRecoveryAlarm fires a backed-off recovery
// reload when a recover_tab_<id> alarm rings; checkStuckLoads sweeps for hung loads on the keepalive
// tick; checkReconnect fast-forwards pending recoveries on a network reconnect, also on that tick.
let handleRecoveryAlarmFunc;
let checkStuckLoadsFunc;
let checkReconnectFunc;

// Deduplication map for double-delivery from missed-alarm checks and real onAlarm events.
const recentlyRefreshedTabs = new Map(); // tabId -> timestamp (ms)
const badgeRescues = new Map(); // tabId -> Chrome delivery observed while the badge owns the lock
let lastDedupCleanup = Date.now();
let missedAlarmCheckInProgress = false;
// Re-entrancy guard for the vanished-alarm watchdog (a sweep separate from missedAlarm).
let orphanCheckInProgress = false;
// Per-tab reload serialization uses the shared inFlightTabs lock (tryAcquireTab/releaseTab) so normal
// refresh fires and recovery reloads (which call doRecoveryReload directly) cannot race for one tab.

/**
 * Wire up injected dependencies and register the chrome.alarms.onAlarm listener.
 * @param {object} dependencies - { playNotificationSound, logActivity, cleanupRefresher,
 *   statisticsCollector, urlMatchesAnyEnabledSchedule, deactivateScheduledTab,
 *   handleRecoveryAlarm, checkStuckLoads, checkReconnect }
 * @returns {void}
 */
export function initializeAlarmHandler(dependencies) {
    playNotificationSoundFunc = dependencies.playNotificationSound;
    logActivityFunc = dependencies.logActivity;
    cleanupRefresherFunc = dependencies.cleanupRefresher;
    statisticsCollectorInstance = dependencies.statisticsCollector;
    urlMatchesAnyEnabledScheduleFunc = dependencies.urlMatchesAnyEnabledSchedule;
    deactivateScheduledTabFunc = dependencies.deactivateScheduledTab;
    handleRecoveryAlarmFunc = dependencies.handleRecoveryAlarm;
    checkStuckLoadsFunc = dependencies.checkStuckLoads;
    checkReconnectFunc = dependencies.checkReconnect;

    chrome.alarms.onAlarm.addListener(handleAlarm);
}

/**
 * Reschedule a tab's refresh alarm after a fire, but only if Chrome no longer holds the alarm.
 * Periodic alarms (>=60s, no jitter) are auto-rescheduled by Chrome and STILL EXIST after a fire,
 * so we must not touch them. One-shot alarms (<60s, or any jittered interval) are consumed on fire
 * and vanish, so we re-arm them (with a fresh jittered offset). Deciding by the alarm's existence -
 * instead of re-deriving one-shot-ness from jitter settings - makes this drift-proof: the re-arm
 * decision can no longer disagree with the schedule-time one-shot decision when the effective jitter
 * percent changes in between (global toggle flip, or a stale-settings read on a cold-woken SW).
 * @param {number} tabId
 * @param {object} tabSettings - Current per-tab state, including interval, jitter mode/percent, and alarm name.
 * @returns {Promise<void>}
 */
async function rescheduleAfterFire(tabId, tabSettings) {
    const alarmName = tabSettings.alarmName || tabAlarmName(tabId);
    const existing = await chrome.alarms.get(alarmName);
    if (!existing) {
        await scheduleTabRefresh(alarmName, tabSettings.interval, tabSettings.jitterMode, { jitterPercent: tabSettings.jitterPercent });
    }
}

/**
 * Inspect the delivered alarm inside the same queue as start, pause and
 * resume. A delayed delivery must not clear the user's replacement timer.
 */
const inspectFire = serializeTabUpdates(async (tabId, alarm, force) => {
    if (isTabClosed(tabId) || isReloadCancelled(tabId)) return;
    const settings = await getTabState(tabId);
    if (isReloadCancelled(tabId)) return;
    if (!settings.isActive || settings.isPaused) {
        await chrome.alarms.clear(alarm.name);
        return;
    }
    const live = await chrome.alarms.get(alarm.name);
    if (force && live?.scheduledTime === alarm.scheduledTime) {
        await chrome.alarms.clear(alarm.name);
    } else {
        if (force && !badgeRescues.get(tabId)) return;
        // Chrome may have delivered the very same alarm while the badge
        // held the lock. Handle the consumed one-shot or advanced period
        // here, subject to the same replacement checks as a real delivery.
        if (force && live && live.scheduledTime <= Date.now()) return;
        // Chrome consumes one-shots before dispatch. A future alarm with the
        // same name is a replacement unless it is the next period of this alarm.
        if (live && live.scheduledTime > Date.now()) {
            if (alarm.periodInMinutes === undefined || live.periodInMinutes !== alarm.periodInMinutes) return;
            // A pause/resume may round the next deadline in either direction.
            // Only the arming stamp distinguishes equal-period replacements.
            const key = `tab_${tabId}_lastArmed`;
            const stored = await chrome.storage.local.get(key);
            if (stored[key] > alarm.scheduledTime) return;
        }
    }
    // Preserve a consumed one-shot while the worker retries a cold read.
    if (!isGlobalSettingsLoaded()) {
        await rescheduleAfterFire(tabId, settings);
        return;
    }
    let tab;
    try {
        tab = await chrome.tabs.get(tabId);
    } catch (error) {
        if (!isTabNotFoundError(error)) await rescheduleAfterFire(tabId, settings);
        throw error;
    }
    const url = restoredPageUrl(tab);
    if (settings.isScheduled && url && urlMatchesAnyEnabledScheduleFunc &&
        !urlMatchesAnyEnabledScheduleFunc(url) && deactivateScheduledTabFunc) {
        await deactivateScheduledTabFunc(tabId, settings,
            `Deactivated scheduled refresh — tab no longer matches any rule: ${url}`);
        return;
    }
    // Match a pending page for schedule retention only. Reloads require a
    // committed web URL, so a placeholder simply skips this cycle.
    return { settings, url: tab.url };
});

/**
 * Apply only the outcome to the latest state. In particular a fast 'complete'
 * may have already cleared isAutoRefresh before tabs.reload resolves.
 * @param {number} tabId
 * @param {boolean|undefined} success - Undefined for skipped cycles.
 */
const finalizeAfterFire = serializeTabUpdates(async (tabId, success) => {
    if (isTabClosed(tabId) || isReloadCancelled(tabId)) return;
    const fresh = await getTabState(tabId);
    if (!fresh.isActive || fresh.isPaused) return;
    if (success) fresh.refreshCount = (fresh.refreshCount || 0) + 1;
    if (success === false) fresh.isAutoRefresh = false;
    await rescheduleAfterFire(tabId, fresh);
    await updateTabStorageAndState(tabId, fresh);
});

/**
 * Decide whether to refresh the current page. Focus and idle checks must
 * never block a pause or stop. Only actual reload attempts contribute stats.
 * @returns {Promise<boolean|undefined>} True for success, false for failure,
 *     undefined for a skipped cycle.
 */
async function refreshIfAllowed(tabId, { settings, url }) {
    if (!isRefreshableUrl(url)) return;
    if (!isAllowedByUrlRules(url)) {
        if (logActivityFunc) logActivityFunc(tabId, `Skipped refresh for ${url} due to rules.`);
        return;
    }
    if (getGlobalAppSettings().pauseWhileActiveEnabled === true &&
        await isTabFocused(tabId) && await isUserActive()) return;

    // Deduplicate a delayed real delivery after the watchdog's synthetic fire.
    const last = recentlyRefreshedTabs.get(tabId);
    const dedupMs = Math.max(Math.min(settings.interval * 500, 30000), 5000);
    if (last && Date.now() - last < dedupMs) return;

    const target = await prepareReload(tabId);
    if (!target || isReloadCancelled(tabId) || isTabClosed(tabId)) return;
    const { interval, refreshMode, soundEnabled } = target.settings;
    recentlyRefreshedTabs.set(tabId, Date.now());
    try {
        await chrome.tabs.reload(tabId, { bypassCache: resolveBypassCache(refreshMode) });
    } catch (error) {
        recentlyRefreshedTabs.delete(tabId);
        if (logActivityFunc) logActivityFunc(tabId, `Failed to refresh: ${target.url} (Error: ${error.message})`);
        statisticsCollectorInstance?.recordRefresh(tabId, target.url, interval, false);
        return false;
    }

    statisticsCollectorInstance?.recordRefresh(tabId, target.url, interval, true);
    if (logActivityFunc) logActivityFunc(tabId, `Refreshed: ${target.url} (Interval: ${interval}s)`);
    if (!isReloadCancelled(tabId) && !isTabClosed(tabId)) {
        await updateIcon(tabId, 'updated');
        setTimeout(() => {
            if (!isTabClosed(tabId)) updateIcon(tabId, 'active').catch(() => {});
        }, 2000);
        if (soundEnabled && playNotificationSoundFunc) {
            playNotificationSoundFunc().catch(e => console.warn('Sound playback failed:', e.message));
        }
    }
    return true;
}

/**
 * Top-level chrome.alarms.onAlarm dispatcher.
 * For the keepalive alarm it runs the lifecycle handler plus the missed-alarm and orphaned-alarm
 * sweeps. For a per-tab refresh alarm (name starts with TAB_ALARM_PREFIX) it loads global settings
 * if not yet loaded, applies the scheduled-rule SPA guard, whitelist/blacklist, and smart-pause
 * skip gate, dedups, reloads the tab with the resolved per-tab cache mode when allowed, records
 * stats for actual reload attempts, and re-arms via finalizeAfterFire. Smart-pause skips are not
 * written to the activity log. An inFlightTabs guard serializes concurrent dispatches for the same
 * tab; alarms for inactive/paused tabs are cleared.
 * @param {chrome.alarms.Alarm} alarm
 * @param {object} [opts] - dispatch options.
 * @param {boolean} [opts.clearBeforeReschedule] - when true (a forced badge-timer rescue), clear this
 *   alarm right AFTER the per-tab lock is acquired so finalizeAfterFire re-arms it fresh; see the
 *   inline note below and forceCheckAlarmForTab.
 * @returns {Promise<void>}
 */
async function handleAlarm(alarm, opts = {}) {
    // Handle keepalive alarm for service worker lifecycle management.
    if (alarm.name === ALARM_NAMES.KEEPALIVE) {
        // A single tab may have failed to restore. The other tabs still
        // need their checks whenever the URL filters are available.
        if (!await handleKeepaliveAlarm() && !isGlobalSettingsLoaded()) return;
        await checkAndHandleMissedAlarms();
        // Watchdog: active tabs whose alarm vanished entirely. A consumed one-shot (jitter, or a
        // 30-59s interval) disappears from chrome.alarms.getAll() after SW sleep/death, so
        // checkAndHandleMissedAlarms (which only scans getAll) cannot see it, so we catch it here.
        await checkAndRearmOrphanedAlarms();
        // Auto-recovery: detect lost recovery alarms and stuck loads; no-op without webNavigation.
        if (checkStuckLoadsFunc) await checkStuckLoadsFunc();
        // Network reconnect: on an offline->online transition, fast-forward pending recoveries so a tab
        // that failed while offline reloads immediately instead of waiting out its backoff (no-op without webNavigation).
        if (checkReconnectFunc) await checkReconnectFunc();
        return;
    }

    // Validate alarm object and name format
    if (!alarm?.name || typeof alarm.name !== 'string') {
        return;
    }

    // Recovery alarm (recover_tab_<id>): a backed-off reload of a tab whose load failed or hung.
    // It is handled before the refresh-alarm path and serialized through inFlightTabs so a normal
    // refresh reload cannot race a recovery reload for the same tab.
    if (alarm.name.startsWith(RECOVER_ALARM_PREFIX)) {
        // doRecoveryReload (navigationRecovery) acquires the shared per-tab in-flight lock itself, so the
        // recovery reload is serialized against a normal refresh fire and the keepalive sweeps without a
        // pre-acquire here.
        if (handleRecoveryAlarmFunc) await handleRecoveryAlarmFunc(alarm);
        return;
    }

    const prefix = TAB_ALARM_PREFIX;
    if (!alarm.name.startsWith(prefix)) {
        return;
    }

    const tabId = parseInt(alarm.name.slice(prefix.length), 10);
    if (!Number.isInteger(tabId) || tabId <= 0) {
        return;
    }
    if (predatesTimerTransfer(tabId, alarm.scheduledTime)) return;

    if (isTabClosed(tabId)) {
        if (cleanupRefresherFunc) await cleanupRefresherFunc(tabId).catch(() => {});
        return;
    }

    // Only the owner of the reload lock may clear an overdue alarm. If
    // recovery is busy, leave the alarm intact for the next badge tick.
    if (!tryAcquireTab(tabId, true)) {
        if (!opts.clearBeforeReschedule && !opts.synthetic && badgeRescues.has(tabId)) badgeRescues.set(tabId, true);
        return;
    }
    if (opts.clearBeforeReschedule) badgeRescues.set(tabId, false);
    try {
        await ensureGlobalSettingsLoaded('refreshAlarm');
        const fire = await inspectFire(tabId, alarm, opts.clearBeforeReschedule);
        if (!fire) return;
        let outcome;
        try {
            outcome = await refreshIfAllowed(tabId, fire);
        } catch (error) {
            if (isTabNotFoundError(error)) throw error;
            console.warn(`Failed to prepare refresh for tab ${tabId}:`, error.message);
            outcome = false;
        }
        await finalizeAfterFire(tabId, outcome);
    } catch (error) {
        if (isTabNotFoundError(error)) {
            markTabAsClosed(tabId);
            if (cleanupRefresherFunc) await cleanupRefresherFunc(tabId).catch(() => {});
        } else {
            console.warn(`Refresh alarm failed for tab ${tabId}:`, error.message);
        }
    } finally {
        badgeRescues.delete(tabId);
        releaseTab(tabId);
    }
}

/**
 * Active overdue check for a single tab, invoked from the badge timer on every tick the countdown
 * sits at 00:00. Forces handleAlarm as soon as the refresh alarm is genuinely overdue (scheduledTime
 * in the past), cutting the wait for Chrome's throttled natural delivery / the ~30s keepalive sweep
 * down to ~1 second. The clear of the overdue alarm is DEFERRED into handleAlarm (clearBeforeReschedule),
 * where it runs UNDER the per-tab lock - so a busy lock (e.g. a concurrent recovery reload, which never
 * re-arms the refresh alarm) cannot clear-then-fail-to-re-arm and lose the timer; finalizeAfterFire then
 * re-arms it fresh (one-shot OR periodic). recentlyRefreshedTabs dedup prevents a double refresh if Chrome
 * later delivers the original alarm event.
 * @param {number} tabId - Tab id whose refresh alarm should be checked.
 * @returns {Promise<boolean>} true when an overdue alarm was force-dispatched.
 */
export async function forceCheckAlarmForTab(tabId) {
    if (!Number.isInteger(tabId) || tabId <= 0) return false;

    const alarmName = tabAlarmName(tabId);
    try {
        const alarm = await chrome.alarms.get(alarmName);
        if (!alarm) return false;

        // Force only a genuinely-late alarm: overdueMs > 0 means scheduledTime has actually passed.
        // The badge can show 00:00 up to ~500ms BEFORE the alarm is due (alarmRemainingSeconds rounds),
        // so those ticks have overdueMs <= 0 and must NOT preempt Chrome's imminent on-time delivery.
        const overdueMs = Date.now() - alarm.scheduledTime;
        if (overdueMs <= 0) return false;

        const overdueSeconds = Math.round(overdueMs / 1000);
        console.warn(`Active badge re-check: forcing ${alarmName} (overdue ${overdueSeconds}s)`);
        // Surface meaningful recoveries to the activity log so users can see
        // when refreshes were rescued from a stuck-alarm state.
        if (overdueMs > 5000 && logActivityFunc) {
            logActivityFunc(tabId, `Force-triggered overdue refresh (${overdueSeconds}s late)`);
        }
        // Dispatch with clearBeforeReschedule: handleAlarm clears the overdue alarm AFTER it owns the
        // per-tab lock, then finalizeAfterFire re-arms it fresh (one-shot OR periodic). We deliberately do
        // NOT clear here: clearing before dispatch could lose the timer when the lock is held by a recovery
        // reload (handleAlarm would return at its tryAcquireTab guard without re-arming). See handleAlarm.
        await handleAlarm({
            name: alarm.name,
            scheduledTime: alarm.scheduledTime,
            periodInMinutes: alarm.periodInMinutes
        }, { clearBeforeReschedule: true });
        return true;
    } catch (error) {
        if (isTabNotFoundError(error)) {
            markTabAsClosed(tabId);
            return false;
        }
        console.warn(`forceCheckAlarmForTab failed for tab ${tabId}:`, error.message);
        return false;
    }
}

/**
 * Check for alarms that should have fired but were delayed by Chrome.
 * Called on every keepalive tick (~30s) to catch missed refresh alarms.
 * Does NOT clear overdue alarms - lets Chrome deliver them naturally
 * (periodic alarms auto-reschedule; a still-alive one-shot is re-armed only once
 * Chrome delivers the real alarm and consumes it, not by this synthetic dispatch).
 * Dedup in handleAlarm prevents double-refreshes.
 * @returns {Promise<void>}
 */
async function checkAndHandleMissedAlarms() {
    // Re-entrancy guard: prevent concurrent executions from overlapping keepalive ticks
    if (missedAlarmCheckInProgress) return;
    missedAlarmCheckInProgress = true;

    try {
        const allAlarms = await chrome.alarms.getAll();
        const now = Date.now();
        const OVERDUE_THRESHOLD_MS = 2000; // Consider missed when 2+ seconds past scheduled time.

        // Periodic cleanup of dedup map
        if (now - lastDedupCleanup > 60000) {
            for (const [id, timestamp] of recentlyRefreshedTabs) {
                if (now - timestamp > 120000) recentlyRefreshedTabs.delete(id);
            }
            lastDedupCleanup = now;
        }

        for (const alarm of allAlarms) {
            if (!alarm.name.startsWith(TAB_ALARM_PREFIX)) continue;
            if (alarm.scheduledTime > now - OVERDUE_THRESHOLD_MS) continue;

            // This alarm is overdue - Chrome delayed its delivery
            const overdueSeconds = Math.round((now - alarm.scheduledTime) / 1000);
            console.warn(`Missed alarm detected: ${alarm.name}, overdue by ${overdueSeconds}s`);

            // Manually trigger the alarm handler with a synthetic alarm object.
            // Do NOT clear the alarm here: non-jittered periodic alarms (>= 60s) are
            // auto-rescheduled by Chrome on delivery. A one-shot alarm (< 60s, or ANY
            // jittered interval) is still alive at this point (it came from getAll), so
            // rescheduleAfterFire sees it still exists and skips re-arming; the real
            // Chrome delivery later consumes it and re-arms via finalizeAfterFire (dedup
            // in handleAlarm prevents the synthetic + real fire from double-refreshing).
            await handleAlarm({
                name: alarm.name,
                scheduledTime: alarm.scheduledTime,
                periodInMinutes: alarm.periodInMinutes
            }, { synthetic: true });
        }
    } catch (error) {
        console.error('Error checking for missed alarms:', error);
    } finally {
        missedAlarmCheckInProgress = false;
    }
}

/**
 * Inspect and repair one timer atomically with respect to controls. An
 * in-flight reload owns its own re-arm and can leave the alarm briefly absent.
 */
const checkOrphanedTab = serializeTabUpdates(async (tabId, url, now) => {
    if (isTabClosed(tabId) || isTabInFlight(tabId)) return;
    const settings = await getTabState(tabId);
    // !interval guards against clampInterval(null)=30 (Number(null)===0 -> MIN) on a half-reset
    // record (isActive=true but interval=null) - otherwise we would arm a phantom 30s timer.
    if (!settings || !settings.isActive || settings.isPaused || !settings.interval) return;

    const alarmName = tabAlarmName(tabId);
    const existingAlarm = await chrome.alarms.get(alarmName);
    if (existingAlarm) {
        // The alarm is alive - the timer is not lost. But the 1s badge countdown (setInterval)
        // may have died on SW suspension; on a bare wake-up (no re-bootstrap) there is nothing to
        // restart it - revive the orphaned badge timer without touching the alarm itself.
        await ensureBadgeTimer(tabId, settings, existingAlarm);
        return;
    }

    const stored = await chrome.storage.local.get(`tab_${tabId}_lastArmed`);
    const lastArmed = stored[`tab_${tabId}_lastArmed`] || 0;
    // No arming stamp => not our orphan: stopped/closed (clearTabAlarms removed the stamp) or a
    // legacy tab from before this feature. Re-arming would resurrect a stopped timer - skip.
    if (!lastArmed) return;
    const interval = clampInterval(settings.interval);
    const graceMs = interval * 1500 + 10000; // interval*1.5s + 10s margin
    if ((now - lastArmed) < graceMs) return; // armed recently / mid re-arm

    // A scheduled tab whose live URL drifted off its pattern (SPA pushState) is NOT re-armed -
    // otherwise one extra reload of an unrelated page before the fire-time SPA guard removes it.
    // We mirror the guard from handleAlarm: on mismatch, deactivate here.
    if (settings.isScheduled && url && urlMatchesAnyEnabledScheduleFunc &&
        !urlMatchesAnyEnabledScheduleFunc(url) && deactivateScheduledTabFunc) {
        await deactivateScheduledTabFunc(tabId, settings,
            `Deactivated orphaned scheduled refresh — tab no longer matches any rule: ${url}`);
        return;
    }

    console.warn(`Orphaned alarm: tab ${tabId} active but alarm missing — re-arming (${interval}s)`);
    if (logActivityFunc) logActivityFunc(tabId, `Recovered lost auto-refresh timer (${interval}s)`);

    settings.interval = interval;
    await scheduleTabRefresh(alarmName, interval, settings.jitterMode, { jitterPercent: settings.jitterPercent });
    await updateTabStorageAndState(tabId, settings);
    await updateIcon(tabId, 'active', interval);
});

/**
 * Watchdog for VANISHED alarms of active tabs. In the same pass over live tabs it also revives
 * orphaned 1s badge timers of tabs whose alarm is still alive - their setInterval dies on SW
 * suspension, and on a bare wake-up without re-bootstrap the countdown would otherwise freeze
 * (via ensureBadgeTimer).
 *
 * checkAndHandleMissedAlarms only sees existing-but-overdue alarms (via chrome.alarms.getAll).
 * But a consumed one-shot (jitter, or a 30-59s interval) that Chrome deleted BEFORE finalizeAfterFire
 * could re-arm it (SW death / sleep between fire and re-arm) disappears from getAll() entirely - nothing
 * catches it except a full reapplyTimersOnStartup on the next cold start. This sweep closes the gap:
 * every ~30s (keepalive tick) we walk the LIVE tabs (chrome.tabs.query, not a read of all storage -
 * which may hold multi-megabyte statistics) and, if a tab is marked active (not paused) but its alarm
 * has been absent LONGER than the grace window since the last arming, we treat the timer as lost and re-arm.
 *
 * Grace = interval*1.5 + 10s from tab_{id}_lastArmed (written in scheduleTabRefresh): keeps it from
 * firing in the normal fire->re-arm window where the alarm is absent for a fraction of a second. A MISSING
 * stamp => skip: a legitimate orphan always has a stamp from its last arming, and its absence means a
 * stopped/closed tab (clearTabAlarms removed the stamp) or a legacy tab from before this feature (which
 * reapplyTimersOnStartup will finish off on a cold start / onInstalled) - re-arming without a stamp would
 * resurrect a stopped timer. A scheduled tab whose live URL drifted off its pattern is DEACTIVATED (like the
 * fire-time SPA guard in handleAlarm), not re-armed - otherwise one extra reload of an unrelated page.
 * Re-arming goes through the same scheduleTabRefresh + updateTabStorageAndState (the badge restarts);
 * handleAlarm on a closed tab cleans up the alarm itself (chrome.tabs.query already returned only live tabs).
 * @returns {Promise<void>}
 */
export async function checkAndRearmOrphanedAlarms() {
    if (orphanCheckInProgress) return;
    orphanCheckInProgress = true;

    try {
        if (!await ensureGlobalSettingsLoaded('orphanSweep')) return;
        const tabs = await chrome.tabs.query({});
        const now = Date.now();

        for (const tab of tabs) {
            if (!tab || !Number.isInteger(tab.id) || tab.id <= 0) continue;

            try {
                await checkOrphanedTab(tab.id, restoredPageUrl(tab), now);
            } catch (error) {
                console.warn(`Orphan check failed for tab ${tab.id}:`, error.message);
            }
        }
    } catch (error) {
        console.error('Error checking for orphaned alarms:', error);
    } finally {
        orphanCheckInProgress = false;
    }
}
