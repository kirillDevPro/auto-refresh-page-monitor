/** Reproduce worker cold-start races and storage failures with the real settings module. */
import assert from 'node:assert/strict';
import { local, sync, tabs, alarms, reloads, fire } from './fixtures/worker.mjs';
import {
    loadGlobalSettings, isGlobalSettingsLoaded, getGlobalAppSettings,
    setupGlobalSettingsListener, ensureGlobalSettingsLoaded
} from '../background/settings.js';
import { reapplyTimersOnStartup, deactivateScheduledTab, urlMatchesAnyEnabledSchedule } from '../background/scheduler.js';
import { initializeAlarmHandler, checkAndRearmOrphanedAlarms } from '../background/alarmHandler.js';
import { getTabState, initializeStateManagement } from '../background/state.js';
import { tabAlarmName } from '../background/constants.js';

initializeStateManagement({ updateIconBadge: async () => {} });
initializeAlarmHandler({ deactivateScheduledTab, urlMatchesAnyEnabledSchedule });
setupGlobalSettingsListener();
const getSync = chrome.storage.sync.get;
const getLocal = chrome.storage.local.get;
let reads = 0;
let fail = true;
let beforeLocalRead;
const reportError = console.error;
console.error = (message, error, ...rest) => {
    if (error?.message !== 'offline storage') reportError(message, error, ...rest);
};
chrome.storage.sync.get = key => {
    reads++;
    return getSync(key);
};
chrome.storage.local.get = async key => {
    if (fail && key === 'globalLists') throw new Error('offline storage');
    const snapshot = await getLocal(key);
    await beforeLocalRead?.();
    return snapshot;
};
let passed = 0;
let failed = 0;

/** Run each stage even when a prior assertion failed. */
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

await check('a cold read failure is retryable', async () => {
    assert.equal(await ensureGlobalSettingsLoaded('cold'), false);
    assert.equal(isGlobalSettingsLoaded(), false);
});

await check('an unavailable rule list is not an explicit deletion on cold startup', async () => {
    tabs.set(1, { id: 1, url: 'https://sched.example/' });
    local.tab_1 = {
        isActive: true, isPaused: true, isScheduled: true,
        interval: 120, remainingTimeOnPause: 47, alarmName: tabAlarmName(1)
    };
    const paused = structuredClone(local.tab_1);
    await reapplyTimersOnStartup();
    assert.deepEqual(await getTabState(1), paused);
    assert.equal(alarms.size, 0);
});

await check('a cold alarm keeps the schedule alive without bypassing unavailable URL filters', async () => {
    tabs.set(2, { id: 2, url: 'https://private.example/' });
    const name = tabAlarmName(2);
    local.tab_2 = {
        isActive: true, isPaused: false, isScheduled: true,
        interval: 45, alarmName: name, jitterMode: 'off'
    };
    await chrome.alarms.create(name, { delayInMinutes: 0.75 });
    try {
        await fire(2);
        assert.ok((await getTabState(2)).isScheduled);
        assert.ok(alarms.has(name));
        alarms.delete(name);
        local.tab_2_lastArmed = Date.now() - 150000;
        await checkAndRearmOrphanedAlarms();
        assert.ok((await getTabState(2)).isScheduled);
        assert.equal(reloads.length, 0);
    } finally {
        tabs.delete(2);
        alarms.delete(name);
    }
});

fail = false;
local.globalLists.scheduledRefreshes = [{ url: 'sched.example', interval: 120, enabled: true }];
local.globalLists.blacklist = ['private[.]example'];
sync.globalSettings.theme = 'light';
await check('concurrent cold-start callers share one storage read', async () => {
    reads = 0;
    await Promise.all([loadGlobalSettings(), reapplyTimersOnStartup(), ensureGlobalSettingsLoaded('alarm')]);
    assert.equal(reads, 1);
    assert.deepEqual(getGlobalAppSettings().blacklist, ['private[.]example']);
});

await check('a later read error preserves working lists and preferences', async () => {
    fail = true;
    await reapplyTimersOnStartup();
    fail = false;
    assert.equal(await ensureGlobalSettingsLoaded('retry'), true);
    assert.deepEqual(getGlobalAppSettings().blacklist, ['private[.]example']);
    assert.equal(getGlobalAppSettings().theme, 'light');
    assert.ok((await getTabState(1)).isPaused);
    assert.equal(alarms.size, 0);
});

await check('storage events arriving while the read is pending win over older snapshots', async () => {
    beforeLocalRead = async () => {
        await chrome.storage.onChanged.fire({ globalLists: { newValue: { whitelist: ['allowed'] } } }, 'local');
        await chrome.storage.onChanged.fire({ globalSettings: { newValue: { theme: 'dark' } } }, 'sync');
    };
    await loadGlobalSettings();
    beforeLocalRead = null;
    assert.equal(getGlobalAppSettings().theme, 'dark');
    assert.deepEqual(getGlobalAppSettings().whitelist, ['allowed']);
    assert.deepEqual(getGlobalAppSettings().blacklist, ['private[.]example']);
});

