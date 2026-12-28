/**
 * A page that keeps loading embedded frames or rewriting its own address must
 * still be refreshed on time, while a real page load restarts the countdown.
 *
 * Chrome reports all of these through tabs.onUpdated with the same
 * loading/complete pair. It drops per-tab chrome.action values only when the
 * main frame commits a new document, which the mock below reproduces.
 * Run: node tests/test_embedded_loads.mjs
 */
import assert from 'node:assert/strict';
import { local, tabs, alarms, reloads, popups, fire } from './fixtures/worker.mjs';
import { tabAlarmName } from '../background/constants.js';
import { loadGlobalSettings } from '../background/settings.js';
import { initializeStateManagement, serializeTabUpdates } from '../background/state.js';
import { initializeAlarmHandler } from '../background/alarmHandler.js';
import { applyScheduledRefreshIfNeeded } from '../background/scheduler.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import { setupMessageHandler, startRefreshForTab } from '../background/messageHandler.js';

let now = 1_800_000_000_000;
Date.now = () => now;
initializeStateManagement({ updateIconBadge: async () => {} });
setupMessageHandler({});
initializeAlarmHandler({});
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
await loadGlobalSettings();

/** Deliver the event pair Chrome sends for any kind of load in a tab. */
async function load(id, { document = false, url } = {}) {
    if (document) popups.delete(id);
    if (url) tabs.get(id).url = url;
    const change = url ? { status: 'loading', url } : { status: 'loading' };
    await Promise.all([
        chrome.tabs.onUpdated.fire(id, change, { ...tabs.get(id), status: 'loading' }),
        chrome.tabs.onUpdated.fire(id, { status: 'complete' }, { ...tabs.get(id), status: 'complete' })
    ]);
}

/** Seconds from now until the tab's refresh alarm. */
const due = id => (alarms.get(tabAlarmName(id)).scheduledTime - now) / 1000;

/** Open a page, then start a 30 second timer on it. */
async function open(id) {
    tabs.set(id, { id, url: 'https://page.example/', status: 'complete', windowId: 1, index: id });
    await load(id, { document: true });
    await startRefreshForTab(id, { interval: 30, jitterMode: 'off' });
    assert.equal(due(id), 30);
}

// A frame reloading every 10 s: 30 - 10 = 20 s left, then 30 - 20 = 10 s left.
await open(1);
for (const left of [20, 10]) {
    now += 10_000;
    await load(1);
    assert.equal(due(1), left, 'an embedded frame must not postpone the refresh');
}
now += 10_000;
await fire(1);
assert.equal(reloads.length, 1, 'the page is refreshed after one interval');
await load(1, { document: true });
assert.equal(local.tab_1.isAutoRefresh, false);
assert.equal(due(1), 30);
now += 10_000;
await load(1);
assert.equal(due(1), 20, 'frames of the refreshed page do not postpone the next cycle');

// history.pushState changes the address without loading a page.
await open(2);
now += 10_000;
await load(2, { url: 'https://page.example/?view=2' });
assert.equal(due(2), 20, 'an address rewrite must not postpone the refresh');

// F5 and following a link replace the document, so the countdown restarts.
await open(3);
now += 10_000;
await load(3, { document: true });
assert.equal(due(3), 30, 'a manual reload restarts the countdown');
now += 10_000;
await load(3, { document: true, url: 'https://page.example/next' });
assert.equal(due(3), 30, 'opening another page restarts the countdown');

// F5 while the completion of an automatic refresh still waits in the tab's
// queue. The older event must not claim the page that F5 has just loaded.
await open(4);
now += 30_000;
await fire(4);
const gate = Promise.withResolvers();
const busy = serializeTabUpdates(() => gate.promise)(4);
const automatic = load(4, { document: true });
await new Promise(resolve => setImmediate(resolve));
now += 10_000;
const manual = load(4, { document: true });
await new Promise(resolve => setImmediate(resolve));
gate.resolve();
await Promise.all([busy, automatic, manual]);
assert.equal(due(4), 30, 'a manual reload restarts the countdown behind a queued completion');

// A second F5 commits while the first one's completion is being marked. The
// marker then lands on the new page, whose own completion must still count,
// even if it arrives before the marker is confirmed.
for (const early of [false, true]) {
    const id = early ? 6 : 5;
    await open(id);
    const { setPopup } = chrome.action;
    const event = status => chrome.tabs.onUpdated.fire(id, { status }, { ...tabs.get(id), status });
    const pending = [];
    chrome.action.setPopup = async details => {
        chrome.action.setPopup = setPopup;
        popups.delete(id);
        pending.push(event('loading'));
        await setPopup(details);
        if (early) pending.push(event('complete'));
    };
    let armed = 0;
    const { create } = chrome.alarms;
    chrome.alarms.create = (...args) => { armed++; return create(...args); };
    await load(id, { document: true });
    if (!early) pending.push(event('complete'));
    await Promise.all(pending);
    chrome.alarms.create = create;
    assert.equal(armed, 2, 'both manual reloads restart the countdown');
    now += 10_000;
    await load(id);
    assert.equal(due(id), 20, 'frames of the newest page keep its countdown');
}

// Chrome rejects the new alarm after F5 has cleared the old one. The page must
// not count as handled, or the next completion would leave the tab unarmed.
await open(7);
const { create } = chrome.alarms;
const { warn } = console;
chrome.alarms.create = async () => { throw new Error('transient'); };
console.warn = () => {};
await load(7, { document: true });
console.warn = warn;
chrome.alarms.create = create;
await load(7);
assert.equal(due(7), 30, 'the next completion repeats a failed countdown restart');

console.log('PASS embedded loads keep the countdown, page loads restart it');
process.exit(0);
