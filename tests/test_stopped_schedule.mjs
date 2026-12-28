/**
 * Stop on a tab that a schedule rule refreshes lasts until the page navigates.
 * An embedded frame loading in the stopped page is not a navigation.
 * Run: node tests/test_stopped_schedule.mjs
 */
import assert from 'node:assert/strict';
import { local, tabs, alarms, popups } from './fixtures/worker.mjs';
import { tabAlarmName } from '../background/constants.js';
import { loadGlobalSettings } from '../background/settings.js';
import { initializeStateManagement } from '../background/state.js';
import { applyScheduledRefreshIfNeeded, reapplyScheduledRefreshesToAllTabs } from '../background/scheduler.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import { stopRefreshForTab } from '../background/messageHandler.js';

local.globalLists.scheduledRefreshes = [{ id: 'r', url: 'https://page.example/*', interval: 60, enabled: true }];
initializeStateManagement({ updateIconBadge: async () => {} });
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
await loadGlobalSettings();

/** Deliver the event pair Chrome sends for any load. A new document drops per-tab popups. */
async function load({ document = false, url } = {}) {
    if (document) popups.delete(1);
    if (url) tabs.get(1).url = url;
    for (const change of [{ status: 'loading', ...(url && { url }) }, { status: 'complete' }]) {
        await chrome.tabs.onUpdated.fire(1, change, { ...tabs.get(1), status: change.status });
    }
}
const running = () => alarms.has(tabAlarmName(1)) && local.tab_1.isActive;

tabs.set(1, { id: 1, url: 'https://page.example/', status: 'complete', windowId: 1, index: 0 });
await load({ document: true });
assert.ok(running(), 'the rule starts the timer');

await stopRefreshForTab(1);
await load();
assert.ok(!running(), 'a frame load must not bring back a stopped timer');

await load({ document: true });
assert.ok(running(), 'reloading the page applies the rule again');

await stopRefreshForTab(1);
await load({ url: 'https://page.example/next' });
assert.ok(running(), 'an address change applies the rule again');

await stopRefreshForTab(1);
tabs.get(1).url = 'https://page.example/last';
await chrome.tabs.onUpdated.fire(1, { status: 'complete', url: tabs.get(1).url }, tabs.get(1));
assert.ok(running(), 'an address reported with the completion counts too');

await stopRefreshForTab(1);
await load();
await reapplyScheduledRefreshesToAllTabs();
assert.ok(running(), 'saving the rules applies them again');

console.log('PASS a stopped schedule waits for a navigation');
process.exit(0);
