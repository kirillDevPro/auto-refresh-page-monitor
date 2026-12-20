// tabLifecycle.js — chrome.tabs lifecycle handlers for the service worker.
// Registers onRemoved (cleanup on close) and onUpdated (navigation) listeners:
// re-applies URL-pattern scheduled refresh rules on both full page loads ('complete')
// and SPA History-API navigation (changeInfo.url with no 'complete'), distinguishes
// extension auto-refreshes from user manual reloads to decide whether to reset the
// timer, and keeps the toolbar icon/badge in sync with each tab's state.
import { ensureGlobalSettingsLoaded } from './settings.js';
import { beginTabNavigation, getTabState, clearTabState, updateTabStorageAndState, serializeTabUpdates, syncTimerPositions } from './state.js';
import { updateIcon, updateIconBadge, clearBadgeTimer, markTabAsClosed, isTabClosed } from './iconController.js';
import { isTabNotFoundError } from './actionUtils.js';
import { scheduleTabRefresh, clearTabAlarms } from './alarmUtils.js';
import { tabAlarmName } from './constants.js';
import { handleLoadStart } from './reload.js';
import { ensureTimerSession, restoredPageUrl } from './timerSession.js';

// Injected from scheduler.js via initializeTabLifecycleHandlers — avoids a circular import.
let applyScheduledRefreshIfNeededFunc;

/**
 * Wire up the chrome.tabs lifecycle listeners and capture injected dependencies.
 * @param {{applyScheduledRefreshIfNeeded: function(number, string): Promise<void>}} dependencies
 *   Callbacks injected from scheduler.js to break the circular import.
 */
export function initializeTabLifecycleHandlers(dependencies) {
    applyScheduledRefreshIfNeededFunc = dependencies.applyScheduledRefreshIfNeeded;
    
    chrome.tabs.onRemoved.addListener(handleTabRemoved);
    chrome.tabs.onUpdated.addListener(handleTabUpdated);
    chrome.tabs.onCreated.addListener(tab => syncTimerPositions(tab.windowId, tab.index));
    chrome.tabs.onMoved.addListener((_, { windowId, fromIndex, toIndex }) =>
        syncTimerPositions(windowId, Math.min(fromIndex, toIndex), Math.max(fromIndex, toIndex)));
    chrome.tabs.onDetached.addListener((_, info) => syncTimerPositions(info.oldWindowId, info.oldPosition));
    chrome.tabs.onAttached.addListener((id, info) => syncTimerPositions(info.newWindowId, info.newPosition, Infinity, id));
}

/**
 * chrome.tabs.onRemoved handler. Immediately marks the tab as closed (to stop the
 * badge interval from hitting a dead tab) and then runs the full refresher cleanup.
 * @param {number} tabId The id of the closed tab.
 */
async function handleTabRemoved(tabId, info) {
    // Mark tab as closed IMMEDIATELY to prevent race conditions with intervals
    markTabAsClosed(tabId);

    try {
        await Promise.all([
            info && !info.isWindowClosing && syncTimerPositions(info.windowId),
            cleanupRefresher(tabId)
        ]);
    } catch (error) {
        console.warn(`cleanupRefresher failed for tab ${tabId}:`, error?.message);
    }
}

/**
 * Apply a completed navigation to the latest tab state after the scheduler
 * and any intervening controls finish updating it.
 * @param {number} tabId - The tab whose page completed.
 */
const handleTabComplete = serializeTabUpdates(async tabId => {
    if (isTabClosed(tabId)) return;
    const currentSettings = await getTabState(tabId);

    if (currentSettings && currentSettings.isActive && !currentSettings.isPaused) {
        const alarmName = currentSettings.alarmName || tabAlarmName(tabId);
        if (!currentSettings.isAutoRefresh) {
            // A manual refresh resets the countdown to the actual jittered alarm time.
            await scheduleTabRefresh(alarmName, currentSettings.interval, currentSettings.jitterMode, { jitterPercent: currentSettings.jitterPercent });
        }
        // Publish the live countdown and retire any marker left in storage by a previous worker.
        currentSettings.isAutoRefresh = false;
        await updateTabStorageAndState(tabId, currentSettings);
        await updateIcon(tabId, 'active', currentSettings.interval);
    } else if (currentSettings && currentSettings.isActive && currentSettings.isPaused) {
        // Use saved remainingTimeOnPause — alarm is cleared when paused, so getRemainingTimeForAlarm returns 0
        const remaining = currentSettings.remainingTimeOnPause !== undefined
            ? currentSettings.remainingTimeOnPause
            : (currentSettings.interval || 0);
        await updateIcon(tabId, 'paused', currentSettings.interval);
        updateIconBadge(tabId, currentSettings, remaining).catch(err =>
            console.warn(`Badge update failed for tab ${tabId}:`, err.message)
        );
    } else if (currentSettings) {
        await updateIcon(tabId, 'idle');
        updateIconBadge(tabId, currentSettings, 0).catch(err =>
            console.warn(`Badge update failed for tab ${tabId}:`, err.message)
        );
    }
});

