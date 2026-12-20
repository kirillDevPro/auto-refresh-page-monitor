/** Deterministic races between Chrome alarm IO, rule edits, controls and startup. */
import assert from 'node:assert/strict';
import { local, tabs, alarms } from './fixtures/worker.mjs';
import { tabAlarmName } from '../background/constants.js';
import { clearBadgeTimer } from '../background/iconController.js';
import { loadGlobalSettings, updateGlobalAppSettings } from '../background/settings.js';
import { getTabState, updateTabStorageAndState, initializeStateManagement } from '../background/state.js';
import { applyScheduledRefreshIfNeeded, reapplyTimersOnStartup } from '../background/scheduler.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import {
    setupMessageHandler, pauseRefreshForTab, resumeRefreshForTab, startRefreshForTab, stopRefreshForTab
} from '../background/messageHandler.js';

const rule = { url: 'sched.example/app*', enabled: true, interval: 180, jitterMode: 'off' };
const url = 'https://sched.example/app/home';
local.globalLists.scheduledRefreshes = [rule];
initializeStateManagement({ updateIconBadge: async () => {} });
setupMessageHandler({});
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
await loadGlobalSettings();
let passed = 0;
let failed = 0;

/** Delay just the first read, preserving the snapshot obtained before the wait. */
function blockNextRead(api, name) {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = api.get;
    api.get = async key => {
        if (key !== name) return original(key);
        api.get = original;
        const snapshot = await original(key);
        entered.resolve();
        await release.promise;
        return snapshot;
    };
    return { entered: entered.promise, release: release.resolve };
}

/** Deliver a second operation while the first one awaits a Chrome API. */
async function interleave(id, first, second) {
    const block = blockNextRead(chrome.alarms, tabAlarmName(id));
    const original = first();
    await block.entered;
    const concurrent = second();
    await new Promise(resolve => setImmediate(resolve));
    block.release();
    return Promise.all([original, concurrent]);
}

/** Use distinct tab IDs so each scenario starts without any cached state. */
async function check(id, label, run) {
    const alarm = tabAlarmName(id);
    tabs.set(id, { id, url });
    updateGlobalAppSettings({ scheduledRefreshes: [rule] });
    try {
        await run(id, alarm);
        assert.deepEqual(await getTabState(id), JSON.parse(JSON.stringify(local['tab_' + id] || {})));
        console.log('PASS', label);
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    } finally {
        clearBadgeTimer(id);
        tabs.delete(id);
    }
}

await check(1, 'rule reconciliation during resume preserves the new alarm and its stamp', async (id, alarm) => {
    await applyScheduledRefreshIfNeeded(id, url);
    await pauseRefreshForTab(id);
    const [resume] = await interleave(id,
        () => resumeRefreshForTab(id), () => applyScheduledRefreshIfNeeded(id, url));
    assert.ok(resume.ok);
    assert.ok(alarms.has(alarm));
    assert.ok(local.tab_1_lastArmed);
    assert.equal(local.tab_1.isPaused, false);
});

await check(2, 'pause during an interval edit wins over a stale alarm read', async (id, alarm) => {
    await applyScheduledRefreshIfNeeded(id, url);
    updateGlobalAppSettings({ scheduledRefreshes: [{ ...rule, interval: 90 }] });
    const [, pause] = await interleave(id,
        () => applyScheduledRefreshIfNeeded(id, url), () => pauseRefreshForTab(id));
    assert.ok(pause.ok);
    assert.equal(local.tab_2.isPaused, true);
    assert.equal(local.tab_2.interval, 90);
    assert.equal(alarms.has(alarm), false);
});

await check(3, 'stop during manual timer restoration cannot resurrect the timer', async (id, alarm) => {
    await startRefreshForTab(id, { interval: 120 });
    await interleave(id, () => reapplyTimersOnStartup(), () => stopRefreshForTab(id));
    assert.equal(local.tab_3.isActive, false);
    assert.equal(alarms.has(alarm), false);
    assert.equal(local.tab_3_remainingTime, 0);
});

