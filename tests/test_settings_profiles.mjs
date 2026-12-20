/** Exercise file input, validation, recovery permissions and save feedback together. */
import assert from 'node:assert/strict';
import { Element, reset, local, sync, writes, messages, notices } from './fixtures/options.mjs';
import { getGlobalSettings, loadGlobalSettings } from '../settings/settings.global.js';
import { setupProfileHandlers } from '../settings/settings.profiles.js';
import { MAX_SCHEDULES } from '../settings/settings.scheduledRefreshes.js';
import { getCurrentLanguage } from '../settings/chromeI18n.js';
import { setupUrlRulesHandlers } from '../settings/settings.urlRules.js';
import { isValidSchedulePattern } from '../settings/scheduleUtils.js';
import { matchesSchedulePattern, readSchedulePattern } from '../shared/schedulePattern.js';

const fileInput = new Element();
const rule = { id: '1', url: 'old.test/path*', interval: 60, enabled: true, recoverMode: 'on' };
let read;
let renders;
let permissionChecks;
let granted;
let passed = 0;
let failed = 0;
const report = console.error;
console.error = () => {};
chrome.permissions.contains = async () => { permissionChecks++; return granted; };
globalThis.FileReader = class {
    readAsText(file) {
        read = file.failed ? this.onerror?.() : this.onload({ target: { result: file.text } });
    }
};
setupProfileHandlers(null, new Element(), fileInput, async () => {
    renders++;
    await loadGlobalSettings();
});

/** Import through the same file-change listener as the options page. */
async function upload(data, failed = false) {
    fileInput.value = 'profile.json';
    const file = { text: JSON.stringify(data), failed };
    await fileInput.change({ target: { files: [file] } });
    await read;
    assert.equal(fileInput.value, '');
}

/** Seed a user whose recovery preference synced from another device. */
async function check(label, run) {
    reset();
    renders = permissionChecks = 0;
    granted = false;
    local.globalLists.scheduledRefreshes = [structuredClone(rule)];
    await loadGlobalSettings();
    try {
        await run();
        passed++;
    } catch (error) {
        failed++;
        report('FAIL', label, error.message);
    }
}

for (const [key, value] of Object.entries({
    theme: 'light', autoRestoreTimers: false, bypassCacheOnRefresh: true,
    intervalJitterPercent: 35, intervalJitterEnabled: false, pauseWhileActiveEnabled: false,
    defaultSoundEnabled: true, language: null
})) {
    await check('partial import ' + key, async () => {
        await upload({ [key]: value });
        assert.equal(sync.globalSettings[key], value);
        assert.equal(sync.globalSettings.autoRecoverEnabled, true);
        assert.equal(local.globalLists.scheduledRefreshes[0].recoverMode, 'on');
        assert.equal(permissionChecks, 0);
        assert.equal(renders, 1);
        assert.ok(notices.some(s => s.includes('profile_imported')));
    });
}

for (const url of ['*', 'http*', 'https*', 'http://*', 'https://*']) {
    await check('round trip a legacy URL prefix ' + url, async () => {
        const existing = { ...rule, url, recoverMode: 'default' };
        local.globalLists.scheduledRefreshes = [existing];
        await loadGlobalSettings();
        const exported = getGlobalSettings();
        local.globalLists.scheduledRefreshes = [];
        await loadGlobalSettings();
        granted = true;
        await upload(exported);
        assert.deepEqual(local.globalLists.scheduledRefreshes, [existing]);
        assert.ok(notices.some(s => s.includes('profile_imported')));
        assert.equal(isValidSchedulePattern(url), false, 'new editor input still requires a host');
        const restored = readSchedulePattern(local.globalLists.scheduledRefreshes[0].url);
        for (const target of ['http://example.test/', 'https://example.test/']) {
            assert.equal(matchesSchedulePattern(target, restored), target.startsWith(url.slice(0, -1)));
        }
    });
}

