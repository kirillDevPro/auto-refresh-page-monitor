/** Interleave real controls and navigation events with alarm and recovery work. */
import assert from 'node:assert/strict';
import { local, tabs, alarms, reloads, fire } from './fixtures/worker.mjs';
import { tabAlarmName, recoverAlarmName } from '../background/constants.js';
import { initializeStateManagement } from '../background/state.js';
import { initializeAlarmHandler, checkAndRearmOrphanedAlarms } from '../background/alarmHandler.js';
import { initializeNavigationRecovery, handleRecoveryAlarm } from '../background/navigationRecovery.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import { loadGlobalSettings, updateGlobalAppSettings } from '../background/settings.js';
import { applyScheduledRefreshIfNeeded, deactivateScheduledTab, urlMatchesAnyEnabledSchedule } from '../background/scheduler.js';
import { pauseRefreshForTab, resumeRefreshForTab, startRefreshForTab, stopRefreshForTab, setupMessageHandler } from '../background/messageHandler.js';
import { clearBadgeTimer } from '../background/iconController.js';

globalThis.self = { addEventListener() {} };
initializeStateManagement({ updateIconBadge: async () => {} });
initializeNavigationRecovery({});
initializeAlarmHandler({ deactivateScheduledTab, urlMatchesAnyEnabledSchedule, handleRecoveryAlarm });
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
setupMessageHandler({});
await loadGlobalSettings();
const url = 'https://app.example/public';
const protectedUrl = 'https://app.example/private';
const getAlarm = chrome.alarms.get;
const set = chrome.storage.local.set;
const reload = chrome.tabs.reload;
const idle = chrome.idle.queryState;
let passed = 0;
let failed = 0;

/** Give each case a live manual timer with both reload mechanisms enabled. */
async function check(id, label, run) {
    tabs.set(id, { id, url, active: true, windowId: 1 });
    updateGlobalAppSettings({ blacklist: ['/private'], pauseWhileActiveEnabled: true });
    await startRefreshForTab(id, { interval: 45, recoverMode: 'on', jitterMode: 'off' });
    const retryKey = 'tab_' + id + '_recovery';
    local[retryKey] = { count: 1, nextAt: Date.now() };
    await chrome.alarms.create(recoverAlarmName(id), { delayInMinutes: 0.5 });
    try {
        await run(id, retryKey);
        console.log('PASS', label);
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    } finally {
        chrome.alarms.get = getAlarm;
        chrome.storage.local.set = set;
        chrome.tabs.reload = reload;
        chrome.idle.queryState = idle;
        clearBadgeTimer(id);
        tabs.delete(id);
    }
}

/** Hold an alarm read, let a control arrive and then release both operations. */
async function interleave(id, first, second) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    chrome.alarms.get = async name => {
        const snapshot = await getAlarm(name);
        if (name === tabAlarmName(id)) {
            chrome.alarms.get = getAlarm;
            entered.resolve();
            await release.promise;
        }
        return snapshot;
    };
    const a = first();
    await entered.promise;
    const b = second();
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    return Promise.all([a, b]);
}

/** Assert both the durable state and the actual armed alarms. */
function stopped(id) {
    assert.equal(local['tab_' + id].isActive, false);
    assert.equal(alarms.has(tabAlarmName(id)), false);
    assert.equal(alarms.has(recoverAlarmName(id)), false);
    assert.equal(local['tab_' + id + '_lastArmed'], undefined);
}

await check(1, 'stop while checking activity wins', async id => {
    chrome.idle.queryState = async () => { await stopRefreshForTab(id); return 'idle'; };
    await fire(id);
    stopped(id);
    assert.equal(reloads.some(r => r.id === id), false);
});

for (const recovery of [false, true]) {
    const kind = recovery ? 'recovery' : 'regular';
    await check(recovery ? 2 : 3, kind + ' failure cannot undo stop', async id => {
        chrome.tabs.reload = async () => {
            await stopRefreshForTab(id);
            throw new Error('test reload rejected');
        };
        await fire(id, recovery);
        stopped(id);
    });
    await check(recovery ? 4 : 5, kind + ' failure cannot undo pause', async id => {
        chrome.tabs.reload = async () => {
            await pauseRefreshForTab(id);
            throw new Error('test reload rejected');
        };
        await fire(id, recovery);
        assert.ok(local['tab_' + id].isPaused);
        assert.ok(!alarms.has(tabAlarmName(id)));
    });
    await check(recovery ? 6 : 7, kind + ' stop during the marker write cancels reload', async id => {
        await interleave(id, () => fire(id, recovery), () => stopRefreshForTab(id));
        stopped(id);
        assert.equal(reloads.some(r => r.id === id), false);
    });
    await check(recovery ? 8 : 9, kind + ' checks the live URL after asynchronous work', async id => {
        chrome.storage.local.set = async data => {
            await set(data);
            if (data['tab_' + id]?.isAutoRefresh) tabs.get(id).url = protectedUrl;
        };
        await fire(id, recovery);
        assert.equal(reloads.some(r => r.id === id), false);
        assert.ok(!local['tab_' + id].isAutoRefresh);
        assert.ok(alarms.has(tabAlarmName(id)));
    });
}

