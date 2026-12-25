/**
 * A page that hangs on every load is retried on the growing schedule promised
 * by the option's description: 30 s, then 1, 2, 5, 10 and 30 minutes.
 * Run: node tests/test_stuck_load_backoff.mjs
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

/** Seconds at which a tab is reloaded while every load behaves as told. */
async function watch(id, seconds, afterReload) {
    const url = 'https://hang.example/';
    const start = now;
    const times = [];
    tabs.set(id, { id, url, status: 'loading' });
    local[`tab_${id}`] = { isActive: true, isPaused: false, interval: 86400, jitterMode: 'off', recoverMode: 'on' };
    const commit = () => chrome.webNavigation.onCommitted.fire({ tabId: id, frameId: 0, url });
    await commit();
    for (let second = 1; second <= seconds; second++) {
        now = start + second * 1000;
        const before = reloads.length;
        if (alarms.get(recoverAlarmName(id))?.scheduledTime <= now) await fire(id, true);
        // The keepalive alarm runs this sweep every 30 seconds.
        if (second % 30 === 0) await checkStuckLoads();
        if (reloads.length > before) times.push(second);
        await afterReload(second - times.at(-1), commit);
    }
    tabs.delete(id);
    return times;
}

// Each load commits at once and never completes. A load counts as stuck after
// 45 s, the sweep notices within 30 s more, and the delays vary by 15 %.
const hanging = await watch(1, 7200, (age, commit) => age === 0 && commit());
const gaps = hanging.map((time, i) => time - (hanging[i - 1] ?? 0));
[30, 60, 120, 300, 600, 1800].forEach((delay, i) => {
    assert.ok(gaps[i] >= 45 + delay * 0.85 && gaps[i] <= 76 + delay * 1.15,
        `retry ${i + 1} after ${gaps[i]} s, expected about ${delay} s of backoff (${hanging.length} reloads in 2 hours)`);
});

// The server answers a retry after 40 s and the page needs 20 s more. The
// sweep must not reload it again while that load is still making progress.
const slow = await watch(2, 180, async (age, commit) => {
    if (age === 40) await commit();
    if (age === 60) await chrome.webNavigation.onCompleted.fire({ tabId: 2, frameId: 0, url: 'https://hang.example/' });
});
assert.equal(slow.length, 1, `a slow retry was reloaded ${slow.length} times`);

// The user reloads by hand while a retry is pending, and that load hangs too.
// The retry then replaces it. Its request is still unanswered at the next sweep,
// so only its own failure may schedule the following retry (the third: 120 s).
const url = 'https://hang.example/';
tabs.set(3, { id: 3, url, status: 'loading' });
Object.assign(local, {
    tab_3: { isActive: true, isPaused: false, interval: 86400, jitterMode: 'off', recoverMode: 'on' },
    tab_3_recovery: { count: 2, nextAt: now + 51_000 }
});
await chrome.alarms.create(recoverAlarmName(3), { delayInMinutes: 51 / 60 });
await chrome.webNavigation.onCommitted.fire({ tabId: 3, frameId: 0, url });
now += 51_000;
await fire(3, true);
now += 4_000;
await checkStuckLoads();
assert.equal(alarms.has(recoverAlarmName(3)), false, 'the replaced load is not a failure of the retry');
now += 35_000;
await chrome.webNavigation.onErrorOccurred.fire({ tabId: 3, frameId: 0, url, error: 'net::ERR_CONNECTION_RESET' });
const delay = (alarms.get(recoverAlarmName(3)).scheduledTime - now) / 1000;
assert.ok(delay >= 102 && delay <= 138, `the next retry waits ${delay} s after the failure`);

console.log('PASS hanging pages back off, slow ones are left to finish');
process.exit(0);
