/**
 * Bulk apply / clear auto-refresh across many tabs at once — every tab in a window, or every tab in
 * the active tab's group.
 *
 * Reuses the shared start/stop helpers from messageHandler.js one-way (like contextMenu.js and
 * commands.js): a service worker cannot message its own onMessage listener, so these are in-process
 * calls. This module is NEVER imported by messageHandler.js — background.js injects BULK_ACTIONS and
 * handleBulkMessage into setupMessageHandler, keeping the import graph acyclic (the DI pattern the
 * whole background/ package uses to avoid circular imports).
 *
 * Two invariants worth stating:
 *  - GLOBAL ceiling, not per-action: a bulk start counts the live refresh alarms and fills only the
 *    remaining MAX_ACTIVE_REFRESH_TABS capacity, so two starts in a row cannot sum past the ceiling.
 *    It never evicts an existing timer. STOP is uncapped — stopping only reduces load.
 *  - One interval for the whole batch: a bulk start resolves ONE interval via resolveStartInterval
 *    (rungs 2-3, since there is no single tab to read rung 1 from). Per-tab resolution would give a
 *    single action N different intervals, which is incoherent.
 */
import { startRefreshForTab, stopRefreshForTab } from './messageHandler.js';
import { getTabState } from './state.js';
import { isRefreshableUrl } from './scheduler.js';
import { resolveStartInterval } from './startInterval.js';
import { ensureGlobalSettingsLoaded } from './settings.js';
import { isTabNotFoundError } from './actionUtils.js';
import { TAB_ALARM_PREFIX, MAX_ACTIVE_REFRESH_TABS } from './constants.js';

/** Bulk apply/clear across the current window. */
const BULK_START_WINDOW = 'bulkStartWindow';
const BULK_STOP_WINDOW = 'bulkStopWindow';
/** Bulk apply/clear across the active tab's group. */
const BULK_START_GROUP = 'bulkStartGroup';
const BULK_STOP_GROUP = 'bulkStopGroup';
/** Single-button toggle used by the popup group control and the keyboard shortcut. */
const BULK_TOGGLE_GROUP = 'bulkToggleGroup';

/**
 * Message actions this module handles. Exported so background.js can hand it to setupMessageHandler
 * for dispatch without messageHandler.js importing this module (which would be a cycle).
 * @type {Set<string>}
 */
export const BULK_ACTIONS = new Set([BULK_START_WINDOW, BULK_STOP_WINDOW, BULK_START_GROUP, BULK_STOP_GROUP, BULK_TOGGLE_GROUP]);

// Serialize the decision and the whole batch. Starts share a global alarm
// budget. A second toggle or explicit stop must see the preceding batch finish.
let bulkQueue = Promise.resolve();

/**
 * Count the refresh timers currently armed, across all tabs.
 *
 * Each running (non-paused) refresh timer owns exactly one `refresh_tab_<id>` alarm, so the alarm
 * count is the live-timer count without walking per-tab storage. Used to enforce the global ceiling.
 * Fails safe to the ceiling (blocks further starts) rather than 0 on an alarms error.
 * @returns {Promise<number>} Number of armed refresh alarms.
 */
async function countActiveRefreshTimers() {
    try {
        const alarms = await chrome.alarms.getAll();
        return alarms.filter((a) => typeof a.name === 'string' && a.name.startsWith(TAB_ALARM_PREFIX)).length;
    } catch (error) {
        console.warn('bulkActions: could not count active timers, assuming full', error);
        return MAX_ACTIVE_REFRESH_TABS;
    }
}

/**
 * A tab belongs to a real group only when its groupId is a non-negative integer.
 *
 * chrome.tabs.query treats a negative groupId (TAB_GROUP_ID_NONE = -1) as "match EVERY ungrouped tab in
 * EVERY window", so every group-scoped action guards on this first to avoid fanning out catastrophically.
 * @param {*} groupId
 * @returns {boolean}
 */
