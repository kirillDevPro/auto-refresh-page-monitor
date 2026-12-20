/** Integration checks for matching, pausing and removing active schedules. */
import assert from 'node:assert/strict';
import { tabs, alarms, local, sync, badges, reloads, fire } from './fixtures/worker.mjs';
import { tabAlarmName, recoverAlarmName } from '../background/constants.js';
import { initializeAlarmHandler } from '../background/alarmHandler.js';
import { getTabState, initializeStateManagement, clearTabState } from '../background/state.js';
import { getGlobalAppSettings, loadGlobalSettings, updateGlobalAppSettings, setupGlobalSettingsListener } from '../background/settings.js';
import { applyScheduledRefreshIfNeeded, reapplyScheduledRefreshesToAllTabs, reapplyTimersOnStartup } from '../background/scheduler.js';
import { pauseRefreshForTab, resumeRefreshForTab, startRefreshForTab } from '../background/messageHandler.js';
import { clearBadgeTimer } from '../background/iconController.js';
import { tryAcquireTab, releaseTab } from '../background/inFlightTabs.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';

const rule = { url: 'sched.example/app*', enabled: true, interval: 180, jitterMode: 'off' };
const url = 'https://sched.example/app/home';
const alarm = tabAlarmName(1);
local.globalLists.scheduledRefreshes = [rule];
initializeStateManagement({ updateIconBadge: async () => {} });
initializeAlarmHandler({});
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
setupGlobalSettingsListener();
await loadGlobalSettings();
let failed = 0;
let passed = 0;

/** Report each independent scenario and clean up any real badge timers. */
async function check(label, run) {
    try {
        await run();
        console.log('PASS', label);
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    } finally {
        for (const id of tabs.keys()) clearBadgeTimer(id);
        tabs.clear();
    }
}

await check('pause survives settings saves, rule edits and cold startup', async () => {
    tabs.set(1, { id: 1, url });
    await applyScheduledRefreshIfNeeded(1, url);
    alarms.get(alarm).scheduledTime = Date.now() + 55000;
    const pause = await pauseRefreshForTab(1);
    assert.ok(pause.ok);
    await reapplyScheduledRefreshesToAllTabs();
    assert.equal(alarms.has(alarm), false, 'unrelated save must not re-arm');
    local.globalLists.scheduledRefreshes = [{ ...rule, interval: 90, refreshMode: 'hard' }];
    await loadGlobalSettings();
    await reapplyTimersOnStartup();
    const paused = await getTabState(1);
    assert.ok(paused.isPaused && paused.isActive && paused.isScheduled);
    assert.equal(paused.interval, 90);
    assert.equal(paused.refreshMode, 'hard');
    assert.equal(paused.remainingTimeOnPause, pause.remainingTimeForPopup);
    assert.equal(alarms.has(alarm), false);
    const resumed = await resumeRefreshForTab(1);
    assert.ok(resumed.ok);
    assert.equal(resumed.remainingTimeForPopup, pause.remainingTimeForPopup);
    assert.equal(alarms.get(alarm).periodInMinutes, 1.5);
});

await check('a late fire cannot turn a paused timer into an idle tab', async () => {
    tabs.set(2, { id: 2, url });
    await startRefreshForTab(2, { interval: 120 });
    const queued = alarms.get(tabAlarmName(2));
    const pause = await pauseRefreshForTab(2);
    await chrome.alarms.onAlarm.fire(queued);
    assert.deepEqual(await getTabState(2), pause.settings);
    assert.equal(reloads.length, 0);
    assert.ok((await resumeRefreshForTab(2)).ok);
});

await check('a changed rule invalidates the parsed match and caps a paused countdown', async () => {
    tabs.set(5, { id: 5, url });
    updateGlobalAppSettings({ scheduledRefreshes: [rule] });
    const snapshot = getGlobalAppSettings();
    assert.ok(Object.isFrozen(snapshot.scheduledRefreshes[0]));
    await applyScheduledRefreshIfNeeded(5, url);
    await pauseRefreshForTab(5);
    const changeRules = rules => chrome.storage.onChanged.fire({
        globalLists: { newValue: { scheduledRefreshes: rules } }
    }, 'local');
    await changeRules([{ ...rule, interval: 60 }]);
    await reapplyScheduledRefreshesToAllTabs();
    assert.equal((await getTabState(5)).remainingTimeOnPause, 60);
    assert.equal(alarms.has(tabAlarmName(5)), false);
    await changeRules([{ ...rule, url: 'sched.example/other*' }]);
    await reapplyScheduledRefreshesToAllTabs();
    assert.equal((await getTabState(5)).isActive, false);
    assert.equal(snapshot.scheduledRefreshes[0].url, rule.url);
    updateGlobalAppSettings({ scheduledRefreshes: [rule] });
});

