/**
 * URL-pattern-based scheduled-refresh scheduler.
 *
 * Activates, restores, keeps-in-sync and deactivates per-tab scheduled auto-refresh
 * timers driven by the user's `scheduledRefreshes` rules. Refreshes are gated to
 * http(s) URLs (`isRefreshableUrl`) and to tabs whose live URL still matches at least
 * one enabled rule (`urlMatchesAnyEnabledSchedule`), so an armed alarm can't keep
 * reloading a page the tab has drifted to. Also re-arms surviving/lost alarms on a
 * service-worker cold start (`reapplyTimersOnStartup`).
 */
import { getGlobalAppSettings, loadGlobalSettings, isGlobalSettingsLoaded, ensureGlobalSettingsLoaded, resolveJitterPercent, sanitizeJitterPercent } from './settings.js';
import { getTabState, updateTabStorageAndState, serializeTabUpdates } from './state.js';
import { updateIcon, ensureBadgeTimer, isTabClosed } from './iconController.js';
import { scheduleTabRefresh, clearTabAlarms } from './alarmUtils.js';
import { isRefreshInFlight } from './inFlightTabs.js';
import { tabAlarmName, clampInterval } from './constants.js';
import { readSchedulePattern, matchesSchedulePattern } from '../shared/schedulePattern.js';
import { ensureTimerSession, isRefreshableUrl, restoredPageUrl, timerIdentity } from './timerSession.js';
import { isTabNotFoundError } from './actionUtils.js';

export { isRefreshableUrl };

// Rule objects belong to an immutable settings snapshot. Replacing it lets
// the corresponding parsed patterns be collected without an eviction timer.
const patterns = new WeakMap();
// A partial bootstrap retries only the tabs it could not restore. A fresh
// worker or a subsequent full bootstrap starts without this filter.
let failedStartupTabs;
let logActivityFunc;

/**
 * Wire injected dependencies into the scheduler (avoids circular imports).
 * @param {object} dependencies
 * @param {function(number, string):void} dependencies.logActivity - activity-log writer
 * @returns {void}
 */
export function initializeScheduler(dependencies) {
    logActivityFunc = dependencies.logActivity;
}

/**
 * Apply, restore or keep-in-sync the scheduled refresh for a tab given its current URL.
 * Skips manually active tabs outside startup. For the first enabled rule whose pattern
 * matches the URL it either restores or reschedules the alarm, synchronizes the rule's modes and
 * jitter strength, or activates the tab. If no enabled rule matches and the tab was scheduled, it
 * is deactivated.
 * @param {number} tabId
 * @param {string} url - the tab's current URL
 * @param {object} [options] - Startup or navigation context, including a tab snapshot when available.
 * @returns {Promise<void|false>} False when a stale navigation must be discarded.
 */
