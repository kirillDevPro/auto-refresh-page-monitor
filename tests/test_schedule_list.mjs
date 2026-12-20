/** Exercise the options list, including external changes and active searches. */
import assert from 'node:assert/strict';
import { Element, reset, local, elements } from './fixtures/options.mjs';
import { loadGlobalSettings } from '../settings/settings.global.js';
import { initializeScheduledRefreshesUI, refreshAfterMutation } from '../settings/settings.scheduledRefreshes.js';

reset();
const list = new Element();
const counter = new Element();
let info;
list.parentNode = { insertBefore(node) { info = node; } };
for (const id of ['schedules-pagination-container', 'schedules-pagination-info-text', 'schedules-pagination-pages',
    'schedules-pagination-next', 'schedules-pagination-last', 'schedules-search', 'clear-search']) {
    elements.set(id, new Element());
}
const search = elements.get('schedules-search');
const next = elements.get('schedules-pagination-next');
const pagination = elements.get('schedules-pagination-container');
chrome.i18n.getMessage = key => ({ search_results: '{count}/{total}', no_search_results: 'none {query}' }[key] || key);
const rules = (length, host = 'old.test') => Array.from({ length }, (_, i) =>
    ({ id: String(i), url: host + '/' + i, interval: 60, enabled: true }));
const visible = () => list.children.map(node => node.dataset.id).filter(Boolean);
const firstUrl = () => list.children[0]?.children[0]?.children[0]?.title;
const filter = value => { search.value = value; search.input({ target: search }); };
const reload = async data => {
    local.globalLists.scheduledRefreshes = data;
    await loadGlobalSettings(null, null, null, null, null, null, refreshAfterMutation);
};
let passed = 0;
let failed = 0;
async function check(label, run) {
    try {
        await run();
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    }
}

local.globalLists.scheduledRefreshes = rules(11);
await loadGlobalSettings();
initializeScheduledRefreshesUI({scheduledListUl: list, schedulesCountElement: counter});
await check('an external replacement clamps the last page', async () => {
    assert.equal(firstUrl(), 'old.test/10');
    next.click();
    assert.deepEqual(visible(), ['0']);
    await reload(rules(1, 'new.test'));
    assert.equal(firstUrl(), 'new.test/0');
    assert.equal(pagination.style.display, 'none');
});
await check('search cannot retain actionable rows with reused ids', async () => {
    await reload(rules(11));
    filter('OLD.test');
    assert.equal(info.textContent, '11/11');
    next.click();
    await reload(rules(1, 'new.test'));
    assert.deepEqual(visible(), []);
    assert.equal(info.textContent, 'none OLD.test');
    assert.equal(counter.textContent, '(1/300)');
    await reload([...rules(1), ...rules(2, 'new.test').map(r => ({...r, id: 'a' + r.id}))]);
    assert.deepEqual(visible(), ['0']);
    assert.equal(info.textContent, '1/3');
    assert.equal(counter.textContent, '(3/300)');
});
await check('search text is literal even with replacement tokens', async () => {
    filter('$&');
    assert.equal(list.children[0].textContent, 'none $&');
    assert.equal(info.textContent, 'none $&');
    elements.get('clear-search').click();
    assert.deepEqual(visible(), ['a1', 'a0', '0']);
    assert.equal(info.style.display, 'none');
});
await check('count and thresholds update synchronously without a timer', async () => {
    filter('');
    for (const n of [0, 224, 225, 269, 270, 300, 11]) {
        await reload(rules(n));
        assert.equal(counter.textContent, '(' + n + '/300)');
        assert.equal(counter.classes.has('warning'), n >= 225 && n < 270);
        assert.equal(counter.classes.has('danger'), n >= 270);
    }
});
await check('a list change from another page cannot leave a stale toggle', async () => {
    await reload(rules(1, 'current.test'));
    const toggle = list.children[0].children[1].children[0];
    await toggle.click();
    assert.equal(local.globalLists.scheduledRefreshes[0].enabled, false);
    assert.equal(firstUrl(), 'current.test/0');
});
console.log(`Schedule list: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