await check('deleting the last rule clears scheduled alarms and leaves manual timers alone', async () => {
    tabs.set(3, { id: 3, url });
    tabs.set(4, { id: 4, url });
    await startRefreshForTab(4, { interval: 120 });
    await reapplyScheduledRefreshesToAllTabs();
    assert.ok((await getTabState(3)).isScheduled);
    alarms.set(recoverAlarmName(3), { name: recoverAlarmName(3) });
    local.tab_3_recovery = { count: 1, nextAt: Date.now() };
    updateGlobalAppSettings({ scheduledRefreshes: [] });
    await reapplyScheduledRefreshesToAllTabs();
    assert.equal((await getTabState(3)).isActive, false);
    assert.equal(alarms.has(tabAlarmName(3)), false);
    assert.equal(alarms.has(recoverAlarmName(3)), false);
    assert.equal(local.tab_3_recovery, undefined);
    assert.equal(local.tab_3_lastArmed, undefined);
    assert.ok((await getTabState(4)).isActive && alarms.has(tabAlarmName(4)));
});

for (const scheduled of [false, true]) {
    await check('startup cannot replace a delivered one-shot, scheduled=' + scheduled, async () => {
        const id = scheduled ? 12 : 11;
        const name = tabAlarmName(id);
        const key = 'tab_' + id;
        local.globalLists.scheduledRefreshes = [{ ...rule, interval: 45 }];
        tabs.set(id, { id, url });
        local[key] = {
            isActive: true, isScheduled: scheduled, isPaused: false, interval: 45,
            alarmName: name, jitterMode: 'off', jitterPercent: 0, refreshMode: 'default', recoverMode: 'default'
        };
        local[key + '_lastArmed'] = Date.now() - 45000;
        alarms.set(name, { name, scheduledTime: Date.now() });
        const entered = Promise.withResolvers();
        const resume = Promise.withResolvers();
        const read = chrome.storage.local.get;
        chrome.storage.local.get = async k => {
            if (k === key) { entered.resolve(); await resume.promise; }
            return read(k);
        };
        try {
            const restore = reapplyTimersOnStartup();
            await entered.promise;
            const delivery = fire(id);
            resume.resolve();
            await Promise.all([restore, delivery]);
            assert.equal(reloads.filter(event => event.id === id).length, 1);
            assert.equal((await getTabState(id)).refreshCount, 1);
            assert.ok(alarms.get(name).scheduledTime > Date.now());
        } finally {
            chrome.storage.local.get = read;
        }
    });
}

await check('a recovery lock does not suppress startup repair of a legacy timer', async () => {
    tabs.set(15, { id: 15, url });
    const name = tabAlarmName(15);
    local.tab_15 = { isActive: true, isScheduled: false, isAutoRefresh: true, interval: 45, alarmName: name };
    assert.ok(tryAcquireTab(15));
    try {
        await reapplyTimersOnStartup();
        assert.ok(alarms.has(name));
        assert.equal(local.tab_15.isAutoRefresh, false);
    } finally {
        releaseTab(15);
    }
});

await check('startup clears a stale reload marker even when a delivered refresh is filtered', async () => {
    tabs.set(16, { id: 16, url });
    const name = tabAlarmName(16);
    local.tab_16 = { isActive: true, isScheduled: false, isAutoRefresh: true, interval: 45, alarmName: name };
    local.globalLists.blacklist = ['sched.example'];
    alarms.set(name, { name, scheduledTime: Date.now() });
    try {
        await Promise.all([reapplyTimersOnStartup(), fire(16)]);
        assert.equal(local.tab_16.isAutoRefresh, false);
        assert.ok(alarms.has(name));
    } finally {
        local.globalLists.blacklist = [];
    }
});

await check('a late startup scan preserves the current automatic reload until completion', async () => {
    tabs.set(17, { id: 17, url });
    await loadGlobalSettings();
    await startRefreshForTab(17, { interval: 45, jitterMode: 'off' });
    await fire(17);
    assert.equal(local.tab_17.isAutoRefresh, true);
    await reapplyTimersOnStartup();
    assert.equal(local.tab_17.isAutoRefresh, true);
});