export const applyScheduledRefreshIfNeeded = serializeTabUpdates(async (tabId, url, options = {}) => {
    const { startup, urlChanged, navigation, verifySnapshot, isNewPage } = options;
    let { tab } = options;
    if (isTabClosed(tabId)) return false;
    if (navigation && !await ensureGlobalSettingsLoaded(navigation)) return false;
    const currentTabSettings = await getTabState(tabId);
    // A worker wakeup or a frame load is not a new navigation. A stop that already
    // ran in this queue wins until the page navigates or the rules are reapplied.
    if (currentTabSettings.stoppedByUser && (startup || (isNewPage && !urlChanged && !await isNewPage(tabId)))) return;
    // Earlier tabs can take time to restore. A navigation or move received
    // since the initial query must win over that old startup snapshot.
    if (verifySnapshot || (startup && (currentTabSettings.isActive || getGlobalAppSettings().scheduledRefreshes?.length))) {
        try {
            const current = await chrome.tabs.get(tabId);
            if (verifySnapshot && (current.url !== tab?.url || current.pendingUrl !== tab?.pendingUrl)) return false;
            tab = current;
        } catch (error) {
            if (isTabNotFoundError(error)) return false;
            throw error;
        }
        url = restoredPageUrl(tab);
    }
    // Keep the address current on SPA transitions and backfill legacy timers
    // on upgrade. Ordinary reloads and rule rechecks reuse the stored key.
    let addressChanged = false;
    if (currentTabSettings.isActive && (urlChanged || startup)) {
        const restore = await timerIdentity(tab);
        addressChanged = currentTabSettings.restore?.hash !== restore?.hash
            || currentTabSettings.restore?.index !== restore?.index
            || currentTabSettings.restore?.windowId !== restore?.windowId;
        currentTabSettings.restore = restore;
    }
    if (currentTabSettings.isActive && !currentTabSettings.isScheduled) {
        // The session boundary already removed opted-out timers. A worker
        // wakeup or an in-place upgrade must keep a live session running.
        if (startup) {
            await restoreManualTimer(tabId, url, currentTabSettings);
        } else if (addressChanged) {
            await updateTabStorageAndState(tabId, currentTabSettings);
        }
        return;
    }

    const currentGlobalSettings = getGlobalAppSettings();
    const schedule = findMatchingSchedule(url, currentGlobalSettings.scheduledRefreshes);
    if (schedule) {
        const alarmName = tabAlarmName(tabId);
        const scheduleMode = schedule.refreshMode || 'default';
        const scheduleJitterMode = schedule.jitterMode || 'default';
        // A rule's range strength is honored only under an explicit 'on' (the range<->mode
        // invariant); any other mode carries 0 so a stale rule percent cannot leak through.
        const scheduleJitterPercent = sanitizeJitterPercent(scheduleJitterMode, schedule.jitterPercent);
        const scheduleRecoverMode = schedule.recoverMode || 'default';
        // Clamp the rule interval at the point it enters tab state: a corrupted/non-numeric
        // interval (e.g. from an imported profile) would otherwise settle into tabSettings.interval
        // and break the dedup window (NaN*500 -> NaN) and the comparison below (NaN===NaN is always
        // false -> re-activation on every navigation).
        const safeInterval = clampInterval(schedule.interval);

        const ruleSettings = {
            interval: safeInterval,
            refreshMode: scheduleMode,
            jitterMode: scheduleJitterMode,
            jitterPercent: scheduleJitterPercent,
            recoverMode: scheduleRecoverMode
        };
        if (currentTabSettings.isActive && currentTabSettings.isScheduled) {
            const changed = addressChanged || Object.keys(ruleSettings).some(key => currentTabSettings[key] !== ruleSettings[key]);
            const next = { ...currentTabSettings, ...ruleSettings };
            const existingAlarm = await chrome.alarms.get(alarmName);
            // A settings save or worker restart must never count as a user resume.
            if (currentTabSettings.isPaused) {
                if (existingAlarm) await clearTabAlarms(tabId, currentTabSettings.alarmName);
                if (changed || startup) {
                    if (currentTabSettings.interval !== safeInterval) {
                        next.remainingTimeOnPause = Math.min(next.remainingTimeOnPause ?? safeInterval, safeInterval);
                    }
                    await updateTabStorageAndState(tabId, next);
                    await updateIcon(tabId, 'paused', safeInterval);
                }
                return;
            }
            // Detect a jitter change BEFORE overwriting state: a jitter mode/strength edit that
            // keeps the same interval (e.g. a range widened around the same midpoint) changes the
            // alarm TYPE (periodic<->one-shot), so the existing alarm must be replaced, not kept.
            const jitterChanged = currentTabSettings.jitterMode !== scheduleJitterMode
                || (currentTabSettings.jitterPercent || 0) !== scheduleJitterPercent;
            // The stored rule fields can be unchanged while the EFFECTIVE jitter flipped — e.g. an
            // inherited 'default' rule after the global jitter toggle is switched. That changes the
            // alarm TYPE (a scheduleAlarm is periodic only for >=60s WITHOUT jitter; otherwise
            // one-shot), which the raw-field jitterChanged check above cannot see. Compare the live
            // alarm's actual type against the desired effective type so an inherited rule re-arms.
            const desiredJitterPercent = resolveJitterPercent(scheduleJitterMode, scheduleJitterPercent);
            const desiredPeriodic = safeInterval >= 60 && desiredJitterPercent === 0;
            const existingPeriodic = !!(existingAlarm && existingAlarm.periodInMinutes !== undefined);
            const alarmTypeStale = existingAlarm && existingPeriodic !== desiredPeriodic;
            // Chrome removes a one-shot before dispatch. Installing a replacement
            // ahead of its queued inspection would discard a genuine delivery.
            const pendingFire = !existingAlarm && isRefreshInFlight(tabId);
            if ((existingAlarm || pendingFire) && currentTabSettings.interval === safeInterval && !jitterChanged && !alarmTypeStale) {
                if (changed) await updateTabStorageAndState(tabId, next);
                else if (existingAlarm) await ensureBadgeTimer(tabId, currentTabSettings, existingAlarm);
                return;
            }
            // Restore lost alarms or apply a changed interval or jitter setting.
            await scheduleTabRefresh(alarmName, safeInterval, scheduleJitterMode, { jitterPercent: scheduleJitterPercent });
            await updateTabStorageAndState(tabId, next);
            await updateIcon(tabId, 'active', safeInterval);
            if (logActivityFunc) logActivityFunc(tabId, `Restored scheduled refresh for ${url} (Interval: ${safeInterval}s)`);
            return;
        }

        const newSettings = {
            ...ruleSettings,
            restore: await timerIdentity(tab || await chrome.tabs.get(tabId)),
            isActive: true,
            isPaused: false,
            isCustom: false,
            isScheduled: true,
            soundEnabled: currentGlobalSettings.defaultSoundEnabled || false,
            refreshCount: currentTabSettings.refreshCount || 0,
            alarmName: alarmName
        };
        await scheduleTabRefresh(newSettings.alarmName, safeInterval, scheduleJitterMode, { jitterPercent: scheduleJitterPercent });
        await updateTabStorageAndState(tabId, newSettings);
        await updateIcon(tabId, 'active', newSettings.interval);
        if (logActivityFunc) logActivityFunc(tabId, `Activated scheduled refresh for ${url} (Interval: ${safeInterval}s)`);

        return;
    }

    if (currentTabSettings.isActive && currentTabSettings.isScheduled) {
        await deactivateScheduledTab(tabId, currentTabSettings);
    }
});

