/**
 * Stateful Chrome mock for worker integration tests. Each test script runs
 * in a separate Node process and imports the actual worker modules.
 */
import { tabAlarmName, recoverAlarmName } from '../../background/constants.js';

/** Register listeners synchronously and let a test await their completion. */
function event() {
    const listeners = new Set();
    return {
        addListener: fn => listeners.add(fn),
        removeListener: fn => listeners.delete(fn),
        hasListener: fn => listeners.has(fn),
        fire: (...args) => Promise.all(Array.from(listeners, fn => fn(...args)))
    };
}

/** Return snapshots, never references that could hide a missed storage write. */
function storageArea(data) {
    return {
        async get(keys) {
            if (keys == null) return structuredClone(data);
            const names = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
            const result = {};
            for (const key of names) {
                if (key in data) result[key] = structuredClone(data[key]);
                else if (Object.hasOwn(keys, key)) result[key] = structuredClone(keys[key]);
            }
            return result;
        },
        async set(items) { Object.assign(data, structuredClone(items)); },
        async remove(keys) { for (const key of [keys].flat()) delete data[key]; },
        async getBytesInUse() { return 0; }
    };
}

export const local = { globalLists: { scheduledRefreshes: [], whitelist: [], blacklist: [] } };
export const sync = { globalSettings: { intervalJitterEnabled: false, pauseWhileActiveEnabled: false } };
export const tabs = new Map();
export const alarms = new Map();
export const reloads = [];
export const badges = new Map();
export const popups = new Map(); // per-tab popups, delete an entry to commit a new page

globalThis.chrome = {
    storage: { local: storageArea(local), sync: storageArea(sync), onChanged: event() },
    tabs: {
        onUpdated: event(), onRemoved: event(), onCreated: event(),
        onMoved: event(), onAttached: event(), onDetached: event(),
        async query({ windowId } = {}) {
            return structuredClone([...tabs.values()].filter(tab => windowId === undefined || tab.windowId === windowId));
        },
        async get(id) {
            if (!tabs.has(id)) throw new Error('No tab with id: ' + id);
            return { ...tabs.get(id) };
        },
        async reload(id, options) { reloads.push({ id, options }); }
    },
    alarms: {
        onAlarm: event(),
        async create(name, info) {
            const scheduledTime = info.when ?? Date.now() + info.delayInMinutes * 60000;
            alarms.set(name, { name, scheduledTime, periodInMinutes: info.periodInMinutes });
        },
        async get(name) { return structuredClone(alarms.get(name)); },
        async getAll() { return structuredClone([...alarms.values()]); },
        async clear(name) { return alarms.delete(name); }
    },
    action: {
        async setIcon() {}, async setTitle() {}, async setBadgeBackgroundColor() {},
        async setBadgeText({ tabId, text }) { badges.set(tabId, text); },
        async getPopup({ tabId }) { return 'chrome-extension://test/' + (popups.get(tabId) ?? 'popup/popup.html'); },
        async setPopup({ tabId, popup }) { popups.set(tabId, popup); }
    },
    windows: { async get(id) { return { id, focused: true }; } },
    idle: { async queryState() { return 'idle'; } },
    webNavigation: { onCommitted: event(), onCompleted: event(), onErrorOccurred: event() },
    permissions: { onAdded: event(), onRemoved: event() },
    runtime: { onMessage: event() }
};

/** Consume a one-shot before dispatch, or advance Chrome's periodic alarm. */
export async function fire(id, recovery = false) {
    const name = recovery ? recoverAlarmName(id) : tabAlarmName(id);
    const alarm = alarms.get(name);
    if (!alarm) throw new Error('Missing alarm: ' + name);
    if (alarm.periodInMinutes === undefined) alarms.delete(name);
    else alarms.set(name, { ...alarm, scheduledTime: Date.now() + alarm.periodInMinutes * 60000 });
    await chrome.alarms.onAlarm.fire({ ...alarm, scheduledTime: Date.now() });
}
