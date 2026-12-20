/**
 * Short state transitions shared by ordinary and recovery reloads. The
 * per-tab queue stays available to controls while Chrome reloads the page.
 */
import { getTabState, updateTabStorageAndState, serializeTabUpdates } from './state.js';
import { isTabClosed } from './iconController.js';
import { claimReloadStart, interruptPreparingReload, isReloadCancelled } from './inFlightTabs.js';
import { isAllowedByUrlRules, resolveRecoverMode } from './settings.js';
import { isRefreshableUrl, urlMatchesAnyEnabledSchedule, deactivateScheduledTab } from './scheduler.js';
import { restoredPageUrl } from './timerSession.js';

/** Mark an extension-initiated load so completion preserves the countdown. */
const markReload = serializeTabUpdates(async tabId => {
    const state = await getTabState(tabId);
    if (isTabClosed(tabId) || isReloadCancelled(tabId) || !state.isActive || state.isPaused) return false;
    state.isAutoRefresh = true;
    // The response can arrive after this worker has gone to sleep.
    state.awaitingLoadStart = true;
    await updateTabStorageAndState(tabId, state);
    return true;
});

/**
 * A separate queue entry lets a stop, pause or mode edit received while
 * saving the marker take effect before we issue the actual reload.
 */
const checkTarget = serializeTabUpdates(async (tabId, pendingRecovery) => {
    const state = await getTabState(tabId);
    if (isTabClosed(tabId) || isReloadCancelled(tabId) || !state.isActive || state.isPaused || !state.isAutoRefresh) return;
    const pending = !pendingRecovery || await pendingRecovery();
    const tab = await chrome.tabs.get(tabId);
    const { url } = tab;
    const scheduleUrl = restoredPageUrl(tab);
    const canRecover = !pendingRecovery || (pending && chrome.webNavigation && resolveRecoverMode(state.recoverMode));
    if (state.isScheduled && scheduleUrl && !urlMatchesAnyEnabledSchedule(scheduleUrl)) {
        await deactivateScheduledTab(tabId, state);
        return;
    }
    if (!canRecover || !isRefreshableUrl(url) || !isAllowedByUrlRules(url) || !claimReloadStart(tabId)) {
        state.isAutoRefresh = false;
        await updateTabStorageAndState(tabId, state);
        return;
    }
    return { settings: state, url };
});

/**
 * @param {number} tabId - The caller holds the shared in-flight lock for this tab.
 * @param {Function} [pendingRecovery] - Check the retry is still outstanding.
 * @returns {Promise<object|undefined>} Fresh state and URL, or no reload.
 */
export async function prepareReload(tabId, pendingRecovery) {
    if (!await markReload(tabId)) return;
    return checkTarget(tabId, pendingRecovery);
}

/**
 * The first load belongs to our request. A second load supersedes it even
 * when Chrome omitted the previous completion. Persist the transition so
 * both events may be handled by different worker instances.
 */
const recordLoadStart = serializeTabUpdates(async (tabId, interrupted) => {
    if (isTabClosed(tabId)) return;
    const state = await getTabState(tabId);
    if (!state.isAutoRefresh) return;
    state.isAutoRefresh = !interrupted && state.awaitingLoadStart === true;
    delete state.awaitingLoadStart;
    await updateTabStorageAndState(tabId, state);
});

/** Interrupt preparation synchronously, before joining the per-tab queue. */
export function handleLoadStart(tabId) {
    return recordLoadStart(tabId, interruptPreparingReload(tabId));
}

/** Undo only our marker if Chrome rejected the reload. */
export const clearReloadMarker = serializeTabUpdates(async tabId => {
    if (isTabClosed(tabId) || isReloadCancelled(tabId)) return;
    const state = await getTabState(tabId);
    if (!state.isAutoRefresh) return;
    state.isAutoRefresh = false;
    await updateTabStorageAndState(tabId, state);
});
