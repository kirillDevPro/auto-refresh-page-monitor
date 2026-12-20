// state.js — in-memory per-tab refresh-state cache (activeTabRefreshers), kept in sync with
// chrome.storage.local (tab_{id} state + tab_{id}_remainingTime). Provides read/write/clear
// helpers and the single rounding-policy source for an alarm's remaining seconds, plus a
// dependency-injected badge-update callback. Survives SW restarts via the storage mirror.
import { tabAlarmName } from './constants.js';
import { ensureTimerSession } from './timerSession.js';

// In-memory cache of tab states { tabId: { settings... }}
const activeTabRefreshers = {};
const pendingReads = new Map();
const tabUpdates = new Map();
const navigatingTabs = new Set();

/**
 * Capture a navigation event before the first await. It may have woken the
 * worker itself, in which case tabs.get already reports the finished page.
 * @returns {Function} Release the observation when the event handler finishes.
 */
export function beginTabNavigation(tabId) {
    navigatingTabs.add(tabId);
    return () => navigatingTabs.delete(tabId);
}

/**
 * Queue a read/modify/write operation behind earlier updates to the same tab.
 * The callback owns its whole alarm + storage transition. Do not nest queued
 * operations or hold the queue while waiting for a page reload.
 * @param {Function} operation - Receives tabId followed by its usual arguments.
 * @returns {Function} Same arguments and promise result, serialized per tab.
 */
export function serializeTabUpdates(operation) {
    return (tabId, ...args) => {
        const previous = tabUpdates.get(tabId) || Promise.resolve();
        const result = previous.then(() => operation(tabId, ...args));
        const release = () => {
            if (tabUpdates.get(tabId) === tail) tabUpdates.delete(tabId);
        };
        // A failed operation still rejects for its caller. The next one can run.
        const tail = result.then(release, release);
        tabUpdates.set(tabId, tail);
        return result;
    };
}

// Dependencies that will be injected or imported later
let updateIconBadgeFunc;

/**
 * Inject this module's runtime dependencies (avoids circular imports).
 * @param {{updateIconBadge: function}} [dependencies] - Provides the badge-update callback used after each state write.
 */
export function initializeStateManagement(dependencies) {
    if (dependencies) {
        updateIconBadgeFunc = dependencies.updateIconBadge;
    }
}

// --- Core Timer and State Management ---

// Whole seconds until the alarm fires (never below 0); null -> 0. The single source of the
// rounding policy — used by updateTabStorageAndState, getRemainingTimeForAlarm and
// iconController.ensureBadgeTimer (which already hold the alarm, so an extra chrome.alarms.get is unneeded).
/**
 * Compute whole seconds remaining until the alarm fires, floored at 0.
 * @param {chrome.alarms.Alarm|null|undefined} alarm - The alarm; null/undefined yields 0.
 * @returns {number} Rounded seconds until scheduledTime, never negative.
 */
export function alarmRemainingSeconds(alarm) {
    return alarm ? Math.max(0, Math.round((alarm.scheduledTime - Date.now()) / 1000)) : 0;
}

/**
 * Write a tab's settings to the in-memory cache and chrome.storage.local, recompute its
 * remaining time (from the live alarm when active/unpaused, the full interval if the alarm
 * isn't created yet, or the paused remaining time), persist it, and trigger the badge update.
 * @param {number} tabId - The tab whose state is being updated.
 * @param {object} settings - The tab's refresh settings (isActive, isPaused, interval, remainingTimeOnPause, ...).
 * @returns {Promise<number>} Remaining seconds published with this state.
 */
export async function updateTabStorageAndState(tabId, settings) {
    const key = `tab_${tabId}`;
    if (settings && !settings.isAutoRefresh) delete settings.awaitingLoadStart;
    if (settings && !settings.isActive) delete settings.restore;
    if (settings?.isActive) delete settings.stoppedByUser;

    let remainingTime = 0;
    if (settings && settings.isActive && !settings.isPaused && settings.interval) {
        const alarm = await chrome.alarms.get(tabAlarmName(tabId));
        // Full interval if alarm not found (e.g., just created)
        remainingTime = alarm ? alarmRemainingSeconds(alarm) : settings.interval;
    } else if (settings && settings.isPaused && settings.remainingTimeOnPause !== undefined) {
        remainingTime = settings.remainingTimeOnPause;
    }
    // Publish the timer and its countdown together, including to storage listeners.
    await chrome.storage.local.set({ [key]: settings, [`${key}_remainingTime`]: remainingTime });
    activeTabRefreshers[tabId] = { ...settings };
    
    if (updateIconBadgeFunc) {
        updateIconBadgeFunc(tabId, settings, remainingTime).catch(err =>
            console.warn(`Badge update failed for tab ${tabId}:`, err.message)
        );
    } else {
        console.warn("updateIconBadgeFunc not initialized in state.js");
    }
    return remainingTime;
}

