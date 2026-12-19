/** The recovery paths and ordinary alarms must honor the same URL exclusions. */
import assert from 'node:assert/strict';
import { local, tabs, alarms, reloads, fire } from './fixtures/worker.mjs';
import { tabAlarmName, recoverAlarmName } from '../background/constants.js';
import { initializeAlarmHandler } from '../background/alarmHandler.js';
import { initializeStateManagement } from '../background/state.js';
import { loadGlobalSettings, updateGlobalAppSettings } from '../background/settings.js';
import { deactivateScheduledTab, urlMatchesAnyEnabledSchedule } from '../background/scheduler.js';
import {
    initializeNavigationRecovery, handleRecoveryAlarm, accelerateRecoveriesOnReconnect, checkStuckLoads
} from '../background/navigationRecovery.js';

globalThis.self = { addEventListener() {} };
initializeStateManagement({ updateIconBadge: async () => {} });
initializeNavigationRecovery({});
initializeAlarmHandler({ deactivateScheduledTab, urlMatchesAnyEnabledSchedule, handleRecoveryAlarm });
await loadGlobalSettings();

const url = 'https://app.example/private';
const blocked = { whitelist: ['app[.]example'], blacklist: ['/private'] };
let passed = 0;
let failed = 0;

/** Give each case one pending retry and an independently armed ordinary timer. */
async function check(id, label, prefs, run) {
    updateGlobalAppSettings({ whitelist: [], blacklist: [], scheduledRefreshes: [], ...prefs });
    tabs.set(id, { id, url });
    const stateKey = 'tab_' + id;
    const retryKey = stateKey + '_recovery';
    local[stateKey] = {
        isActive: true, isPaused: false, interval: 60, isScheduled: !!prefs.scheduledRefreshes,
        jitterMode: 'off', recoverMode: 'on', alarmName: tabAlarmName(id)
    };
    local[retryKey] = { count: 1, nextAt: Date.now() - 100 };
    await chrome.alarms.create(tabAlarmName(id), { delayInMinutes: 1, periodInMinutes: 1 });
    await chrome.alarms.create(recoverAlarmName(id), { delayInMinutes: 0.5 });
    try {
        await run(id);
        assert.equal(reloads.filter(entry => entry.id === id).length, 0, 'unexpected page reload');
        assert.equal(local[retryKey], undefined, 'stale retry record');
        assert.equal(alarms.has(recoverAlarmName(id)), false);
        assert.equal(alarms.has(tabAlarmName(id)), !prefs.scheduledRefreshes);
        console.log('PASS', label);
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    } finally {
        tabs.delete(id);
    }
}

await check(1, 'blacklist wins over whitelist for both types of alarm', blocked, async id => {
    await fire(id);
    await fire(id, true);
});
await check(2, 'missing whitelist match blocks recovery', { whitelist: ['allowed'] }, id => fire(id, true));
await check(3, 'a scheduled tab drifting out of scope is deactivated', {
    scheduledRefreshes: [{ enabled: true, url: 'app.example/public*' }]
}, id => fire(id, true));
await check(4, 'reconnect never bypasses exclusions', blocked, () => accelerateRecoveriesOnReconnect());
await check(5, 'orphaned retry never bypasses exclusions', blocked, async id => {
    alarms.delete(recoverAlarmName(id));
    await checkStuckLoads();
});
await check(6, 'a queued retry after successful completion cannot reload the page', {}, async id => {
    const stale = alarms.get(recoverAlarmName(id));
    await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
    await handleRecoveryAlarm(stale);
});
await check(7, 'a blocked failure creates no retry alarm', blocked, async id => {
    await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
    await chrome.webNavigation.onErrorOccurred.fire({ tabId: id, frameId: 0, url, error: 'net::ERR_TIMED_OUT' });
});

// A manual timer is tab-bound. A matching whitelist still permits recovery.
tabs.set(8, { id: 8, url });
local.tab_8 = { isActive: true, isPaused: false, recoverMode: 'on', interval: 90 };
local.tab_8_recovery = { count: 1, nextAt: Date.now() };
updateGlobalAppSettings({ whitelist: ['app[.]example'], blacklist: ['not-this-path'] });
await handleRecoveryAlarm({ name: recoverAlarmName(8) });
assert.deepEqual(reloads.filter(entry => entry.id === 8), [{ id: 8, options: { bypassCache: true } }]);
passed++;
tabs.delete(8);

// An error reading one marker in the confirmation step must not skip the
// remaining tabs in the sweep.
for (const id of [9, 10]) {
    tabs.set(id, { id, url });
    local['tab_' + id] = { isActive: true, isPaused: false, recoverMode: 'on', interval: 90 };
    local['tab_' + id + '_loadStartedAt'] = Date.now() - 600000;
}
const get = chrome.storage.local.get;
let markerReads = 0;
chrome.storage.local.get = async name => {
    if (name === 'tab_9_loadStartedAt' && ++markerReads === 2) throw new Error('one marker failed');
    return get(name);
};
await checkStuckLoads();
chrome.storage.local.get = get;
assert.equal(markerReads, 2);
assert.equal(local.tab_9_recovery, undefined);
assert.equal(local.tab_10_recovery?.count, 1);
assert.ok(alarms.has(recoverAlarmName(10)));
passed++;
console.log(`Recovery URL checks: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