/**
 * chrome.tabs.onUpdated handler. Re-applies scheduled refresh rules and syncs the
 * icon/badge across navigation events: full loads ('complete') re-apply rules and
 * reset the manual-refresh timer (auto-refreshes only clear the isAutoRefresh flag);
 * SPA History-API navigation (changeInfo.url, no 'complete') re-evaluates scheduled
 * rules against the new URL; 'loading' retires missed reloads. "Tab not found"
 * errors are swallowed since cleanup is owned by onRemoved.
 * @param {number} tabId The updated tab's id.
 * @param {chrome.tabs.TabChangeInfo} changeInfo The change descriptor (status/url/...).
 * @param {chrome.tabs.Tab} tab The current tab object; bails out if it has no url.
 */
async function handleTabUpdated(tabId, changeInfo, tab) {
    const loading = changeInfo.status === 'loading';
    const navigating = loading || changeInfo.status === 'complete';
    if (!navigating && !changeInfo.url) return;
    const finish = navigating ? beginTabNavigation(tabId) : null;
    try {
        // Enqueue the load first, without delaying this URL behind a
        // subsequent navigation. The scheduler uses the same per-tab queue.
        const start = loading ? handleLoadStart(tabId) : null;
        await Promise.all([start, applyTabUpdate(tabId, changeInfo, tab)]);
    } catch (e) {
        if (!isTabNotFoundError(e)) console.warn(`handleTabUpdated failed for tab ${tabId}:`, e.message);
    } finally {
        finish?.();
    }
}

/** Re-evaluate the URL and badge while preserving event order. */
async function applyTabUpdate(tabId, changeInfo, tab) {
    const startup = ensureTimerSession();
    if (startup) {
        await startup;
        // The event may describe a placeholder that Chrome has already
        // replaced. Do not apply it to the freshly restored timer.
        const current = await chrome.tabs.get(tabId);
        if (current.url !== tab?.url || current.pendingUrl !== tab?.pendingUrl) return;
        tab = current;
    }
    // A temporary blank document can complete before Chrome commits the
    // restored web page. It must not invalidate that page's schedule or pause.
    if (!tab?.url || restoredPageUrl(tab) !== tab.url) return;
    const complete = changeInfo.status === 'complete';
    // SPA navigation can change the URL without delivering a completion.
    if (complete || changeInfo.url) {
        if (!await ensureGlobalSettingsLoaded(complete ? 'tabComplete' : 'tabNavigation')) return;
        await applyScheduledRefreshIfNeededFunc?.(tabId, tab.url, { tab, urlChanged: !!changeInfo.url });
    }
    if (complete) return handleTabComplete(tabId);

    const settings = await getTabState(tabId);
    if (settings.isActive) {
        await updateIcon(tabId, settings.isPaused ? 'paused' : 'active', settings.interval);
    } else {
        await updateIcon(tabId, 'idle');
    }
}

/**
 * Tear down all per-tab refresher resources: clear the canonical (and fallback) alarm,
 * stop the badge timer, drop the in-memory state, and remove the tab's storage keys
 * (tab_{id}, tab_{id}_remainingTime, tab_{id}_lastArmed). Safe to call on a
 * partially-initialized tab. Storage-removal errors are intentionally ignored.
 * @param {number} tabId The tab to clean up.
 */
export const cleanupRefresher = serializeTabUpdates(async tabId => {
    const tabSettings = await getTabState(tabId);

    // Clear the canonical alarm unconditionally — to cover a partially-initialized state
    // (the timer was already created but alarmName has not been persisted yet). Otherwise the
    // alarm survives the tab close and fires against a non-existent tabId.
    await clearTabAlarms(tabId, tabSettings && tabSettings.alarmName);

    clearBadgeTimer(tabId);
    clearTabState(tabId);

    try {
        await chrome.storage.local.remove([`tab_${tabId}`, `tab_${tabId}_remainingTime`, `tab_${tabId}_lastArmed`]);
    } catch (e) {
    }
});