for (const scheduled of [false, true]) {
    for (const loading of [false, true]) {
        await check(`cold marker follows live navigation, scheduled=${scheduled}, loading=${loading}`, async () => {
            const id = 20 + 2 * Number(scheduled) + Number(loading);
            const name = tabAlarmName(id);
            const tab = { id, url, status: loading ? 'loading' : 'complete' };
            const deadline = Date.now() + 5000;
            tabs.set(id, tab);
            local.globalLists.scheduledRefreshes = [{ ...rule, interval: 45 }];
            local['tab_' + id] = {
                isActive: true, isScheduled: scheduled, isPaused: false, isAutoRefresh: true,
                interval: 45, alarmName: name, jitterMode: 'off', jitterPercent: 0,
                refreshMode: 'default', recoverMode: 'default'
            };
            alarms.set(name, { name, scheduledTime: deadline });
            await reapplyTimersOnStartup();
            assert.equal(alarms.get(name).scheduledTime, deadline);
            assert.equal((await getTabState(id)).isAutoRefresh, loading);
            tab.status = 'complete';
            await chrome.tabs.onUpdated.fire(id, { status: 'complete' }, tab);
            if (loading) assert.equal(alarms.get(name).scheduledTime, deadline);
            else assert.ok(alarms.get(name).scheduledTime > Date.now() + 44000);
            assert.equal((await getTabState(id)).isAutoRefresh, false);
            assert.equal(local['tab_' + id].isAutoRefresh, false);
        });
    }

    await check('a second load after a missed completion resets the timer, scheduled=' + scheduled, async () => {
        const id = scheduled ? 25 : 24;
        const tab = { id, url };
        const name = tabAlarmName(id);
        tabs.set(id, tab);
        if (scheduled) await applyScheduledRefreshIfNeeded(id, url);
        else await startRefreshForTab(id, { interval: 45, jitterMode: 'off' });
        await fire(id);
        await chrome.tabs.onUpdated.fire(id, { status: 'loading' }, tab);
        assert.equal((await getTabState(id)).isAutoRefresh, true);
        alarms.get(name).scheduledTime = Date.now() + 5000;
        await chrome.tabs.onUpdated.fire(id, { status: 'loading', url }, tab);
        await chrome.tabs.onUpdated.fire(id, { status: 'complete' }, tab);
        assert.ok(alarms.get(name).scheduledTime > Date.now() + 44000);
    });

    await check('completion itself can wake the worker, scheduled=' + scheduled, async () => {
        const id = scheduled ? 27 : 26;
        const name = tabAlarmName(id);
        const tab = { id, url, status: 'loading' };
        tabs.set(id, tab);
        if (scheduled) await applyScheduledRefreshIfNeeded(id, url);
        else await startRefreshForTab(id, { interval: 45, jitterMode: 'off' });
        await fire(id);
        await chrome.tabs.onUpdated.fire(id, { status: 'loading' }, tab);
        clearTabState(id);
        clearBadgeTimer(id);
        const deadline = Date.now() + 5000;
        alarms.get(name).scheduledTime = deadline;
        tab.status = 'complete';
        await chrome.tabs.onUpdated.fire(id, { status: 'complete' }, tab);
        assert.equal(alarms.get(name).scheduledTime, deadline);
        assert.equal(local['tab_' + id].isAutoRefresh, false);
    });

    await check('worker suspension before the first loading event, scheduled=' + scheduled, async () => {
        const id = scheduled ? 30 : 29;
        const tab = { id, url, status: 'loading' };
        const name = tabAlarmName(id);
        tabs.set(id, tab);
        if (scheduled) await applyScheduledRefreshIfNeeded(id, url);
        else await startRefreshForTab(id, { interval: 45, jitterMode: 'off' });
        await fire(id);
        // A slow response can wake a different worker with its first 'loading'.
        clearTabState(id);
        clearBadgeTimer(id);
        const deadline = Date.now() + 5000;
        alarms.get(name).scheduledTime = deadline;
        assert.equal(local['tab_' + id].awaitingLoadStart, true);
        await chrome.tabs.onUpdated.fire(id, { status: 'loading' }, tab);
        assert.equal(local['tab_' + id].awaitingLoadStart, undefined);
        assert.equal(local['tab_' + id].isAutoRefresh, true);
        tab.status = 'complete';
        await chrome.tabs.onUpdated.fire(id, { status: 'complete' }, tab);
        assert.equal(alarms.get(name).scheduledTime, deadline);
        assert.equal(local['tab_' + id].isAutoRefresh, false);
    });

    for (const stage of ['marker', 'target']) {
        await check(`manual navigation wins during ${stage} check, scheduled=${scheduled}`, async () => {
            const id = 31 + 2 * Number(scheduled) + Number(stage === 'target');
            const tab = { id, url };
            const key = 'tab_' + id;
            tabs.set(id, tab);
            if (scheduled) await applyScheduledRefreshIfNeeded(id, url);
            else await startRefreshForTab(id, { interval: 45, jitterMode: 'off' });
            const entered = Promise.withResolvers();
            const release = Promise.withResolvers();
            const { set } = chrome.storage.local;
            const { get } = chrome.tabs;
            const hold = () => { entered.resolve(); return release.promise; };
            chrome.storage.local.set = async data => {
                if (stage === 'marker' && data[key]?.isAutoRefresh) await hold();
                return set(data);
            };
            chrome.tabs.get = async tabId => {
                if (stage === 'target' && local[key]?.isAutoRefresh) await hold();
                return get(tabId);
            };
            try {
                const fired = fire(id);
                await entered.promise;
                const manual = chrome.tabs.onUpdated.fire(id, { status: 'loading' }, tab);
                release.resolve();
                await Promise.all([fired, manual]);
                assert.equal(reloads.filter(event => event.id === id).length, 0);
                assert.equal(local[key].isAutoRefresh, false);
                assert.equal(local[key].refreshCount, 0);
                assert.ok(alarms.has(tabAlarmName(id)), 'a skipped one-shot must be rearmed');
            } finally {
                chrome.storage.local.set = set;
                chrome.tabs.get = get;
            }
        });
    }
}