await check(10, 'a stale delivery during resume leaves its new alarm in place', async id => {
    const stale = alarms.get(tabAlarmName(id));
    await pauseRefreshForTab(id);
    const [result] = await interleave(id,
        () => resumeRefreshForTab(id), () => chrome.alarms.onAlarm.fire(stale));
    assert.ok(result.ok && alarms.has(tabAlarmName(id)));
    assert.equal(reloads.some(r => r.id === id), false);
});

await check(11, 'successful load while saving the retry deadline cancels recovery', async (id, key) => {
    chrome.storage.local.set = async data => {
        await set(data);
        if (data[key]) await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
    };
    await fire(id, true);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.equal(local[key], undefined);
});

await check(12, 'an old delivery cannot consume a new backoff', async (id, key) => {
    const stale = alarms.get(recoverAlarmName(id));
    await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
    await chrome.webNavigation.onErrorOccurred.fire({ tabId: id, frameId: 0, url, error: 'net::ERR_TIMED_OUT' });
    const record = structuredClone(local[key]);
    await handleRecoveryAlarm(stale);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.deepEqual(local[key], record);
    assert.ok(alarms.has(recoverAlarmName(id)));
});

await check(13, 'a completion and a mode edit during reload survive finalization', async id => {
    chrome.tabs.reload = async () => {
        await chrome.tabs.onUpdated.fire(id, { status: 'complete' }, tabs.get(id));
        await chrome.runtime.onMessage.fire({ action: 'updateRefreshMode', tabId: id, refreshMode: 'hard' }, {}, () => {});
    };
    await fire(id);
    assert.equal(local.tab_13.refreshMode, 'hard');
    assert.equal(local.tab_13.refreshCount, 1);
    assert.equal(local.tab_13.isAutoRefresh, false);
    assert.ok(alarms.has(tabAlarmName(id)));
});

await check(14, 'one failed retry record write does not lose recovery', async (id, key) => {
    await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
    let failedOnce = false;
    chrome.storage.local.set = async data => {
        if (data[key] && !failedOnce) {
            failedOnce = true;
            throw new Error('one failed retry write');
        }
        await set(data);
    };
    await chrome.webNavigation.onErrorOccurred.fire({ tabId: id, frameId: 0, url, error: 'net::ERR_TIMED_OUT' });
    assert.ok(failedOnce);
    await fire(id, true);
    assert.equal(reloads.filter(entry => entry.id === id).length, 1);
});

await check(15, 'a stop during an orphan sweep cannot be overwritten by its stale snapshot', async id => {
    alarms.delete(tabAlarmName(id));
    local.tab_15_lastArmed = Date.now() - 150000;
    const get = chrome.storage.local.get;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    chrome.storage.local.get = async key => {
        const snapshot = await get(key);
        if (key === 'tab_15_lastArmed') {
            entered.resolve();
            await release.promise;
        }
        return snapshot;
    };
    try {
        const sweep = checkAndRearmOrphanedAlarms();
        await entered.promise;
        const stop = stopRefreshForTab(id);
        await new Promise(resolve => setImmediate(resolve));
        release.resolve();
        await Promise.all([sweep, stop]);
        stopped(id);
    } finally {
        chrome.storage.local.get = get;
    }
});

await check(16, 'a completion before the deadline write cannot be undone', async (id, key) => {
    chrome.storage.local.set = async data => {
        if (data[key]) await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
        await set(data);
    };
    await fire(id, true);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.equal(local[key], undefined);
});

await check(17, 'completion while reading a retry record cancels its stale snapshot', async (id, key) => {
    const get = chrome.storage.local.get;
    chrome.storage.local.get = async name => {
        const snapshot = await get(name);
        if (name === key) {
            chrome.storage.local.get = get;
            await chrome.webNavigation.onCompleted.fire({ tabId: id, frameId: 0, url });
        }
        return snapshot;
    };
    try {
        await fire(id, true);
        assert.equal(reloads.some(r => r.id === id), false);
        assert.equal(local[key], undefined);
    } finally {
        chrome.storage.local.get = get;
    }
});

console.log(`Reload races: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
