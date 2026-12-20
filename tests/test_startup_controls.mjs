/** Controls can wake the worker before Chrome has armed the transferred timers. */
import assert from 'node:assert/strict';
import { tabs, alarms, local, sync } from './fixtures/worker.mjs';
import { tabAlarmName } from '../background/constants.js';
import { initializeCommands } from '../background/commands.js';
import { initializeStateManagement } from '../background/state.js';
import { setupMessageHandler, resumeRefreshForTab } from '../background/messageHandler.js';
import { loadGlobalSettings } from '../background/settings.js';
import { initializeTabLifecycleHandlers } from '../background/tabLifecycle.js';
import { applyScheduledRefreshIfNeeded, reapplyTimersOnStartup } from '../background/scheduler.js';
import { timerIdentity } from '../background/timerSession.js';
import { clearBadgeTimer } from '../background/iconController.js';

let command;
chrome.commands = { onCommand: { addListener(fn) { command = fn; } } };
chrome.storage.session = { async get() { return {}; }, async set() {} };
initializeCommands();
initializeStateManagement({ updateIconBadge: async () => {} });
initializeTabLifecycleHandlers({ applyScheduledRefreshIfNeeded });
setupMessageHandler({});
const rule = { enabled: true, url: 'https://restore.example/rule*', interval: 600, jitterMode: 'off' };
local.globalLists.scheduledRefreshes = [rule];
sync.globalSettings.autoRestoreTimers = true;
await loadGlobalSettings();

/** Exercise the popup's runtime request instead of inspecting only the storage mirror. */
function popup(tabId) {
    return new Promise(resolve => chrome.runtime.onMessage.fire({ action: 'getTabState', tabId }, {}, resolve));
}

for (const [index, path] of ['pause', 'popup', 'rule-scheduled', 'rule-manual', 'rule-fresh', 'same-pause', 'same-popup'].entries()) {
    const id = index + 20;
    const url = 'https://restore.example/' + path;
    const tab = { id, url, index, windowId: 1, status: 'complete' };
    tabs.set(id, tab);
    if (path === 'rule-fresh') continue;
    const source = index >= 5 ? id : index + 1;
    local['tab_' + source] = {
        isActive: true, isPaused: false, isScheduled: path === 'rule-scheduled',
        interval: index === 1 ? 45 : 600, jitterMode: 'off', alarmName: tabAlarmName(source),
        restore: await timerIdentity(tab)
    };
    if (source === id) {
        local['tab_' + id + '_lastArmed'] = Date.now() - 15000;
        local['tab_' + id + '_remainingTime'] = 600;
    }
}
local.tab_24 = { isActive: false, stoppedByUser: true };
let passed = 0;
let failed = 0;
async function check(label, run) {
    try {
        await run();
        passed++;
        console.log('PASS', label);
    } catch (error) {
        failed++;
        console.error('FAIL', label, error.message);
    }
}

try {
    const set = chrome.storage.local.set;
    chrome.storage.local.set = data => {
        if (data.tab_21_lastArmed) throw new Error('test stamp failure');
        return set(data);
    };
    const startup = reapplyTimersOnStartup();
    const earlier = chrome.tabs.onUpdated.fire(22, { status: 'complete' }, tabs.get(22));
    const [early, same] = await Promise.all([
        popup(21), popup(26), command('toggle-pause', tabs.get(20)), command('toggle-pause', tabs.get(25)),
        command('toggle-refresh', tabs.get(22)), command('toggle-refresh', tabs.get(23))
    ]);
    await Promise.all([startup, earlier]);
    chrome.storage.local.set = set;
    await check('a previous browser session cannot suppress a new occupant of a reused id', () => {
        assert.ok(local.tab_24.isScheduled && alarms.has(tabAlarmName(24)));
    });
    await check('popup reads the pending countdown before the first alarm', () => {
        assert.equal(early.remainingTimeForPopup, 45);
    });
    await check('a surviving id without a surviving alarm still has a pending countdown', () => {
        assert.equal(same.remainingTimeForPopup, 600);
        assert.equal(local.tab_25.remainingTimeOnPause, 600);
    });
    await check('pause and resume before the first alarm preserve the interval', async () => {
        assert.equal(local.tab_20.remainingTimeOnPause, 600);
        assert.equal(alarms.has(tabAlarmName(20)), false);
        const resumed = await resumeRefreshForTab(20);
        assert.equal(resumed.remainingTimeForPopup, 600);
    });
    await check('a genuinely expired alarm still reports zero', async () => {
        assert.equal(local.tab_21_lastArmed, undefined);
        assert.equal(alarms.get(tabAlarmName(21)).periodInMinutes, undefined);
        alarms.get(tabAlarmName(21)).scheduledTime = Date.now() - 5000;
        assert.equal((await popup(21)).remainingTimeForPopup, 0);
        alarms.delete(tabAlarmName(21));
        assert.equal((await popup(21)).remainingTimeForPopup, 0);
    });
    for (const id of [22, 23]) {
        await check('startup cannot undo an explicit stop on ' + id, async () => {
            assert.equal(local['tab_' + id].isActive, false);
            assert.ok(!alarms.has(tabAlarmName(id)));
            await reapplyTimersOnStartup();
            assert.equal(local['tab_' + id].isActive, false);
            await chrome.tabs.onUpdated.fire(id, { status: 'complete' }, tabs.get(id));
            assert.equal(local['tab_' + id].isScheduled, true);
            assert.ok(alarms.has(tabAlarmName(id)));
        });
    }
} finally {
    for (const id of tabs.keys()) clearBadgeTimer(id);
}
console.log(`Startup controls: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