const invalidRules = [
    null, { ...rule, id: '' }, { ...rule, url: 'bad input' }, { ...rule, url: 2 },
    { ...rule, url: 'bad input*' }, { ...rule, url: 'ftp://*' }, { ...rule, url: 'not-a-web-prefix*' },
    { ...rule, url: '*', interval: 0 }, { ...rule, url: 'http*', enabled: 1 },
    { ...rule, enabled: 'false' }, { ...rule, interval: 29 }, { ...rule, interval: 86401 },
    { ...rule, interval: 30.5 }, { ...rule, interval: '60' }, { ...rule, jitterMode: 'yes' },
    { ...rule, recoverMode: false }, { ...rule, refreshMode: 'forced' }, { ...rule, jitterPercent: 101 }
];
const invalid = [
    null, [], {}, { other: true }, { theme: 'purple' }, { language: 'bad' }, { language: {} },
    { autoRecoverEnabled: 1 }, { autoRestoreTimers: [] }, { intervalJitterPercent: -10 },
    { theme: 'light', blacklist: [null] }, { whitelist: 'abc' }, { whitelist: ['['] },
    { scheduledRefreshes: {} }, { scheduledRefreshes: [rule, { ...rule, url: 'new.test' }] },
    { scheduledRefreshes: Array.from({length: MAX_SCHEDULES + 1}, (_, i) =>
        ({ ...rule, id: String(i), url: 'example.test/' + i })) },
    ...invalidRules.map(item => ({ theme: 'light', scheduledRefreshes: [item] }))
];
for (const [index, value] of invalid.entries()) {
    await check('reject malformed profile ' + index, async () => {
        const before = getGlobalSettings();
        await upload(value);
        assert.equal(writes.length, 0);
        assert.equal(messages.length, 0);
        assert.equal(renders, 0);
        assert.equal(permissionChecks, 0);
        assert.deepEqual(getGlobalSettings(), before);
        assert.ok(notices.some(s => s.includes('profile_invalid')));
    });
}
for (const allowed of [true, false]) {
    await check('round trip a full exported profile, permission=' + allowed, async () => {
        granted = allowed;
        const exported = getGlobalSettings();
        await upload({ ...exported, extra: 123 });
        assert.equal(sync.globalSettings.autoRecoverEnabled, allowed);
        assert.equal(local.globalLists.scheduledRefreshes[0].recoverMode, allowed ? 'on' : 'off');
        assert.equal(permissionChecks, 1);
        assert.equal(notices.some(s => s.includes('recover_permission_denied')), !allowed);
        assert.ok(!('extra' in getGlobalSettings()));
        if (allowed) assert.deepEqual(getGlobalSettings(), exported);
    });
}
await check('a malformed language from an earlier import does not lock the page', async () => {
    sync.globalSettings.language = {};
    await loadGlobalSettings(null, null, null, null, null, null, null, null, new Element());
    assert.equal(document.documentElement.lang, 'en');
    assert.equal(getGlobalSettings('language'), null);
});
await check('a malformed URL expression cannot poison the next exported profile', async () => {
    const button = new Element();
    const allow = new Element();
    const deny = new Element();
    allow.focus = () => { document.activeElement = allow; };
    allow.value = 'valid.test\n[';
    deny.value = 'also.test';
    setupUrlRulesHandlers(button, allow, deny);
    await button.click();
    assert.equal(writes.length, 0);
    assert.ok(notices.some(s => s.includes('invalid_url_pattern')));
    assert.equal(document.activeElement, allow);
    assert.equal(allow.value, 'valid.test\n[');
});
for (const [ui, code] of [['pt-PT', 'pt_PT'], ['zh-CN', 'zh_CN'], ['de-DE', 'de'], ['xx-YY', 'en']]) {
    await check('browser locale ' + ui, () => {
        chrome.i18n.getUILanguage = () => ui;
        try {
            assert.equal(getCurrentLanguage(), code);
        } finally {
            chrome.i18n.getUILanguage = () => 'en-US';
        }
    });
}
await check('an unreadable file reports an import error', async () => {
    await upload({}, true);
    assert.ok(notices.some(s => s.includes('profile_import_error')));
    assert.equal(writes.length, 0);
});
await check('a failed write does not announce a successful import', async () => {
    chrome.storage.sync.set = async () => { throw new Error('test quota'); };
    await upload({ theme: 'light', whitelist: ['new'] });
    assert.equal(renders, 0);
    assert.ok(!notices.some(s => s.includes('profile_imported')));
    assert.deepEqual(local.globalLists.whitelist, []);
    assert.equal(getGlobalSettings('theme'), 'dark');
});
console.error = report;
console.log(`Profiles: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