/**
 * Return a deep copy of a tab's state, reading from the in-memory cache or falling back to
 * chrome.storage.local (caching the result, or {} when absent) so SW restarts still resolve state.
 * @param {number} tabId - The tab to look up.
 * @returns {Promise<object>} A deep-cloned copy of the tab's settings (never the live cache object).
 */
export async function getTabState(tabId) {
    if (!activeTabRefreshers[tabId] && chrome.storage.session) await ensureTimerSession();
    if (!activeTabRefreshers[tabId]) {
        const key = `tab_${tabId}`;
        if (!pendingReads.has(tabId)) {
            const read = chrome.storage.local.get(key).then(async result => {
                const state = result[key] || {};
                // A worker can wake during an automatic navigation, or long after
                // its completion was missed. Only the former still owns a load.
                if (state.isAutoRefresh && !navigatingTabs.has(tabId)) {
                    const tab = await chrome.tabs.get(tabId).catch(() => null);
                    state.isAutoRefresh = tab?.status === 'loading' || navigatingTabs.has(tabId);
                    if (!state.isAutoRefresh) delete state.awaitingLoadStart;
                }
                // A write or cleanup may have completed while storage was reading.
                if (pendingReads.get(tabId) !== read || activeTabRefreshers[tabId]) return;
                activeTabRefreshers[tabId] = state;
            }).finally(() => {
                if (pendingReads.get(tabId) === read) pendingReads.delete(tabId);
            });
            pendingReads.set(tabId, read);
        }
        await pendingReads.get(tabId);
    }
    return JSON.parse(JSON.stringify(activeTabRefreshers[tabId] || {}));
}

/**
 * Report a live alarm's remaining seconds. An early control can arrive after
 * transfer wrote the countdown but before the first alarm was armed. A stamp
 * distinguishes a consumed one-shot from that initial unarmed state.
 * @param {string} alarmName - The alarm name to query.
 * @param {number} [tabId] - Allow the initial countdown for a popup read or pause.
 * @returns {Promise<number>} Whole seconds until the alarm fires, or 0.
 */
export async function getRemainingTimeForAlarm(alarmName, tabId) {
    try {
        const alarm = await chrome.alarms.get(alarmName);
        if (alarm || tabId === undefined) return alarmRemainingSeconds(alarm);
        const armed = `tab_${tabId}_lastArmed`;
        const remaining = `tab_${tabId}_remainingTime`;
        const stored = await chrome.storage.local.get([armed, remaining]);
        if (!stored[armed] && Number.isFinite(stored[remaining])) return Math.max(0, stored[remaining]);
    } catch (e) {
    }
    return 0;
}

/**
 * Remove a tab's entry from the in-memory cache (does not touch chrome.storage.local).
 * @param {number} tabId - The tab to evict from the cache.
 */
export function clearTabState(tabId) {
    pendingReads.delete(tabId);
    delete activeTabRefreshers[tabId];
}

/** Recheck the latest state under the same queue as pause, stop and navigation. */
const updateTimerPosition = serializeTabUpdates(async (tabId, positions) => {
    const position = (await positions).get(tabId);
    const state = activeTabRefreshers[tabId];
    if (!position || !state?.restore) return;
    if (state.restore.index === position.index && state.restore.windowId === position.windowId) return;
    await updateTabStorageAndState(tabId, { ...state, restore: { ...state.restore, ...position } });
});

/**
 * Chrome reports only the tab being moved, even when its neighbours shift.
 * Query once per affected window, skipping ordinary appends and empty windows.
 * A cold worker gets the current positions from the startup scan.
 */
export async function syncTimerPositions(windowId, from = 0, to = Infinity, attachedId) {
    // A previous move or start may still be writing its position. Include
    // queued tabs even when their old cached index is outside this range.
    const affected = new Set(tabUpdates.keys());
    for (const [key, { restore }] of Object.entries(activeTabRefreshers)) {
        if (!restore) continue;
        if (Number(key) === attachedId || (restore.windowId === windowId && restore.index >= from && restore.index <= to)) {
            affected.add(Number(key));
        }
    }
    if (!affected.size) return;
    const positions = chrome.tabs.query({ windowId }).then(tabs => new Map(
        tabs.map(tab => [tab.id, { windowId, index: tab.index }])
    ));
    try {
        // Observe the query immediately even if a tab's update queue is busy.
        await Promise.all([positions, ...Array.from(affected, id => updateTimerPosition(id, positions))]);
    } catch (error) {
        console.warn('Failed to update timer positions:', error.message);
    }
}
