/** Fault injection and matching boundaries for the browser-session transfer. */
import assert from 'node:assert/strict';
import { tabs, alarms, local, sync } from './fixtures/worker.mjs';
import { tabAlarmName } from '../background/constants.js';
import { loadGlobalSettings } from '../background/settings.js';
import { timerIdentity } from '../background/timerSession.js';

const storage = chrome.storage.local;
const { get, set, remove } = storage;
const url = 'https://restore.example/account?mode=1#notes';
let passed = 0;
let failed = 0;
let reads = 0;
let session;
let workerNumber = 0;

/** Start a fresh worker without resetting persistent storage. */
async function worker() {
    return (await import('../background/timerSession.js?worker=' + (++workerNumber))).ensureTimerSession;
}

function tab(id, index, page = url, windowId = 1) {
    return { id, url: page, index, windowId };
}

async function save(id, index, page = url, paused = false) {
    const restore = await timerIdentity(tab(id, index, page));
    local['tab_' + id] = { isActive: true, isPaused: paused, interval: 60, restore, alarmName: tabAlarmName(id) };
    if (!paused) alarms.set(tabAlarmName(id), { name: tabAlarmName(id) });
}

async function check(label, run) {
    tabs.clear();
    alarms.clear();
    for (const key of Object.keys(local)) if (key.startsWith('tab_')) delete local[key];
    sync.globalSettings.autoRestoreTimers = true;
    storage.get = get;
    storage.set = set;
    storage.remove = remove;
    storage.getKeys = async () => { reads++; return Object.keys(local); };
    session = {};
    chrome.storage.session = {
        async get() { return structuredClone(session); },
        async set(items) { Object.assign(session, items); },
        async remove(key) { delete session[key]; }
    };
    try {
        await loadGlobalSettings();
        await run();
        passed++;
        console.log('PASS', label);
    } catch (error) {
        failed++;
        console.error('FAIL', label, error.message);
    }
}

await check('a failed destination write can retry without losing the source', async () => {
    await save(1, 0);
    tabs.set(2, tab(2, 0));
    const prepare = await worker();
    storage.set = async items => {
        if (items.tab_2) throw new Error('test write failure');
        return set(items);
    };
    await assert.rejects(prepare(), /test write failure/);
    assert.ok(local.tab_1.isActive && !local.tab_2);
    assert.deepEqual(session, {});
    storage.set = set;
    await prepare();
    assert.ok(local.tab_2.isActive && !local.tab_1);
});

await check('cleanup retry cannot clone a moved timer to a duplicate URL', async () => {
    await save(1, 0);
    tabs.set(2, tab(2, 0));
    tabs.set(3, tab(3, 1));
    const prepare = await worker();
    storage.remove = async () => { throw new Error('test cleanup failure'); };
    await assert.rejects(prepare(), /test cleanup failure/);
    assert.ok(local.tab_2.isActive && !local.tab_3);
    storage.remove = remove;
    await prepare();
    assert.ok(local.tab_2.isActive && !local.tab_1 && !local.tab_3);
});

await check('current tab ids may swap and old countdowns must not overwrite the new ones', async () => {
    await save(1, 0, url);
    await save(2, 1, url + '-b', true);
    local.tab_2.remainingTimeOnPause = 17;
    local.tab_1_remainingTime = 3;
    local.tab_2_remainingTime = 17;
    local.tab_1_lastArmed = Date.now();
    tabs.set(2, tab(2, 0));
    tabs.set(1, tab(1, 1, url + '-b'));
    await (await worker())();
    assert.equal(local.tab_1.isPaused, true);
    assert.equal(local.tab_2.isPaused, false);
    assert.equal(local.tab_1_remainingTime, 17);
    assert.equal(local.tab_2_remainingTime, 60);
    assert.equal(local.tab_1_lastArmed, undefined);
    assert.equal(alarms.size, 0);
});

await check('ambiguous positions across windows and changed fragments never match', async () => {
    await save(1, 1);
    await save(2, 2, url + '-other');
    tabs.set(3, tab(3, 1));
    tabs.set(4, tab(4, 1, url, 2));
    tabs.set(5, tab(5, 2, url + '-third'));
    await (await worker())();
    assert.ok(!local.tab_3 && !local.tab_4 && !local.tab_5);
    assert.equal(alarms.size, 0);
});

await check('a reused id with idle preferences cannot block an active exact match', async () => {
    await save(1, 0, url, true);
    local.tab_1.remainingTimeOnPause = 22;
    local.tab_2 = { isActive: false, jitterMode: 'off' };
    local.tab_2_recovery = { count: 1 };
    local.tab_3 = { isActive: false, refreshMode: 'hard' };
    tabs.set(2, tab(2, 0));
    tabs.set(3, tab(3, 1, url + '-elsewhere'));
    await (await worker())();
    assert.ok(local.tab_2.isActive && local.tab_2.isPaused);
    assert.equal(local.tab_2_remainingTime, 22);
    assert.equal(local.tab_2_recovery, undefined);
    assert.equal(local.tab_1, undefined);
    assert.equal(local.tab_3.refreshMode, 'hard');
});