await check('a slow marker cleanup cannot reapply an earlier URL after a later navigation', async () => {
    const id = 28;
    const tab = { id, url };
    tabs.set(id, tab);
    await applyScheduledRefreshIfNeeded(id, url);
    await fire(id);
    await chrome.tabs.onUpdated.fire(id, { status: 'loading' }, tab);
    const writing = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { set } = chrome.storage.local;
    chrome.storage.local.set = async data => {
        if (data.tab_28) {
            writing.resolve();
            await release.promise;
        }
        return set(data);
    };
    try {
        const first = chrome.tabs.onUpdated.fire(id, { status: 'loading', url }, { ...tab });
        await writing.promise;
        tab.url = 'https://other.example/';
        const last = chrome.tabs.onUpdated.fire(id, { url: tab.url }, tab);
        await new Promise(resolve => setImmediate(resolve));
        release.resolve();
        await Promise.all([first, last]);
        assert.equal((await getTabState(id)).isActive, false);
        assert.equal(alarms.has(tabAlarmName(id)), false);
    } finally {
        chrome.storage.local.set = set;
    }
});

await check('unchanged rules restore missing badges without rewriting tab state', async () => {
    local.globalLists.scheduledRefreshes = Array.from({ length: 200 }, (_, i) =>
        ({ ...rule, url: i === 199 ? rule.url : 'other.example/path-' + i }));
    sync.globalSettings.intervalJitterEnabled = false;
    await loadGlobalSettings();
    for (let id = 100; id < 356; id++) tabs.set(id, { id, url });
    await reapplyScheduledRefreshesToAllTabs();
    let writes = 0;
    let reads = 0;
    let ruleParses = 0;
    const NativeURL = globalThis.URL;
    const snapshot = getGlobalAppSettings();
    const { set } = chrome.storage.local;
    const { get } = chrome.alarms;
    chrome.storage.local.set = data => { writes++; return set(data); };
    chrome.alarms.get = key => { reads++; return get(key); };
    globalThis.URL = class extends NativeURL {
        constructor(value) {
            if (value !== url) ruleParses++;
            super(value);
        }
    };
    try {
        await reapplyScheduledRefreshesToAllTabs();
        console.log(`Reapply ${tabs.size} tabs: ${writes} storage writes, ${reads} alarm reads, ${ruleParses} rule parses`);
        assert.equal(writes, 0);
        assert.equal(reads, tabs.size);
        assert.equal(ruleParses, 0);
        assert.equal(snapshot, getGlobalAppSettings());
        for (const id of tabs.keys()) assert.ok(badges.get(id), 'missing badge for ' + id);
    } finally {
        globalThis.URL = NativeURL;
        chrome.storage.local.set = set;
        chrome.alarms.get = get;
    }
});

console.log(`Schedules: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
