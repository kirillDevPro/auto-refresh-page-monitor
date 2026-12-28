// tabLifecycle.js — chrome.tabs lifecycle handlers for the service worker.
// Registers onRemoved (cleanup on close) and onUpdated (navigation) listeners:
// re-applies URL-pattern scheduled refresh rules on both full page loads ('complete')
// and SPA History-API navigation (changeInfo.url with no 'complete'), distinguishes
// extension auto-refreshes from user manual reloads to decide whether to reset the
// timer, and keeps the toolbar icon/badge in sync with each tab's state.
import { beginTabNavigation, getTabState, clearTabState, updateTabStorageAndState, serializeTabUpdates, syncTimerPositions } from './state.js';
import { updateIcon, updateIconBadge, clearBadgeTimer, markTabAsClosed, isTabClosed } from './iconController.js';
import { isTabNotFoundError } from './actionUtils.js';
import { scheduleTabRefresh, clearTabAlarms } from './alarmUtils.js';
import { tabAlarmName } from './constants.js';
import { handleLoadStart } from './reload.js';
import { isTimerSessionReady, restoredPageUrl } from './timerSession.js';

// Injected from scheduler.js via initializeTabLifecycleHandlers — avoids a circular import.
let applyScheduledRefreshIfNeededFunc;

// The regular popup. Its fragment, which the popup ignores, marks a page as seen.
const POPUP = 'popup/popup.html';
const SEEN_PAGE_POPUP = `${POPUP}#seen`;
const loadCounts = new Map(); // tabId -> number of 'loading' events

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
    loadCounts.delete(tabId);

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
 * Tell a newly loaded page from an embedded frame load or an in-page address
 * change. tabs.onUpdated reports the same loading/complete pair for all of
 * them, but Chrome drops per-tab action values only when the main frame
 * commits a new document. A missing marker therefore means a new page.
 * @param {number} tabId - The tab that reported a completed load.
 * @returns {Promise<boolean>} True for an unmarked page, or if unknown.
 */
async function isNewPage(tabId) {
    try {
        return !(await chrome.action.getPopup({ tabId })).endsWith(SEEN_PAGE_POPUP);
    } catch (error) {
        if (!isTabNotFoundError(error)) console.warn(`Page check failed for tab ${tabId}:`, error.message);
        return true;
    }
}

/**
 * Mark a page once its load has been applied. Another load may have started
 * since, and the marker could then hide a page that has not completed yet.
 * Leave the tab unmarked in that case, so that the next completion counts.
 * Call from the tab queue, no completion can see a marker that is taken back.
 * @param {number} tabId - The tab whose load was applied.
 * @param {number} loads - Its load count when the completion arrived.
 */
async function markPageSeen(tabId, loads) {
    const current = () => (loadCounts.get(tabId) || 0) === loads;
    if (!current()) return;
    await chrome.action.setPopup({ tabId, popup: SEEN_PAGE_POPUP });
    if (!current()) await chrome.action.setPopup({ tabId, popup: POPUP });
}

/**
 * Apply a completed navigation to the latest tab state after the scheduler
 * and any intervening controls finish updating it.
 * @param {number} tabId - The tab whose page completed.
 * @param {Promise<void|false>} reconciliation - The scheduler's pass over this event.
 * @param {number} loads - The tab's load count when the event arrived.
 */
const handleTabComplete = serializeTabUpdates(async (tabId, reconciliation, loads) => {
    if (await reconciliation === false) return;
    if (isTabClosed(tabId)) return;
    const newPage = await isNewPage(tabId);
    const currentSettings = await getTabState(tabId);

    if (currentSettings && currentSettings.isActive && !currentSettings.isPaused) {
        const alarmName = currentSettings.alarmName || tabAlarmName(tabId);
        if (newPage && !currentSettings.isAutoRefresh) {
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
    if (newPage) await markPageSeen(tabId, loads);
});

/**
 * chrome.tabs.onUpdated handler. Re-applies scheduled refresh rules and syncs the
 * icon/badge across navigation events: full loads ('complete') re-apply rules and
 * reset the timer when the user loaded a page (auto-refreshes only clear the
 * isAutoRefresh flag, embedded frames and address changes keep the countdown);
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
    if (loading) loadCounts.set(tabId, (loadCounts.get(tabId) || 0) + 1);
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
    // A temporary blank document can complete before Chrome commits the
    // restored web page. It must not invalidate that page's schedule or pause.
    if (!tab?.url || restoredPageUrl(tab) !== tab.url) return;
    const complete = changeInfo.status === 'complete';
    // SPA navigation can change the URL without delivering a completion.
    if (complete || changeInfo.url) {
        // Join the tab queue synchronously. A stop received while startup
        // is preparing storage must run after this earlier navigation.
        const reconciliation = applyScheduledRefreshIfNeededFunc?.(tabId, tab.url, {
            tab, urlChanged: !!changeInfo.url, navigation: complete ? 'tabComplete' : 'tabNavigation',
            verifySnapshot: !isTimerSessionReady(), isNewPage: complete && isNewPage
        });
        // Reserve both queue positions before yielding to a later resume.
        if (complete) return handleTabComplete(tabId, reconciliation, loadCounts.get(tabId) || 0);
        if (await reconciliation === false) return;
    }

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
