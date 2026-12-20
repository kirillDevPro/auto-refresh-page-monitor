/**
 * Short state transitions shared by ordinary and recovery reloads. The
 * per-tab queue stays available to controls while Chrome reloads the page.
 */
import { getTabState, updateTabStorageAndState, serializeTabUpdates } from './state.js';
import { isTabClosed } from './iconController.js';
import { isReloadCancelled } from './inFlightTabs.js';
import { isAllowedByUrlRules, resolveRecoverMode } from './settings.js';
import { isRefreshableUrl, urlMatchesAnyEnabledSchedule, deactivateScheduledTab } from './scheduler.js';

// Chrome can deliver 'loading' after tabs.reload resolves. Only the next
// navigation belongs to that call, even if its 'complete' never arrives.
const expectedStarts = new Set();

/** Consume a pending automatic navigation on its first event or tab removal. */
export function takeExpectedReloadStart(tabId) {
    return expectedStarts.delete(tabId);
}

/** Only an actual reload may claim the next navigation event. */
export async function reloadTab(tabId, options) {
    expectedStarts.add(tabId);
    try {
        await chrome.tabs.reload(tabId, options);
    } catch (error) {
        expectedStarts.delete(tabId);
        throw error;
    }
}

/** Mark an extension-initiated load so completion preserves the countdown. */
const markReload = serializeTabUpdates(async tabId => {
    const state = await getTabState(tabId);
    if (isTabClosed(tabId) || isReloadCancelled(tabId) || !state.isActive || state.isPaused) return false;
    state.isAutoRefresh = true;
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
    const { url } = await chrome.tabs.get(tabId);
    const canRecover = !pendingRecovery || (pending && chrome.webNavigation && resolveRecoverMode(state.recoverMode));
    if (state.isScheduled && url && !urlMatchesAnyEnabledSchedule(url)) {
        await deactivateScheduledTab(tabId, state);
        return;
    }
    if (!canRecover || !isRefreshableUrl(url) || !isAllowedByUrlRules(url)) {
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

/** Undo only our marker if Chrome rejected the reload. */
export const clearReloadMarker = serializeTabUpdates(async tabId => {
    if (isTabClosed(tabId) || isReloadCancelled(tabId)) return;
    const state = await getTabState(tabId);
    if (!state.isAutoRefresh) return;
    state.isAutoRefresh = false;
    await updateTabStorageAndState(tabId, state);
});