await check(4, 'simultaneous popup mode changes merge with each other', async id => {
    await startRefreshForTab(id, { interval: 120 });
    const send = request => new Promise(resolve => chrome.runtime.onMessage.fire({ ...request, tabId: id }, {}, resolve));
    await interleave(id,
        () => send({ action: 'updateJitterMode', jitterMode: 'on' }),
        () => send({ action: 'updateSoundSetting', soundEnabled: true }));
    assert.equal(local.tab_4.jitterMode, 'on');
    assert.equal(local.tab_4.soundEnabled, true);
});

await check(5, 'a late cold read cannot replace a newer tab state', async id => {
    local.tab_5 = { isActive: true, interval: 60 };
    const block = blockNextRead(chrome.storage.local, 'tab_5');
    const old = getTabState(id);
    await block.entered;
    await updateTabStorageAndState(id, { isActive: false, interval: null });
    block.release();
    assert.equal((await old).isActive, false);
});

await check(6, 'unrelated tabs progress independently and rejected controls release the queue', async id => {
    tabs.set(7, { id: 7, url });
    const block = blockNextRead(chrome.alarms, tabAlarmName(id));
    const pending = startRefreshForTab(id, { interval: 120 });
    await block.entered;
    assert.ok((await startRefreshForTab(7, { interval: 90 })).ok);
    assert.equal(local.tab_7.interval, 90);
    tabs.delete(7);
    block.release();
    await pending;
    const create = chrome.alarms.create;
    chrome.alarms.create = async () => { throw new Error('test alarm failure'); };
    try {
        await assert.rejects(startRefreshForTab(id, { interval: 180 }), /test alarm failure/);
    } finally {
        chrome.alarms.create = create;
    }
    await stopRefreshForTab(id);
    assert.equal(local.tab_6.isActive, false);
});

await check(10, 'a tab gone before identity lookup never receives a timer', async (id, alarm) => {
    tabs.delete(id);
    assert.equal((await startRefreshForTab(id, { interval: 60 })).ok, false);
    assert.equal(alarms.has(alarm), false);
    assert.equal(local.tab_10, undefined);
});

await check(8, 'state and actual jittered countdown arrive in a single storage change', async id => {
    const set = chrome.storage.local.set;
    const writes = [];
    chrome.storage.local.set = data => {
        if ('tab_8' in data || 'tab_8_remainingTime' in data) writes.push(data);
        return set(data);
    };
    const random = Math.random;
    Math.random = () => 0;
    try {
        const result = await startRefreshForTab(id, { interval: 120, jitterMode: 'on', jitterPercent: 25 });
        assert.equal(result.remainingTimeForPopup, 90);
        assert.equal(writes.length, 1);
        assert.equal(writes[0].tab_8_remainingTime, 90);
        assert.equal(writes[0].tab_8.interval, 120);
    } finally {
        chrome.storage.local.set = set;
        Math.random = random;
    }
});

await check(9, 'closing a tab during start removes both the alarm and stored state', async (id, alarm) => {
    const block = blockNextRead(chrome.alarms, alarm);
    const start = startRefreshForTab(id, { interval: 120 });
    await block.entered;
    tabs.delete(id);
    const removed = chrome.tabs.onRemoved.fire(id);
    await new Promise(resolve => setImmediate(resolve));
    block.release();
    await Promise.all([start, removed]);
    assert.equal(alarms.has(alarm), false);
    assert.equal(local.tab_9, undefined);
    assert.equal(local.tab_9_lastArmed, undefined);
    assert.equal(local.tab_9_remainingTime, undefined);
    assert.equal((await startRefreshForTab(id, { interval: 120 })).ok, false);
    await stopRefreshForTab(id);
    assert.equal(local.tab_9, undefined);
});

console.log(`Tab updates: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