/**
 * Deactivate a scheduled tab: clear its alarm and reset its state to idle. The single source of
 * truth for the "scheduled rule no longer applies" teardown, shared by two call sites that must
 * stay in lockstep: applyScheduledRefreshIfNeeded's no-match tail (URL stopped matching on a
 * 'complete'/SPA re-eval) and alarmHandler's fire-time SPA-guard (the live URL drifted away). The
 * canonical alarm is cleared unconditionally (alarmName may be unwritten on a partially-initialized
 * state, and the alarm would otherwise stay alive after deactivation). Optional logMessage is recorded
 * via the injected activity log.
 * @param {number} tabId
 * @param {object} tabSettings - current per-tab state to derive the stopped snapshot from
 * @param {string} [logMessage] - optional activity-log line
 * @returns {Promise<void>}
 */
export async function deactivateScheduledTab(tabId, tabSettings, logMessage) {
    await clearTabAlarms(tabId, tabSettings && tabSettings.alarmName);
    const stoppedSettings = {
        ...tabSettings,
        isActive: false, isPaused: false, interval: null, refreshCount: 0, alarmName: null, isScheduled: false
    };
    await updateTabStorageAndState(tabId, stoppedSettings);
    await updateIcon(tabId, 'idle');
    if (logMessage && logActivityFunc) logActivityFunc(tabId, logMessage);
}