function isRealGroupId(groupId) {
    return Number.isInteger(groupId) && groupId >= 0;
}

/**
 * Read whether a tab currently has a running (active, non-paused) refresh timer.
 * @param {number} tabId - Tab id.
 * @returns {Promise<boolean>} true if the tab's state is active and not paused.
 */
async function isTabRunning(tabId) {
    try {
        const s = await getTabState(tabId);
        return !!(s && s.isActive && !s.isPaused);
    } catch (error) {
        return false;
    }
}

/**
 * The serialized critical section of a bulk start: count the live timers, take only the remaining
 * global capacity (already-running tabs never draw capacity, so repeating the action keeps making
 * progress), and arm sequentially. Only ever runs one-at-a-time via the bulk queue.
 * @param {chrome.tabs.Tab[]} eligible - Refreshable http(s) tabs in scope.
 * @param {number} interval - The one interval to arm every started tab with.
 * @returns {Promise<{started: number, failed: number, capped: number}>}
 */
async function admitAndArmEligibleTabs(eligible, interval) {
    // Only tabs without a running timer draw down capacity; already-running ones are left as-is. The
    // running-checks are independent per-tab reads, so run them concurrently before the sequential arm.
    const running = await Promise.all(eligible.map((tab) => isTabRunning(tab.id)));
    const needStart = eligible.filter((_, i) => !running[i]);
    const active = await countActiveRefreshTimers();
    const capacity = Math.max(0, MAX_ACTIVE_REFRESH_TABS - active);
    const toStart = needStart.slice(0, capacity);
    const capped = needStart.length - toStart.length;

    let started = 0;
    let failed = 0;
    for (const tab of toStart) {
        try {
            const result = await startRefreshForTab(tab.id, { interval, isCustom: false });
            if (result && result.ok) started++;
            else failed++;
        } catch (error) {
            if (!isTabNotFoundError(error)) console.warn('bulkActions: start failed for tab', tab.id, error);
            failed++;
        }
    }
    return { started, failed, capped };
}

/**
 * Stop refresh on every active tab in a scope, including paused tabs and regardless of URL.
 *
 * Unlike start, stop must NOT filter by isRefreshableUrl: a tab that started on an http page and then
 * navigated to chrome:// still has a live timer, and "stop all" must reach it. Uncapped, best-effort
 * per tab; only tabs whose state is active are counted as stopped.
 * @param {chrome.tabs.Tab[]} tabs - All scoped tabs (raw query result, not URL-filtered).
 * @returns {Promise<{stopped: number, failed: number}>}
 */
async function stopTabs(tabs) {
    let stopped = 0;
    let failed = 0;
    for (const tab of tabs) {
        if (!Number.isInteger(tab.id) || tab.id <= 0) continue;
        try {
            const s = await getTabState(tab.id);
            if (!(s && s.isActive)) continue; // nothing to stop
            await stopRefreshForTab(tab.id);
            stopped++;
        } catch (error) {
            if (!isTabNotFoundError(error)) console.warn('bulkActions: stop failed for tab', tab.id, error);
            failed++;
        }
    }
    return { stopped, failed };
}

/**
 * Resolve a usable windowId. The popup passes its active tab's windowId explicitly; this guards the
 * case where it is missing or invalid, resolving the active tab's window rather than letting
 * chrome.tabs.query({windowId: undefined}) fan out to EVERY window. Never uses {currentWindow:true},
 * which in a service worker means the last-focused window and can drift after a focus change.
 * @param {*} windowId - The requested window id, possibly undefined.
 * @returns {Promise<number|null>} A concrete window id, or null when none can be resolved.
 */
async function resolveWindowId(windowId) {
    if (Number.isInteger(windowId)) return windowId;
    try {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        return active && Number.isInteger(active.windowId) ? active.windowId : null;
    } catch (error) {
        console.warn('bulkActions: could not resolve the active window', error);
        return null;
    }
}