await check('legacy lists migrate once without dropping prefs or changing upgrade defaults', async () => {
    delete local.globalLists;
    sync.globalSettings = { whitelist: ['legacy'], defaultSoundEnabled: true };
    await Promise.all([loadGlobalSettings(), loadGlobalSettings()]);
    assert.deepEqual(local.globalLists, { whitelist: ['legacy'] });
    assert.deepEqual(sync.globalSettings, { defaultSoundEnabled: true });
    const settings = getGlobalAppSettings();
    assert.equal(settings.intervalJitterEnabled, false);
    assert.equal(settings.theme, 'dark');
    assert.equal(settings.autoRecoverEnabled, false);
    assert.equal(settings.pauseWhileActiveEnabled, true);
});

await check('a completed local save wins when a legacy sync copy still exists', async () => {
    local.globalLists = { blacklist: ['current'], whitelist: [], scheduledRefreshes: [] };
    sync.globalSettings = { blacklist: ['obsolete'], theme: 'light', autoRestoreTimers: false };
    await loadGlobalSettings();
    assert.deepEqual(sync.globalSettings, { theme: 'light', autoRestoreTimers: false });
    assert.deepEqual(local.globalLists.blacklist, ['current']);
    assert.deepEqual(getGlobalAppSettings().blacklist, ['current']);
});

for (const optionsFirst of [true, false]) {
    await check('fill only missing legacy keys, options first=' + optionsFirst, async () => {
        const options = await import('../settings/settings.global.js');
        globalThis.document = { body: { classList: { toggle() {} } } };
        local.globalLists = { blacklist: ['current'], scheduledRefreshes: [] };
        sync.globalSettings = {
            theme: 'dark', blacklist: ['obsolete'], whitelist: ['protected.test'],
            scheduledRefreshes: [{ id: 'removed', url: 'old.test', enabled: true, interval: 60 }]
        };
        if (optionsFirst) {
            await options.loadGlobalSettings();
            assert.deepEqual(options.getGlobalSettings('whitelist'), ['protected.test']);
            assert.deepEqual(options.getGlobalSettings('scheduledRefreshes'), []);
            chrome.runtime.sendMessage = async () => ({ status: 'ok' });
            try {
                assert.ok(await options.saveAndApplyGlobalSettings({ blacklist: ['updated'] }));
            } finally {
                delete chrome.runtime.sendMessage;
            }
        }
        await loadGlobalSettings();
        await options.loadGlobalSettings();
        assert.deepEqual(options.getGlobalSettings('whitelist'), ['protected.test']);
        assert.deepEqual(getGlobalAppSettings().whitelist, ['protected.test']);
        assert.deepEqual(local.globalLists.blacklist, [optionsFirst ? 'updated' : 'current']);
        assert.deepEqual(local.globalLists.scheduledRefreshes, []);
        assert.deepEqual(sync.globalSettings, { theme: 'dark' });
    });
}

await check('a stale migration cannot overwrite either half of a concurrent save', async () => {
    delete local.globalLists;
    sync.globalSettings = { whitelist: ['legacy'], theme: 'dark' };
    const newLists = { scheduledRefreshes: [{ enabled: true, url: 'current.example', interval: 60 }] };
    beforeLocalRead = async () => {
        local.globalLists = newLists;
        sync.globalSettings = { theme: 'light' };
        await chrome.storage.onChanged.fire({ globalLists: { newValue: newLists } }, 'local');
        await chrome.storage.onChanged.fire({ globalSettings: { newValue: sync.globalSettings } }, 'sync');
    };
    await loadGlobalSettings();
    beforeLocalRead = null;
    await loadGlobalSettings();
    assert.deepEqual(local.globalLists, newLists);
    assert.deepEqual(getGlobalAppSettings().scheduledRefreshes, newLists.scheduledRefreshes);
    assert.equal(getGlobalAppSettings().theme, 'light');
});

await check('a preference save during migration survives the final sync cleanup', async () => {
    delete local.globalLists;
    sync.globalSettings = { whitelist: ['legacy'], theme: 'dark' };
    const set = chrome.storage.local.set;
    chrome.storage.local.set = async data => {
        await set(data);
        sync.globalSettings = { theme: 'light' };
        await chrome.storage.onChanged.fire({ globalSettings: { newValue: sync.globalSettings } }, 'sync');
    };
    try {
        await loadGlobalSettings();
        await loadGlobalSettings();
        assert.deepEqual(local.globalLists, { whitelist: ['legacy'] });
        assert.equal(sync.globalSettings.theme, 'light');
        assert.equal(getGlobalAppSettings().theme, 'light');
    } finally {
        chrome.storage.local.set = set;
    }
});

await check('an options load can display legacy rules without racing the worker migration', async () => {
    const options = await import('../settings/settings.global.js');
    globalThis.document = { body: { classList: { toggle() {} } } };
    delete local.globalLists;
    sync.globalSettings = { blacklist: ['protected'], theme: 'dark' };
    await options.loadGlobalSettings();
    assert.deepEqual(options.getGlobalSettings().blacklist, ['protected']);
    assert.equal(local.globalLists, undefined);
    assert.deepEqual(sync.globalSettings.blacklist, ['protected']);
});

console.error = reportError;
console.log(`Worker settings: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
