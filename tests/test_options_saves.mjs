/** Real settings handlers under failed and overlapping hybrid storage operations. */
import assert from 'node:assert/strict';
import { Element, reset, local, sync, writes, messages, notices } from './fixtures/options.mjs';
import { setupUrlRulesHandlers } from '../settings/settings.urlRules.js';
import { loadGlobalSettings, setupGeneralSettingsHandlers, getGlobalSettings, saveAndApplyGlobalSettings, saveScheduledRefreshes } from '../settings/settings.global.js';

const urlButton = new Element();
const allow = new Element();
const deny = new Element();
const sound = new Element();
const restore = new Element();
setupUrlRulesHandlers(urlButton, allow, deny);
setupGeneralSettingsHandlers(null, sound, restore);
const settle = () => new Promise(resolve => setImmediate(resolve));
const fail = async () => { throw new Error('test storage failure'); };
let passed = 0;
let failed = 0;
const report = console.error;
console.error = () => {};

/** Test each handler with the same original values. */
async function check(label, run) {
    reset();
    allow.value = deny.value = allow.defaultValue = deny.defaultValue = '';
    await loadGlobalSettings(null, sound, restore, null, allow, deny);
    try {
        await run();
        await settle();
        passed++;
        console.log('PASS', label);
    } catch (error) {
        failed++;
        report('FAIL', label, error.message);
    }
}

await check('a failed URL list save cannot delete the only legacy copy', async () => {
    delete local.globalLists;
    sync.globalSettings.blacklist = ['protected'];
    await loadGlobalSettings();
    chrome.storage.local.set = fail;
    deny.value = 'new';
    await urlButton.click();
    await settle();
    assert.deepEqual(sync.globalSettings.blacklist, ['protected']);
    assert.deepEqual(getGlobalSettings('blacklist'), ['protected']);
    assert.equal(messages.length, 0);
    assert.ok(notices.some(s => s.includes('settings_save_error')));
    assert.ok(!notices.some(s => s.includes('url_rules_saved')));
    assert.equal(deny.value, 'new');
});

await check('URL list writes skip sync and show success only after persistence', async () => {
    const gate = Promise.withResolvers();
    const write = chrome.storage.local.set;
    chrome.storage.local.set = async data => { await gate.promise; await write(data); };
    allow.value = '  allow  \n\n';
    deny.value = '  new\nother  ';
    const saved = urlButton.click();
    await settle();
    const announced = notices.length;
    gate.resolve();
    await saved;
    await settle();
    assert.equal(announced, 0);
    assert.deepEqual(writes, ['local']);
    assert.deepEqual(local.globalLists.blacklist, ['new', 'other']);
    assert.deepEqual(local.globalLists.whitelist, ['allow']);
    assert.equal(allow.value, 'allow');
    assert.equal(deny.value, 'new\nother');
    assert.ok(notices.at(-1).includes('url_rules_saved'));
});

await check('general preferences leave large lists alone and preserve concurrent settings', async () => {
    sync.globalSettings.theme = 'light';
    local.globalLists.blacklist = ['another tab'];
    sound.checked = true;
    await sound.change();
    await settle();
    assert.deepEqual(writes, ['sync']);
    assert.equal(sync.globalSettings.theme, 'light');
    assert.equal(sync.globalSettings.defaultSoundEnabled, true);
    assert.deepEqual(local.globalLists.blacklist, ['another tab']);
});

await check('a failed general toggle reverts without leaking into later saves', async () => {
    const write = chrome.storage.sync.set;
    chrome.storage.sync.set = fail;
    restore.checked = false;
    await restore.change();
    await settle();
    assert.equal(restore.checked, true);
    assert.equal(getGlobalSettings('autoRestoreTimers'), true);
    chrome.storage.sync.set = write;
    sound.checked = true;
    await sound.change();
    await settle();
    assert.equal(sync.globalSettings.autoRestoreTimers, true);
});

await check('two quick edits stay ordered across a storage reload', async () => {
    const gate = Promise.withResolvers();
    const write = chrome.storage.sync.set;
    let calls = 0;
    chrome.storage.sync.set = async data => {
        if (++calls === 1) await gate.promise;
        await write(data);
    };
    sound.checked = true;
    const first = sound.change();
    await settle();
    const reload = loadGlobalSettings(null, sound, restore);
    restore.checked = false;
    const second = restore.change();
    await settle();
    const concurrent = calls;
    gate.resolve();
    await Promise.all([first, second, reload]);
    await settle();
    assert.equal(concurrent, 1);
    assert.equal(sync.globalSettings.defaultSoundEnabled, true);
    assert.equal(sync.globalSettings.autoRestoreTimers, false);
    assert.equal(getGlobalSettings().autoRestoreTimers, false);
    assert.equal(restore.checked, false);
});

await check('a mixed save migrates missing fields before freeing sync quota', async () => {
    local.globalLists = { scheduledRefreshes: [] };
    sync.globalSettings.blacklist = ['private[.]example'];
    sync.globalSettings.scheduledRefreshes = [{ id: 'old', url: 'old.test' }];
    assert.ok(await saveAndApplyGlobalSettings({ theme: 'light', whitelist: ['example'] }));
    assert.deepEqual(local.globalLists, {
        scheduledRefreshes: [], whitelist: ['example'], blacklist: ['private[.]example']
    });
    assert.equal(sync.globalSettings.blacklist, undefined);
});