/**
 * Pick the first enabled rule for a web page. Use the same decision at
 * activation, at fire time and when checking for a missing alarm.
 * @param {string} url
 * @param {object[]} schedules
 * @returns {object|undefined}
 */
function findMatchingSchedule(url, schedules) {
    if (!isRefreshableUrl(url) || !Array.isArray(schedules) || !schedules.length) return;
    let href;
    try {
        href = new URL(url).href;
    } catch {
        return;
    }
    return schedules.find(rule => {
        if (!rule?.enabled) return false;
        if (!patterns.has(rule)) patterns.set(rule, readSchedulePattern(rule.url));
        return matchesSchedulePattern(href, patterns.get(rule));
    });
}

/**
 * True if `url` is refreshable AND matches at least one currently-enabled scheduled rule,
 * evaluated against the live in-memory global settings.
 *
 * Read live so the alarm handler can gate a scheduled tab's reload: an SPA (Home Assistant
 * etc.) changes its URL via the History API WITHOUT a 'complete' event, so an armed alarm
 * would otherwise keep reloading the page the tab has been navigated away to. Re-checking the
 * live URL here keeps the URL-pattern refresh active ONLY while the tab actually matches.
 * @param {string} url
 * @returns {boolean}
 */
export function urlMatchesAnyEnabledSchedule(url) {
    return !!findMatchingSchedule(url, getGlobalAppSettings().scheduledRefreshes);
}

/**
 * Restore a manual timer while owning its tab's update queue. Leave a
 * surviving alarm's deadline alone, and preserve the pause countdown.
 * @param {number} tabId
 * @param {string} url
 * @param {object} settings - Persisted tab state.
 */
async function restoreManualTimer(tabId, url, settings) {
    const alarmName = tabAlarmName(tabId);
    settings.interval = clampInterval(settings.interval);
    const alarm = !settings.isPaused && await chrome.alarms.get(alarmName);
    if (!settings.isPaused && !alarm && !isRefreshInFlight(tabId)) {
        await scheduleTabRefresh(alarmName, settings.interval, settings.jitterMode, {
            jitterPercent: settings.jitterPercent
        });
    }
    await updateTabStorageAndState(tabId, settings);
    await updateIcon(tabId, settings.isPaused ? 'paused' : 'active', settings.interval);
    if (logActivityFunc) logActivityFunc(tabId, `Auto-restored timer for ${url} (Interval: ${settings.interval}s)`);
}

/**
 * Re-evaluate the open tabs at startup or after a rule change.
 * @param {boolean} startup - Restore persisted manual timers when enabled.
 */
async function reapplyTimers(startup) {
    const tabs = await chrome.tabs.query({});
    const failed = new Set();
    let firstFailure;
    for (const tab of tabs) {
        if (startup && failedStartupTabs && !failedStartupTabs.has(tab.id)) continue;
        const url = restoredPageUrl(tab);
        if (tab.id && isRefreshableUrl(url)) {
            try {
                await applyScheduledRefreshIfNeeded(tab.id, url, { startup, tab });
            } catch (error) {
                // Finish the other tabs before signaling that startup needs a retry.
                firstFailure ??= error;
                failed.add(tab.id);
            }
        }
    }
    if (startup) failedStartupTabs = failed.size ? failed : undefined;
    if (firstFailure) throw firstFailure;
}

/** Restore scheduled timers and, unless opted out, manual timers on startup. */
export async function reapplyTimersOnStartup() {
    await loadGlobalSettings();
    // An unavailable list is different from the user deleting the last rule.
    if (!isGlobalSettingsLoaded()) return;
    await ensureTimerSession();
    await reapplyTimers(true);
}

/** Apply changes to scheduled rules without resetting any manual timers. */
export async function reapplyScheduledRefreshesToAllTabs() {
    if (!await ensureGlobalSettingsLoaded('reapplySchedules')) return;
    await reapplyTimers(false);
}
