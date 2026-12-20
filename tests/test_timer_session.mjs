/** Browser restarts can assign a different id to every restored tab. */
import assert from 'node:assert/strict';
import { tabs, alarms, local, sync, badges, fire, reloads } from './fixtures/worker.mjs';
import { tabAlarmName, recoverAlarmName } from '../background/constants.js';
import { initializeStateManagement, clearTabState, getTabState } from '../background/state.js';
import { clearBadgeTimer, updateIconBadge } from '../background/iconController.js';
import { loadGlobalSettings } from '../background/settings.js';
import { applyScheduledRefreshIfNeeded, reapplyTimersOnStartup, urlMatchesAnyEnabledSchedule, deactivateScheduledTab } from '../background/scheduler.js';
import { initializeAlarmHandler, checkAndRearmOrphanedAlarms } from '../background/alarmHandler.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import { startRefreshForTab, pauseRefreshForTab, stopRefreshForTab, resumeRefreshForTab } from '../background/messageHandler.js';

initializeStateManagement({ updateIconBadge });
initializeAlarmHandler({ urlMatchesAnyEnabledSchedule, deactivateScheduledTab });
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
const base = 'https://restore.example/';
const rule = { url: base + 'rule*', enabled: true, interval: 90, jitterMode: 'off' };
sync.globalSettings.autoRestoreTimers = true;
local.globalLists.scheduledRefreshes = [rule];
await loadGlobalSettings();

function open(id, path, index = id, incognito = false) {
    const tab = { id, url: base + path, status: 'complete', index, windowId: 1, incognito };
    tabs.set(id, tab);
    return tab;
}

async function start(id, path, index, incognito) {
    open(id, path, index, incognito);
    const response = await startRefreshForTab(id, {
        interval: 75, jitterMode: 'off', refreshMode: 'hard', recoverMode: 'off', soundEnabled: true
    });
    assert.ok(response.ok);
}

/** Chrome issues a fresh session store when the entire browser restarts. */
function restart() {
    for (const id of tabs.keys()) {
        clearTabState(id);
        clearBadgeTimer(id);
    }
    tabs.clear();
    badges.clear();
    const session = {};
    chrome.storage.session = {
        async get() { return structuredClone(session); },
        async set(items) { Object.assign(session, items); },
        async remove(key) { delete session[key]; }
    };
    chrome.storage.local.getKeys = async () => Object.keys(local);
    return session;
}

let passed = 0;
let failed = 0;
async function check(label, run) {
    try {
        await run();
        console.log('PASS', label);
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    }
}