await check('a mixed save rolls back local lists if the sync write fails', async () => {
    chrome.storage.sync.set = fail;
    const result = await saveAndApplyGlobalSettings({ theme: 'light', blacklist: ['new'] });
    assert.equal(result, false);
    assert.deepEqual(local.globalLists.blacklist, ['old']);
    assert.equal(getGlobalSettings('theme'), 'dark');
    assert.equal(messages.length, 0);
});

await check('a rollback compares values independently of Chrome key ordering', async () => {
    chrome.storage.sync.set = async () => {
        const lists = local.globalLists;
        local.globalLists = {
            blacklist: lists.blacklist,
            scheduledRefreshes: lists.scheduledRefreshes.map(({url, id}) => ({ id, url })),
            whitelist: lists.whitelist
        };
        throw new Error('test sync quota');
    };
    const saved = await saveAndApplyGlobalSettings({ theme: 'auto', scheduledRefreshes: [{ url: 'test.test', id: '1' }] });
    assert.equal(saved, false);
    assert.deepEqual(local.globalLists.scheduledRefreshes, []);
});

await check('a rollback leaves a concurrent edit intact', async () => {
    chrome.storage.sync.set = async () => {
        local.globalLists.blacklist = ['newer'];
        throw new Error('test sync quota');
    };
    assert.equal(await saveAndApplyGlobalSettings({ theme: 'light', blacklist: ['new'] }), false);
    assert.deepEqual(local.globalLists.blacklist, ['newer']);
});

await check('a later schedule edit does not prevent rollback of a failed list import', async () => {
    const rule = { id: 'later', url: 'later.test', interval: 60, enabled: true };
    chrome.storage.sync.set = async () => {
        local.globalLists.scheduledRefreshes = [rule];
        throw new Error('test sync quota');
    };
    assert.equal(await saveAndApplyGlobalSettings({ theme: 'light', blacklist: ['new'] }), false);
    assert.deepEqual(local.globalLists.blacklist, ['old']);
    assert.deepEqual(local.globalLists.scheduledRefreshes, [rule]);
});

await check('editing one URL list cannot erase the other list from a newer save', async () => {
    local.globalLists.whitelist = ['elsewhere.test'];
    deny.value = 'deny.test';
    await urlButton.click();
    assert.deepEqual(local.globalLists.whitelist, ['elsewhere.test']);
    assert.deepEqual(local.globalLists.blacklist, ['deny.test']);
});

await check('a draft entered after a save survives its delayed reload', async () => {
    deny.value = 'first.test';
    const save = urlButton.click();
    deny.value += '\nsecond.test';
    await save;
    await loadGlobalSettings(null, sound, restore, null, allow, deny);
    assert.equal(deny.value, 'first.test\nsecond.test');
    assert.deepEqual(local.globalLists.blacklist, ['first.test']);
    await urlButton.click();
    assert.deepEqual(local.globalLists.blacklist, ['first.test', 'second.test']);
});

await check('corrupt entries cannot block edits to an otherwise valid rule', async () => {
    const rule = { id: 'valid', url: 'valid.test', interval: 60, enabled: true };
    local.globalLists.scheduledRefreshes = [null, rule];
    await loadGlobalSettings();
    const ok = await saveScheduledRefreshes(rules => rules.map(item =>
        item.id === rule.id ? { ...item, enabled: false } : item));
    assert.equal(ok, true);
    assert.deepEqual(getGlobalSettings('scheduledRefreshes'), [{ ...rule, enabled: false }]);
});

await check('a second Save can restore the value from before a pending write', async () => {
    const gate = Promise.withResolvers();
    const write = chrome.storage.local.set;
    chrome.storage.local.set = async data => { await gate.promise; await write(data); };
    deny.value = 'new';
    const first = urlButton.click();
    await settle();
    deny.value = 'old';
    const second = urlButton.click();
    gate.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(local.globalLists.blacklist, ['old']);
    assert.equal(deny.value, 'old');
});

await check('two independent pages cannot clobber each other during a list update', async () => {
    const other = await import('../settings/settings.global.js?other');
    let tail = Promise.resolve();
    const calls = new Set();
    const locks = { request(name, operation) {
        calls.add(name);
        const run = tail.then(operation);
        tail = run.catch(() => {});
        return run;
    } };
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
    try {
        await Promise.all([
            saveAndApplyGlobalSettings({ blacklist: ['page-A'] }),
            other.saveAndApplyGlobalSettings({ whitelist: ['page-B'] })
        ]);
        assert.deepEqual(local.globalLists.blacklist, ['page-A']);
        assert.deepEqual(local.globalLists.whitelist, ['page-B']);
        assert.equal(calls.size, 1);
    } finally {
        if (original) Object.defineProperty(globalThis, 'navigator', original);
        else delete globalThis.navigator;
    }
});

await check('a preference reload preserves a draft in the URL editor', async () => {
    deny.value = 'draft';
    sync.globalSettings.theme = 'light';
    await loadGlobalSettings(null, sound, restore, null, allow, deny);
    assert.equal(deny.value, 'draft');
});

await check('a local-only edit preserves missing-store legacy rules and concurrent list updates', async () => {
    delete local.globalLists;
    const rule = { id: 'legacy', url: 'old.test', interval: 60, enabled: true };
    sync.globalSettings.scheduledRefreshes = [rule];
    await loadGlobalSettings();
    deny.value = 'one';
    await urlButton.click();
    await settle();
    assert.deepEqual(local.globalLists.scheduledRefreshes, [rule]);
    local.globalLists.scheduledRefreshes[0].interval = 180;
    deny.value = 'two';
    await urlButton.click();
    await settle();
    assert.equal(local.globalLists.scheduledRefreshes[0].interval, 180);
});

console.error = report;
console.log(`Options saves: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
