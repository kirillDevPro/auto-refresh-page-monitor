/** Interleave real controls and navigation events with alarm and recovery work. */
import assert from 'node:assert/strict';
import { local, tabs, alarms, reloads, fire } from './fixtures/worker.mjs';
import { tabAlarmName, recoverAlarmName } from '../background/constants.js';
import { initializeStateManagement } from '../background/state.js';
import { initializeAlarmHandler, checkAndRearmOrphanedAlarms, forceCheckAlarmForTab } from '../background/alarmHandler.js';
import { initializeNavigationRecovery, handleRecoveryAlarm, checkStuckLoads } from '../background/navigationRecovery.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import { loadGlobalSettings, updateGlobalAppSettings } from '../background/settings.js';
import { applyScheduledRefreshIfNeeded, deactivateScheduledTab, urlMatchesAnyEnabledSchedule } from '../background/scheduler.js';
import { pauseRefreshForTab, resumeRefreshForTab, startRefreshForTab, stopRefreshForTab, setupMessageHandler } from '../background/messageHandler.js';
import { clearBadgeTimer } from '../background/iconController.js';
import { BULK_ACTIONS, handleBulkMessage } from '../background/bulkActions.js';

globalThis.self = { addEventListener() {} };
initializeStateManagement({ updateIconBadge: async () => {} });
initializeNavigationRecovery({});
initializeAlarmHandler({ deactivateScheduledTab, urlMatchesAnyEnabledSchedule, handleRecoveryAlarm });
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
setupMessageHandler({ bulkActions: { actions: BULK_ACTIONS, handle: handleBulkMessage } });
await loadGlobalSettings();
const url = 'https://app.example/public';
const protectedUrl = 'https://app.example/private';
const getAlarm = chrome.alarms.get;
const getTab = chrome.tabs.get;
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
        chrome.tabs.get = getTab;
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
    await check(recovery ? 208 : 209, kind + ' yields to navigation before the reload request', async id => {
        await interleave(id, () => fire(id, recovery),
            () => chrome.tabs.onUpdated.fire(id, { status: 'loading' }, tabs.get(id)));
        assert.equal(reloads.some(r => r.id === id), false);
        assert.ok(!local['tab_' + id].isAutoRefresh);
        assert.ok(alarms.has(tabAlarmName(id)));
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

for (const recovery of [true, false]) {
    await check(recovery ? 18 : 19, 'stop during the final URL check, recovery=' + recovery, async id => {
        let stop;
        chrome.tabs.get = async tabId => {
            if (local['tab_' + tabId]?.isAutoRefresh) {
                stop = stopRefreshForTab(tabId);
                await new Promise(resolve => setImmediate(resolve));
            }
            return getTab(tabId);
        };
        await fire(id, recovery);
        assert.ok(stop);
        await stop;
        stopped(id);
        assert.equal(reloads.some(r => r.id === id), false);
    });
}

await check(20, 'a successful completion during the final URL check cancels recovery', async id => {
    chrome.tabs.get = async tabId => {
        if (local.tab_20.isAutoRefresh) await chrome.webNavigation.onCompleted.fire({ tabId, frameId: 0, url });
        return getTab(tabId);
    };
    await fire(id, true);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.equal(local.tab_20.isAutoRefresh, false);
});

await check(21, 'an earlier one-shot cannot preempt a replacement deadline', async id => {
    const old = alarms.get(tabAlarmName(id));
    alarms.delete(old.name);
    await pauseRefreshForTab(id);
    await resumeRefreshForTab(id);
    const replacement = alarms.get(old.name);
    await chrome.alarms.onAlarm.fire(old);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.equal(alarms.get(old.name), replacement);
});

await check(22, 'a cancelled recovery still restores a consumed one-shot', async (id, key) => {
    delete local[key];
    await Promise.all([fire(id, true), fire(id)]);
    assert.ok(alarms.has(tabAlarmName(id)));
    assert.equal(reloads.some(r => r.id === id), false);
});

await check(23, 'completion invalidates an error event waiting for the tab queue', async (id, key) => {
    const navigation = { tabId: id, frameId: 0, url };
    await chrome.webNavigation.onCompleted.fire(navigation);
    await Promise.all([
        chrome.webNavigation.onErrorOccurred.fire({ ...navigation, error: 'net::ERR_TIMED_OUT' }),
        chrome.webNavigation.onCompleted.fire(navigation)
    ]);
    assert.equal(local[key], undefined);
    assert.equal(alarms.has(recoverAlarmName(id)), false);
});

await check(24, 'a completion while arming a retry does not block the next error', async (id, key) => {
    const navigation = { tabId: id, frameId: 0, url };
    const report = () => chrome.webNavigation.onErrorOccurred.fire({ ...navigation, error: 'net::ERR_TIMED_OUT' });
    await chrome.webNavigation.onCompleted.fire(navigation);
    const create = chrome.alarms.create;
    chrome.alarms.create = async (name, info) => {
        await chrome.webNavigation.onCompleted.fire(navigation);
        await create(name, info);
    };
    try {
        await report();
        assert.equal(alarms.has(recoverAlarmName(id)), false);
    } finally {
        chrome.alarms.create = create;
    }
    await report();
    assert.equal(local[key].count, 1);
    assert.ok(alarms.has(recoverAlarmName(id)));
});

await check(25, 'a later failure survives cleanup of an earlier successful navigation', async (id, key) => {
    const navigation = { tabId: id, frameId: 0, url };
    await Promise.all([
        chrome.webNavigation.onCompleted.fire(navigation),
        chrome.webNavigation.onErrorOccurred.fire({ ...navigation, error: 'net::ERR_TIMED_OUT' })
    ]);
    assert.equal(local[key]?.count, 1);
    assert.ok(alarms.has(recoverAlarmName(id)));
});

await check(26, 'an earlier periodic fire cannot preempt a replacement one-shot', async id => {
    await startRefreshForTab(id, { interval: 120, jitterMode: 'off' });
    const old = { ...alarms.get(tabAlarmName(id)), scheduledTime: Date.now() - 1 };
    await startRefreshForTab(id, { interval: 45, jitterMode: 'off' });
    await chrome.alarms.onAlarm.fire(old);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.equal(local.tab_26.refreshCount, 0);
});

for (const recovery of [true, false]) {
    await check(recovery ? 27 : 28, 'replacement during the URL check, recovery=' + recovery, async id => {
        let restart;
        chrome.tabs.get = async tabId => {
            if (local['tab_' + tabId]?.isAutoRefresh) {
                restart = startRefreshForTab(tabId, { interval: 600, recoverMode: 'off' });
                await new Promise(resolve => setImmediate(resolve));
            }
            return getTab(tabId);
        };
        await fire(id, recovery);
        assert.ok((await restart).ok);
        assert.equal(reloads.some(r => r.id === id), false);
        assert.equal(local['tab_' + id].interval, 600);
    });

    await check(recovery ? 29 : 30, 'stop interrupts despite a pending batch, recovery=' + recovery, async id => {
        const query = chrome.tabs.query;
        const release = Promise.withResolvers();
        const send = payload => new Promise(resolve => chrome.runtime.onMessage.fire(payload, {}, resolve));
        chrome.tabs.query = async () => { await release.promise; return []; };
        let stop;
        try {
            const batch = send({ action: 'bulkStopWindow', windowId: 2 });
            chrome.tabs.get = async tabId => {
                if (local['tab_' + tabId]?.isAutoRefresh) {
                    stop = send({ action: 'stop', tabId });
                    await new Promise(resolve => setImmediate(resolve));
                }
                return getTab(tabId);
            };
            await fire(id, recovery);
            release.resolve();
            await batch;
            assert.equal((await stop).status, 'stopped');
            stopped(id);
            assert.equal(reloads.some(r => r.id === id), false);
        } finally {
            release.resolve();
            chrome.tabs.query = query;
        }
    });
}

await check(31, 'two completion cleanups cannot erase the next failure', async (id, key) => {
    const navigation = { tabId: id, frameId: 0, url };
    const clear = chrome.alarms.clear;
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    chrome.alarms.clear = async name => {
        chrome.alarms.clear = clear;
        const result = await clear(name);
        entered.resolve();
        await release.promise;
        return result;
    };
    const first = chrome.webNavigation.onCompleted.fire(navigation);
    await entered.promise;
    const second = chrome.webNavigation.onCompleted.fire(navigation);
    const failedLoad = chrome.webNavigation.onErrorOccurred.fire({ ...navigation, error: 'net::ERR_TIMED_OUT' });
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    await Promise.all([first, second, failedLoad]);
    assert.ok(alarms.has(recoverAlarmName(id)));
    assert.equal(local[key]?.count, 1);
});

await check(32, 'completion invalidates an old stuck-load read', async (id, key) => {
    const navigation = { tabId: id, frameId: 0, url };
    await chrome.webNavigation.onCompleted.fire(navigation);
    local.tab_32_loadStartedAt = Date.now() - 600000;
    const get = chrome.storage.local.get;
    chrome.storage.local.get = async name => {
        const snapshot = await get(name);
        if (name === 'tab_32_loadStartedAt') await chrome.webNavigation.onCompleted.fire(navigation);
        return snapshot;
    };
    try {
        await checkStuckLoads();
        assert.equal(local[key], undefined);
        assert.equal(alarms.has(recoverAlarmName(id)), false);
    } finally {
        chrome.storage.local.get = get;
    }
});

await check(33, 'a successful page cannot retain a late committed-load marker', async id => {
    const navigation = { tabId: id, frameId: 0, url };
    chrome.storage.local.set = async data => {
        if (data.tab_33_loadStartedAt) await chrome.webNavigation.onCompleted.fire(navigation);
        await set(data);
    };
    await chrome.webNavigation.onCommitted.fire(navigation);
    assert.equal(local.tab_33_loadStartedAt, undefined);
});

for (const [testId, mode] of [[34, 'revoke'], [35, 'off'], [37, 'default']]) {
    const revoke = mode === 'revoke';
    await check(testId, 'disable recovery during URL check via ' + mode, async (id, key) => {
        const navigation = chrome.webNavigation;
        let change;
        chrome.tabs.get = async tabId => {
            if (local['tab_' + tabId]?.isAutoRefresh) {
                if (revoke) {
                    delete chrome.webNavigation;
                    await chrome.permissions.onRemoved.fire({ permissions: ['webNavigation'] });
                } else {
                    change = new Promise(resolve => chrome.runtime.onMessage.fire(
                        { tabId, action: 'updateRecoverMode', recoverMode: mode }, {}, resolve));
                }
            }
            return getTab(tabId);
        };
        try {
            await fire(id, true);
            await change;
            assert.equal(reloads.some(r => r.id === id), false);
            assert.equal(local[key], undefined);
            assert.ok(!local['tab_' + id].isAutoRefresh);
            assert.ok(alarms.has(tabAlarmName(id)));
        } finally {
            chrome.webNavigation = navigation;
            if (revoke) await chrome.permissions.onAdded.fire({ permissions: ['webNavigation'] });
        }
    });
}

await check(36, 'an earlier periodic fire cannot preempt a restart with the same period', async id => {
    await startRefreshForTab(id, { interval: 120, jitterMode: 'off' });
    const old = { ...alarms.get(tabAlarmName(id)), scheduledTime: Date.now() - 5000 };
    await stopRefreshForTab(id);
    await startRefreshForTab(id, { interval: 120, jitterMode: 'off' });
    await chrome.alarms.onAlarm.fire(old);
    assert.equal(reloads.some(r => r.id === id), false);
    await fire(id);
    assert.equal(reloads.filter(r => r.id === id).length, 1, 'real periodic delivery still runs');
});

await check(38, 'a newer navigation supersedes a stale stuck-load snapshot', async (id, key) => {
    const navigation = { tabId: id, frameId: 0, url };
    await chrome.webNavigation.onCompleted.fire(navigation);
    const old = Date.now() - 600000;
    local.tab_38_loadStartedAt = old;
    const get = chrome.storage.local.get;
    chrome.storage.local.get = async name => {
        const snapshot = await get(name);
        if (name === 'tab_38_loadStartedAt') {
            chrome.storage.local.get = get;
            await chrome.webNavigation.onCommitted.fire(navigation);
        }
        return snapshot;
    };
    try {
        await checkStuckLoads();
        assert.equal(local[key], undefined);
        assert.ok(local.tab_38_loadStartedAt > old);
    } finally {
        chrome.storage.local.get = get;
    }
});

await check(39, 'a rounded resume deadline still supersedes an old periodic delivery', async id => {
    await startRefreshForTab(id, { interval: 120, jitterMode: 'off' });
    const name = tabAlarmName(id);
    const old = { ...alarms.get(name), scheduledTime: Date.now() - 5600 };
    alarms.set(name, { ...old, scheduledTime: old.scheduledTime + 120000 });
    await pauseRefreshForTab(id);
    await resumeRefreshForTab(id);
    await chrome.alarms.onAlarm.fire(old);
    assert.equal(reloads.some(r => r.id === id), false);
    assert.ok(alarms.has(name));
});

await check(41, 'a stale badge read cannot preempt a restart with a stale arming stamp', async id => {
    await startRefreshForTab(id, { interval: 120, jitterMode: 'off' });
    const name = tabAlarmName(id);
    alarms.get(name).scheduledTime = Date.now() - 1500;
    local['tab_' + id + '_lastArmed'] = Date.now() - 121500;
    chrome.alarms.get = async key => {
        const old = await getAlarm(key);
        chrome.alarms.get = getAlarm;
        alarms.set(name, { ...old, scheduledTime: Date.now() + 120000 });
        return old;
    };
    await forceCheckAlarmForTab(id);
    assert.equal(reloads.filter(event => event.id === id).length, 0);
});

await check(40, 'a transient tab lookup failure preserves the next one-shot', async id => {
    chrome.tabs.get = async () => { throw new Error('Temporary tab lookup failure'); };
    await fire(id);
    assert.equal(reloads.filter(event => event.id === id).length, 0);
    assert.ok(alarms.get(tabAlarmName(id))?.scheduledTime > Date.now());
    chrome.tabs.get = getTab;
    await fire(id);
    assert.equal(reloads.filter(event => event.id === id).length, 1);
});

for (const seconds of [45, 120]) {
    await check(seconds + 50, 'Chrome delivers during a badge rescue, interval=' + seconds, async id => {
        await startRefreshForTab(id, { interval: seconds, jitterMode: 'off' });
        const name = tabAlarmName(id);
        const due = { ...alarms.get(name), scheduledTime: Date.now() - 1150 };
        local['tab_' + id + '_lastArmed'] = due.scheduledTime - seconds * 1000;
        alarms.set(name, due);
        let reads = 0;
        chrome.alarms.get = async key => {
            if (key === name && ++reads === 2) {
                if (due.periodInMinutes) alarms.set(key, { ...due, scheduledTime: due.scheduledTime + seconds * 1000 });
                else alarms.delete(key);
                await chrome.alarms.onAlarm.fire(due);
            }
            return getAlarm(key);
        };
        await forceCheckAlarmForTab(id);
        assert.equal(reloads.filter(event => event.id === id).length, 1);
        assert.ok(alarms.get(name)?.scheduledTime > Date.now());
    });
}

console.log(`Reload races: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
