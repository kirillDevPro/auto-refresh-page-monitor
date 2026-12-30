/**
 * A server that accepts retries without ever answering them is retried on the
 * growing schedule promised by the option: 30 s, then 1, 2, 5, 10 and 30 minutes.
 * Run: node tests/test_unanswered_retry_backoff.mjs
 */
import assert from 'node:assert/strict';
import { local, tabs, alarms, reloads, fire } from './fixtures/worker.mjs';
import { recoverAlarmName } from '../background/constants.js';
import { initializeAlarmHandler } from '../background/alarmHandler.js';
import { initializeStateManagement } from '../background/state.js';
import { loadGlobalSettings } from '../background/settings.js';
import {
    initializeNavigationRecovery, handleRecoveryAlarm, checkStuckLoads
} from '../background/navigationRecovery.js';

let now = 1_800_000_000_000;
Date.now = () => now;
globalThis.self = { addEventListener() {} };
initializeStateManagement({ updateIconBadge: async () => {} });
initializeNavigationRecovery({});
initializeAlarmHandler({ handleRecoveryAlarm });
await loadGlobalSettings();

const url = 'https://silent.example/';
const monitored = { isActive: true, isPaused: false, interval: 86400, jitterMode: 'off', recoverMode: 'on' };

tabs.set(1, { id: 1, url, status: 'loading' });
local.tab_1 = { ...monitored };
await chrome.webNavigation.onErrorOccurred.fire({ tabId: 1, frameId: 0, url, error: 'net::ERR_EMPTY_RESPONSE' });

// No retry gets a response, so Chrome reports neither a commit nor an error.
const start = now;
const times = [];
for (let second = 1; second <= 7200; second++) {
    now = start + second * 1000;
    const before = reloads.length;
    if (alarms.get(recoverAlarmName(1))?.scheduledTime <= now) await fire(1, true);
    // The keepalive alarm runs this sweep every 30 seconds.
    if (second % 30 === 0) await checkStuckLoads();
    if (reloads.length > before) times.push(second);
}
// The first failure is an error, reported at once. A later one is an unanswered
// request: 45 s to give up on it, then up to 30 s until the sweep notices.
// The delays vary by 15 %.
[30, 60, 120, 300, 600, 1800].forEach((delay, i) => {
    const gap = times[i] - (times[i - 1] ?? 0);
    const wait = i ? [45, 76] : [0, 1];
    assert.ok(gap >= wait[0] + delay * 0.85 && gap <= wait[1] + delay * 1.15,
        `retry ${i + 1} after ${gap} s, expected about ${delay} s of backoff (${times.length} reloads in 2 hours)`);
});
tabs.delete(1);

// The worker stops after it took a retry in hand but before the reload, so the retry
// never reached the server. The hung page it was meant to replace still loads, and
// the retry must not skip its turn. Restore the storage of that moment.
tabs.set(2, { id: 2, url, status: 'loading' });
Object.assign(local, { tab_2: { ...monitored }, tab_2_recovery: { count: 2, nextAt: now - 1000 } });
const { reload } = chrome.tabs;
let interrupted;
chrome.tabs.reload = async () => { interrupted = structuredClone(local); };
await checkStuckLoads();
chrome.tabs.reload = reload;
Object.assign(local, interrupted);
now += 60_000;
await checkStuckLoads();
assert.equal(reloads.at(-1).id, 2, 'a lost retry is issued again');
assert.equal(local.tab_2_recovery.count, 2, 'and keeps its place in the schedule');
tabs.delete(2);

// The page answers and finishes while the sweep is looking at it.
tabs.set(3, { id: 3, url, status: 'loading' });
Object.assign(local, { tab_3: { ...monitored }, tab_3_recovery: { count: 2, nextAt: now - 1000, issued: true } });
const { get } = chrome.alarms;
chrome.alarms.get = async name => {
    chrome.alarms.get = get;
    const alarm = await get(name);
    queueMicrotask(() => chrome.webNavigation.onCompleted.fire({ tabId: 3, frameId: 0, url }));
    return alarm;
};
await checkStuckLoads();
assert.equal(alarms.has(recoverAlarmName(3)), false, 'a page that finished is not a failure');
assert.equal('tab_3_recovery' in local, false, 'and its record stays cleared');

console.log('PASS unanswered retries back off');
process.exit(0);