/**
 * Partition a raw tab list into the refreshable (http/https) ones and a skipped count.
 * @param {chrome.tabs.Tab[]} tabs - Raw query result.
 * @returns {{eligible: chrome.tabs.Tab[], skipped: number, total: number}}
 */
function partitionEligible(tabs) {
    const eligible = tabs.filter((t) => Number.isInteger(t.id) && t.id > 0 && isRefreshableUrl(t.url));
    return { eligible, skipped: tabs.length - eligible.length, total: tabs.length };
}

/**
 * Decide whether a bulk toggle over a tab set should start or stop: stop if any scoped tab is active,
 * otherwise start. Considers every scoped tab regardless of URL, including paused tabs.
 * @param {chrome.tabs.Tab[]} tabs - All scoped tabs.
 * @returns {Promise<boolean>} true if at least one scoped tab is currently active.
 */
async function anyActive(tabs) {
    for (const tab of tabs) {
        if (!Number.isInteger(tab.id) || tab.id <= 0) continue;
        try {
            const s = await getTabState(tab.id);
            if (s && s.isActive) return true;
        } catch (error) {
            // A tab that vanished mid-check simply doesn't count as active.
        }
    }
    return false;
}

/**
 * Query a scope once. The same set of tabs decides a toggle and receives
 * the operation. Explicit stops and the stop half of a toggle are uncapped
 * and remain available even when settings cannot be read.
 * @param {'window'|'group'} scope
 * @param {number} id
 * @param {'start'|'stop'|'toggle'} action
 * @returns {Promise<object>} Summary for the requesting UI.
 */
async function applyBulkAction(scope, id, action) {
    const empty = { scope, started: 0, skipped: 0, failed: 0, capped: 0, total: 0 };
    if (scope === 'group') {
        // Querying group -1 would target every ungrouped tab in every window.
        if (!isRealGroupId(id)) return { scope, ineligible: true };
    } else {
        id = await resolveWindowId(id);
        if (id === null) return action === 'stop' ? { scope, stopped: 0, failed: 0, total: 0 } : empty;
    }
    const tabs = await chrome.tabs.query(scope === 'group' ? { groupId: id } : { windowId: id });
    if (action === 'stop' || (action === 'toggle' && await anyActive(tabs))) {
        return { scope, ...await stopTabs(tabs), total: tabs.length };
    }
    if (!await ensureGlobalSettingsLoaded('bulkActions')) return empty;
    const { eligible, skipped, total } = partitionEligible(tabs);
    const interval = await resolveStartInterval(null);
    const result = await admitAndArmEligibleTabs(eligible, interval);
    return { scope, ...result, skipped, total };
}

/** A rejected query or start must not block later actions. */
function queueBulkAction(scope, id, action) {
    const result = bulkQueue.then(() => applyBulkAction(scope, id, action));
    bulkQueue = result.catch(() => {});
    return result;
}

/** Toggle every tab in the current window, including paused timers. */
export function bulkToggleWindow(windowId) {
    return queueBulkAction('window', windowId, 'toggle');
}

/** Toggle the active tab's group, or do nothing for an ungrouped tab. */
export function bulkToggleGroup(groupId) {
    return queueBulkAction('group', groupId, 'toggle');
}

/** Dispatch a window or group action from the popup. */
export async function handleBulkMessage(request) {
    switch (request.action) {
        case BULK_START_WINDOW: return queueBulkAction('window', request.windowId, 'start');
        case BULK_STOP_WINDOW: return queueBulkAction('window', request.windowId, 'stop');
        case BULK_START_GROUP: return queueBulkAction('group', request.groupId, 'start');
        case BULK_STOP_GROUP: return queueBulkAction('group', request.groupId, 'stop');
        case BULK_TOGGLE_GROUP: return bulkToggleGroup(request.groupId);
        default: return null;
    }
}