try {
    await start(1, 'manual?secret=private#section');
    await start(2, 'paused');
    alarms.get(tabAlarmName(2)).scheduledTime = Date.now() + 39000;
    const manualPause = await pauseRefreshForTab(2);
    await applyScheduledRefreshIfNeeded(3, open(3, 'rule-pause').url);
    alarms.get(tabAlarmName(3)).scheduledTime = Date.now() + 27000;
    const rulePause = await pauseRefreshForTab(3);
    await applyScheduledRefreshIfNeeded(4, open(4, 'rule-live').url);
    await start(5, 'before');
    const changedTab = open(5, 'after?step=2#new');
    await chrome.tabs.onUpdated.fire(5, { url: changedTab.url }, changedTab);
    await start(6, 'changed?query=one');
    await start(7, 'closed');
    await chrome.tabs.onRemoved.fire(7, { isWindowClosing: false });
    await start(8, 'stopped');
    await stopRefreshForTab(8);
    await start(9, 'private', 9, true);
    await start(10, 'duplicates', 2);
    await start(11, 'duplicates', 3);
    await pauseRefreshForTab(11);
    await check('track moved and shifted timers without resetting their countdown', async () => {
        const deadline = alarms.get(tabAlarmName(10)).scheduledTime;
        tabs.get(10).index = 3;
        tabs.get(11).index = 2;
        await chrome.tabs.onMoved.fire(11, { windowId: 1, fromIndex: 3, toIndex: 2 });
        assert.deepEqual([local.tab_10.restore.index, local.tab_11.restore.index], [3, 2]);
        const inserted = open(30, 'new', 1);
        tabs.get(10).index++;
        tabs.get(11).index++;
        await chrome.tabs.onCreated.fire(inserted);
        assert.deepEqual([local.tab_10.restore.index, local.tab_11.restore.index], [4, 3]);
        tabs.delete(30);
        tabs.get(10).index--;
        tabs.get(11).index--;
        await chrome.tabs.onRemoved.fire(30, { windowId: 1, isWindowClosing: false });
        assert.deepEqual([local.tab_10.restore.index, local.tab_11.restore.index], [3, 2]);
        assert.equal(alarms.get(tabAlarmName(10)).scheduledTime, deadline);
        assert.ok(!alarms.has(tabAlarmName(11)));
    });
    await start(12, 'unmatched');
    await start(13, 'pending');
    await start(14, 'to-private');
    await start(15, 'rule-override');
    await start(16, 'unchanged');
    await start(18, 'moved-between-windows');
    await check('a timer moved between windows tracks the new position', async () => {
        const moved = tabs.get(18);
        moved.windowId = 2;
        moved.index = 0;
        await chrome.tabs.onDetached.fire(18, { oldWindowId: 1, oldPosition: 18 });
        await chrome.tabs.onAttached.fire(18, { newWindowId: 2, newPosition: 0 });
        assert.equal(local.tab_18.restore.windowId, 2);
        assert.equal(local.tab_18.restore.index, 0);
    });
    await check('two quick moves keep all shifted positions in order', async () => {
        for (const id of [19, 20, 21]) await start(id, 'move-burst');
        const writing = Promise.withResolvers();
        const release = Promise.withResolvers();
        const { set } = chrome.storage.local;
        chrome.storage.local.set = async data => {
            if (data.tab_19) {
                writing.resolve();
                await release.promise;
            }
            return set(data);
        };
        try {
            tabs.get(19).index = 20;
            tabs.get(20).index = 19;
            const first = chrome.tabs.onMoved.fire(19, { windowId: 1, fromIndex: 19, toIndex: 20 });
            await writing.promise;
            tabs.get(19).index = 21;
            tabs.get(21).index = 20;
            const second = chrome.tabs.onMoved.fire(19, { windowId: 1, fromIndex: 20, toIndex: 21 });
            release.resolve();
            await Promise.all([first, second]);
            assert.deepEqual([19, 20, 21].map(id => local['tab_' + id].restore.index), [21, 19, 20]);
        } finally {
            chrome.storage.local.set = set;
        }
    });
    await check('startup cannot overwrite an intervening URL change on a later tab', async () => {
        await start(22, 'old');
        await pauseRefreshForTab(22);
        const writing = Promise.withResolvers();
        const release = Promise.withResolvers();
        const { set } = chrome.storage.local;
        chrome.storage.local.set = async data => {
            if (data.tab_1) {
                writing.resolve();
                await release.promise;
            }
            return set(data);
        };
        try {
            const startup = reapplyTimersOnStartup();
            await writing.promise;
            const latest = open(22, 'new');
            await chrome.tabs.onUpdated.fire(22, { url: latest.url }, latest);
            const hash = local.tab_22.restore.hash;
            release.resolve();
            await startup;
            assert.equal(local.tab_22.restore.hash, hash);
        } finally {
            release.resolve();
            chrome.storage.local.set = set;
        }
    });
    local.globalLists.scheduledRefreshes = [rule, { ...rule, url: base + 'removed-rule' }];
    await loadGlobalSettings();
    await applyScheduledRefreshIfNeeded(17, open(17, 'removed-rule').url);
    assert.ok(local.tab_17.isScheduled);
    local.globalLists.scheduledRefreshes = [rule];
    open(23, 'short');
    open(24, 'long');
    open(25, 'same-id');
    await startRefreshForTab(23, { interval: 45, jitterMode: 'off' });
    await startRefreshForTab(24, { interval: 3600, jitterMode: 'off' });
    await startRefreshForTab(25, { interval: 45, jitterMode: 'off' });
    const oldAlarm = { ...alarms.get(tabAlarmName(23)), scheduledTime: Date.now() };
    local.tab_1_recovery = { count: 2, nextAt: Date.now() };
    local.tab_1_loadStartedAt = Date.now();
    alarms.set(recoverAlarmName(1), { name: recoverAlarmName(1) });
    const surviving = alarms.get(tabAlarmName(16)).scheduledTime;
    await check('timer records do not contain the plaintext URL', () => {
        assert.doesNotMatch(JSON.stringify(local.tab_1), /restore\.example|secret|private|section/);
    });
    restart();
    open(101, 'manual?secret=private#section');
    // A previous cleanup may have lost the API call but removed every key.
    alarms.set(tabAlarmName(101), { name: tabAlarmName(101), scheduledTime: Date.now() + 60000, periodInMinutes: 1 });
    alarms.set(recoverAlarmName(101), { name: recoverAlarmName(101), scheduledTime: Date.now() + 60000 });
    open(102, 'paused');
    const loadingRule = open(103, 'rule-pause');
    loadingRule.pendingUrl = loadingRule.url;
    loadingRule.url = 'about:blank';
    open(104, 'rule-live');
    open(105, 'after?step=2#new');
    open(106, 'changed?query=two');
    open(107, 'closed');
    open(108, 'stopped');
    open(109, 'private');
    open(110, 'duplicates', 3);
    open(111, 'duplicates', 2);
    open(112, 'before');
    const pending = open(113, 'pending');
    pending.pendingUrl = pending.url;
    pending.url = 'about:blank';
    open(114, 'to-private', 14, true);
    open(115, 'rule-override');
    open(16, 'unchanged');
    open(117, 'removed-rule');
    open(23, 'long');
    open(24, 'short');
    open(25, 'same-id');
    const blank = { ...loadingRule, url: 'about:blank', pendingUrl: undefined };
    const firstRead = getTabState(102);
    const deliveries = Promise.all([fire(23), fire(24), fire(25)]);
    const oldCompletion = chrome.tabs.onUpdated.fire(103, { status: 'complete' }, blank);
    const currentCompletion = chrome.tabs.onUpdated.fire(103, { status: 'complete' }, loadingRule);
    // Hold the first tab's startup reconciliation so a queued delivery can
    // arrive after id migration, before any replacement alarm can mask it.
    const entered = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    const getTab = chrome.tabs.get;
    chrome.tabs.get = async id => {
        if (id === 101) {
            entered.resolve();
            await proceed.promise;
        }
        return getTab(id);
    };
    const restoring = reapplyTimersOnStartup();
    try {
        await Promise.all([oldCompletion, currentCompletion, deliveries, entered.promise]);
        await check('a delayed signal after transfer is ignored even before rearming', async () => {
            assert.equal((await getTabState(23)).interval, 3600);
            assert.ok(!alarms.has(tabAlarmName(23)));
            await chrome.alarms.onAlarm.fire(oldAlarm);
            assert.deepEqual(reloads.map(r => r.id), [25]);
            assert.equal((await getTabState(23)).refreshCount, 0);
        });
    } finally {
        chrome.tabs.get = getTab;
        proceed.resolve();
        await restoring;
    }

    await check('old deliveries for exchanged ids must not reload the new occupants', async () => {
        assert.equal((await getTabState(23)).interval, 3600);
        assert.equal((await getTabState(24)).interval, 45);
        assert.deepEqual(reloads.map(r => r.id), [25], 'the surviving delivery must still run once');
        assert.equal((await getTabState(23)).refreshCount, 0);
        assert.ok(alarms.get(tabAlarmName(23)).scheduledTime > Date.now() + 3500000);
        assert.ok(alarms.get(tabAlarmName(24)).scheduledTime > Date.now() + 40000);
        await chrome.alarms.onAlarm.fire(oldAlarm);
        assert.deepEqual(reloads.map(r => r.id), [25]);
    });
    await check('the first popup read waits for remapping', async () => {
        assert.equal((await firstRead).isPaused, true);
    });
    await check('a placeholder completion cannot clear a restored schedule pause', async () => {
        await chrome.tabs.onUpdated.fire(103, { status: 'complete' }, loadingRule);
        loadingRule.url = loadingRule.pendingUrl;
        delete loadingRule.pendingUrl;
        await chrome.tabs.onUpdated.fire(103, { status: 'complete', url: loadingRule.url }, loadingRule);
        assert.ok((await getTabState(103)).isPaused && !alarms.has(tabAlarmName(103)));
    });
    await check('manual settings, current id and rearmed alarm', async () => {
        const state = await getTabState(101);
        assert.ok(state.isActive && !state.isPaused && !state.isScheduled);
        assert.equal(state.alarmName, tabAlarmName(101));
        assert.equal(state.refreshMode, 'hard');
        assert.equal(state.recoverMode, 'off');
        assert.equal(state.soundEnabled, true);
        assert.equal(alarms.get(state.alarmName).periodInMinutes, 1.25);
        assert.ok(!alarms.has(recoverAlarmName(101)));
    });
    await check('manual and scheduled pauses restore without alarms', async () => {
        for (const [id, paused] of [[102, manualPause], [103, rulePause]]) {
            const state = await getTabState(id);
            assert.ok(state.isPaused && state.isActive, 'lost pause on ' + id);
            assert.equal(state.isScheduled, id === 103);
            assert.equal(state.remainingTimeOnPause, paused.remainingTimeForPopup);
            assert.equal(local['tab_' + id + '_remainingTime'], state.remainingTimeOnPause);
            assert.ok(!alarms.has(tabAlarmName(id)));
            assert.equal(badges.get(id), '', 'paused timers clear the countdown badge');
        }
    });
    await check('live rules are rechecked and manual overrides win', async () => {
        assert.ok((await getTabState(104)).isScheduled && alarms.has(tabAlarmName(104)));
        assert.ok(!(await getTabState(117)).isActive);
        assert.equal((await getTabState(115)).isScheduled, false);
        assert.equal((await getTabState(115)).interval, 75);
    });
    local.globalLists.scheduledRefreshes = [{ ...rule, url: base + 'rule-pending', interval: 45 }, rule];
    await loadGlobalSettings();
    for (const stage of ['fire', 'target', 'orphan']) {
        await check('a pending schedule survives a temporary blank page during ' + stage, async () => {
            const id = { fire: 131, target: 132, orphan: 133 }[stage];
            const tab = open(id, 'rule-pending');
            await applyScheduledRefreshIfNeeded(id, tab.url);
            const pending = { ...tab, url: 'about:blank', pendingUrl: tab.url, status: 'loading' };
            const name = tabAlarmName(id);
            assert.equal(alarms.get(name).periodInMinutes, undefined, 'exercise a consumed one-shot');
            const { get } = chrome.tabs;
            try {
                if (stage === 'target') {
                    chrome.tabs.get = async i => i === id && local['tab_' + id].isAutoRefresh ? pending : get(i);
                } else {
                    tabs.set(id, pending);
                }
                if (stage === 'orphan') {
                    alarms.delete(name);
                    local['tab_' + id + '_lastArmed'] = Date.now() - 300000;
                    await checkAndRearmOrphanedAlarms();
                } else {
                    await fire(id);
                }
                assert.ok((await getTabState(id)).isActive);
                assert.ok(alarms.has(name));
                assert.equal(reloads.filter(event => event.id === id).length, 0);
                assert.ok(!(await getTabState(id)).isAutoRefresh);
                const other = open(id, 'outside');
                await chrome.tabs.onUpdated.fire(id, { url: other.url }, other);
                assert.ok(!(await getTabState(id)).isActive && !alarms.has(name));
            } finally {
                chrome.tabs.get = get;
            }
        });
    }
    await check('SPA transitions and pending restored URLs use the right address', async () => {
        assert.ok((await getTabState(105)).isActive);
        assert.ok((await getTabState(113)).isActive);
        assert.ok(alarms.has(tabAlarmName(113)));
        assert.ok(!(await getTabState(112)).isActive);
    });
    await check('no timer transfers to another query, closed, stopped or private tabs', async () => {
        for (const id of [106, 107, 108, 109, 114]) {
            assert.ok(!(await getTabState(id)).isActive, 'unexpected timer on ' + id);
            assert.ok(!alarms.has(tabAlarmName(id)));
        }
    });
    await check('identical URLs use distinct tab positions, independent of query order', async () => {
        assert.ok((await getTabState(110)).isActive && alarms.has(tabAlarmName(110)));
        assert.ok((await getTabState(111)).isPaused && !alarms.has(tabAlarmName(111)));
    });
    await check('old alarms, retry records and keys are gone', () => {
        for (let id = 1; id <= 18; id++) {
            if (id === 16) continue;
            assert.ok(!Object.keys(local).some(key => key === 'tab_' + id || key.startsWith('tab_' + id + '_')), 'old keys: ' + id);
            assert.ok(!alarms.has(tabAlarmName(id)) && !alarms.has(recoverAlarmName(id)));
        }
    });
    await check('a surviving alarm retains its deadline', () => {
        assert.equal(alarms.get(tabAlarmName(16)).scheduledTime, surviving);
    });
    await check('resume uses the saved delay on the new id', async () => {
        for (const [id, pause] of [[102, manualPause], [103, rulePause]]) {
            const response = await resumeRefreshForTab(id);
            assert.ok(response.ok);
            assert.equal(response.remainingTimeForPopup, pause.remainingTimeForPopup);
            assert.ok(alarms.has(tabAlarmName(id)));
        }
    });
} finally {
    for (const id of tabs.keys()) clearBadgeTimer(id);
}
console.log(`Browser session: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