await check('a reused id among duplicate addresses does not override tab position', async () => {
    await save(1, 0, url, true);
    await save(2, 1);
    tabs.set(3, tab(3, 0));
    tabs.set(1, tab(1, 1));
    const startup = await import('../background/timerSession.js?duplicate-id');
    startup.noteBrowserStartup();
    await startup.ensureTimerSession();
    assert.equal(local.tab_3.isPaused, true);
    assert.equal(local.tab_1.isPaused, false);
    assert.ok(!local.tab_2);
});

/** Add a tab after Chrome has taken its first snapshot, before startup finishes. */
async function restoreWithLateTab(late) {
    const { query } = chrome.tabs;
    const initial = Promise.withResolvers();
    chrome.tabs.query = async params => {
        const snapshot = await query(params);
        initial.resolve();
        return snapshot;
    };
    try {
        const prepare = await worker();
        const ready = prepare();
        await initial.promise;
        await new Promise(resolve => setImmediate(resolve));
        tabs.set(late.id, late);
        await chrome.tabs.onCreated.fire(late);
        await ready;
        return prepare;
    } finally {
        chrome.tabs.query = query;
    }
}

await check('a late startup batch participates before cleanup, subsequent visits do not', async () => {
    await save(1, 0, url, true);
    await save(2, 1, url + '-absent');
    tabs.set(3, tab(3, 0, url + '-different'));
    const prepare = await restoreWithLateTab(tab(4, 1));
    assert.ok(local.tab_4?.isPaused);
    tabs.set(5, tab(5, 2, url + '-absent'));
    await chrome.tabs.onCreated.fire(tabs.get(5));
    await prepare();
    assert.ok(!local.tab_5 && !local.tab_2);
});

await check('a late duplicate can disambiguate a seemingly complete first match', async () => {
    await save(1, 1, url, true);
    tabs.set(2, tab(2, 0));
    await restoreWithLateTab(tab(3, 1));
    assert.ok(local.tab_3?.isPaused && !local.tab_2);
});

await check('disabling auto-restore leaves scheduled pauses but drops manual timers', async () => {
    await save(1, 0);
    await save(2, 1, url + '-rule', true);
    local.tab_2.isScheduled = true;
    await save(5, 2, url + '-same');
    await save(6, 3, url + '-paused', true);
    sync.globalSettings.autoRestoreTimers = false;
    await loadGlobalSettings();
    tabs.set(3, tab(3, 0));
    tabs.set(4, tab(4, 1, url + '-rule'));
    tabs.set(5, tab(5, 2, url + '-same'));
    tabs.set(6, tab(6, 3, url + '-paused'));
    await (await worker())();
    assert.ok(!local.tab_3 && !local.tab_1);
    assert.ok(local.tab_4.isPaused && local.tab_4.isScheduled);
    assert.ok(!local.tab_5 && !local.tab_6 && !alarms.has(tabAlarmName(5)));
});

await check('a reused id without a usable identity cannot restore a timer', async () => {
    local.tab_1 = { isActive: true, interval: 60, restore: null };
    local.tab_2 = { isActive: true, interval: 45 };
    tabs.set(1, { ...tab(1, 0), incognito: true });
    tabs.set(2, tab(2, 1));
    await (await worker())();
    assert.ok(!local.tab_1 && !local.tab_2);
});

await check('an in-place version upgrade can backfill a live legacy timer', async () => {
    local.tab_1 = { isActive: true, isPaused: true, interval: 60 };
    tabs.set(1, tab(1, 0));
    const upgrade = await import('../background/timerSession.js?upgrade');
    upgrade.noteExtensionUpgrade();
    await upgrade.ensureTimerSession();
    assert.ok(local.tab_1.isActive && local.tab_1.isPaused);
});

await check('an upgrade during a browser restart cannot claim a legacy id', async () => {
    local.tab_1 = { isActive: true, isPaused: false, interval: 60 };
    tabs.set(1, tab(1, 0));
    const startup = await import('../background/timerSession.js?upgrade-at-startup');
    startup.noteBrowserStartup();
    startup.noteExtensionUpgrade();
    await startup.ensureTimerSession();
    assert.ok(!local.tab_1);
});

await check('one scan per browser session, no history reads or later transfer on worker wake', async () => {
    await save(1, 0);
    tabs.set(2, tab(2, 0));
    const before = reads;
    storage.get = async keys => {
        assert.deepEqual(keys, ['tab_1']);
        return get(keys);
    };
    const prepare = await worker();
    await Promise.all([prepare(), prepare(), prepare()]);
    assert.equal(reads, before + 1);
    tabs.clear();
    tabs.set(3, tab(3, 0));
    await (await worker())();
    assert.equal(reads, before + 1);
    assert.ok(!local.tab_3);
});

await check('older storage APIs and unrelated keys are preserved', async () => {
    delete storage.getKeys;
    local.statistics = { existing: true };
    local.tab_1_custom = 'untouched';
    await save(1, 0);
    tabs.set(2, tab(2, 0));
    await (await worker())();
    assert.ok(local.tab_2.isActive && !local.tab_1);
    assert.equal(local.tab_1_custom, 'untouched');
    assert.deepEqual(local.statistics, { existing: true });
});

console.log(`Session retries: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
