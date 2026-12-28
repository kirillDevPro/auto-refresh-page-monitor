/**
 * F5 wakes a stopped worker and the page rewrites its own address right after
 * loading. The scheduler discards the first completion because the address has
 * changed since, so the next one must restart the countdown in its place.
 * Run: node tests/test_embedded_loads_cold.mjs
 */
import assert from 'node:assert/strict';
import { local, tabs, alarms } from './fixtures/worker.mjs';
import { tabAlarmName } from '../background/constants.js';
import { initializeStateManagement } from '../background/state.js';
import { applyScheduledRefreshIfNeeded } from '../background/scheduler.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';

// A cold worker: the browser session is known but the timers were not matched
// to the tabs yet. The delay lets the address change during that.
const session = { timerSessionReady: true };
chrome.storage.session = {
    async get(keys) {
        await new Promise(resolve => setTimeout(resolve, 20));
        if (keys == null) return { ...session };
        return Object.fromEntries([keys].flat().filter(key => key in session).map(key => [key, session[key]]));
    },
    async set(items) { Object.assign(session, items); },
    async remove(keys) { for (const key of [keys].flat()) delete session[key]; }
};

const now = 1_800_000_000_000;
Date.now = () => now;
const name = tabAlarmName(1);
tabs.set(1, { id: 1, url: 'https://page.example/', status: 'complete', windowId: 1, index: 0 });
local.tab_1 = { isActive: true, isPaused: false, interval: 120, jitterMode: 'off', alarmName: name };
alarms.set(name, { name, scheduledTime: now + 20_000, periodInMinutes: 2 });
initializeStateManagement({ updateIconBadge: async () => {} });
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });

const event = change => chrome.tabs.onUpdated.fire(1, change, { ...tabs.get(1), ...change });
const events = [event({ status: 'loading' }), event({ status: 'complete' })];
await new Promise(resolve => setTimeout(resolve, 2));
const url = 'https://page.example/#home';
tabs.get(1).url = url;
events.push(event({ status: 'loading', url }), event({ status: 'complete' }));
await Promise.all(events);

// The interval is 120 s, and 20 s of the old countdown were left before F5.
assert.equal((alarms.get(name).scheduledTime - now) / 1000, 120);

console.log('PASS a discarded completion leaves the countdown restart to the next one');
process.exit(0);
