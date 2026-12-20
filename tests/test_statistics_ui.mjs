/** Regression coverage for live statistics, cross-window reset and JSON download. */
import assert from 'node:assert/strict';
import { Element, elements, notices } from './fixtures/options.mjs';
import { initializeStatisticsUI } from '../settings/settings.statistics.js';

for (const id of ['total-refreshes', 'unique-urls', 'storage-usage-text', 'urls-table-body',
    'pagination-next', 'pagination-container', 'export-statistics', 'tab-statistics']) {
    elements.set(id, new Element());
}
const get = id => elements.get(id);
const table = get('urls-table-body');
const total = get('total-refreshes');
const link = new Element();
get('tab-statistics').classList.contains = name => name === 'active';
document.querySelector = selector => selector.includes('tab-statistics') ? link : null;
document.querySelectorAll = selector => selector === '.stat-value' ? [total] : [];
document.addEventListener = (name, handler) => { document[name] = handler; };
document.body.removeChild = () => {};
const downloads = [];
document.createElement = tag => {
    const node = new Element();
    if (tag === 'a') node.click = () => downloads.push(node.href);
    return node;
};
URL.createObjectURL = blob => blob;
URL.revokeObjectURL = () => {};
let changed;
chrome.storage.onChanged = { addListener(fn) { changed = fn; } };
const flush = () => new Promise(resolve => setImmediate(resolve));

/** A worker snapshot including its computed storage counters. */
function snapshot(n) {
    return {
        general: { totalRefreshes: n, storageBytesUsed: n * 100, storageQuotaBytes: 10000 },
        daily: {},
        urls: Object.fromEntries(Array.from({ length: n }, (_, i) =>
            ['https://private.example/' + i, { totalRefreshes: 1 }]))
    };
}

let stored = snapshot(11);
let blockNext;
let reads = 0;
chrome.runtime.sendMessage = async request => {
    assert.deepEqual(request, { action: 'getStatistics', period: 'all' });
    reads++;
    const response = { statistics: structuredClone(stored) };
    const pending = blockNext;
    blockNext = null;
    if (pending) await pending.promise;
    return response;
};

/** Deliver the same change a second options page would receive. */
function update(n) {
    stored = snapshot(n);
    changed({ statistics: { newValue: stored } }, 'local');
}

initializeStatisticsUI();
await flush();
assert.equal(total.textContent, '11');
assert.equal(table.children.length, 10);
get('pagination-next').click();
assert.match(table.children[0].innerHTML, /private.example\/10/);
assert.equal(typeof changed, 'function', 'listen for updates from other tabs');
const initialReads = reads;
changed({ statistics: {} }, 'sync');
changed({ activityLogs: {} }, 'local');
await flush();
assert.equal(reads, initialReads);

update(1);
await flush();
assert.equal(total.textContent, '1');
assert.match(table.children[0].innerHTML, /private.example\/0/, 'shrink clamps the page');
assert.equal(get('pagination-container').style.display, 'none');
assert.match(get('storage-usage-text').textContent, /100 Bytes/);

// A queued worker response must lose to a newer reset, including during export.
const stale = blockNext = Promise.withResolvers();
const downloading = get('export-statistics').click();
update(0);
stale.resolve();
await downloading;
assert.equal(total.textContent, '0');
assert.equal(get('unique-urls').textContent, '0');
assert.doesNotMatch(table.children[0].innerHTML, /private.example/);
assert.equal(downloads.length, 1);
const cleared = JSON.parse(await downloads[0].text());
assert.deepEqual(cleared.statistics, snapshot(0));
assert.doesNotMatch(JSON.stringify(cleared), /private.example/);

// Even without a change event, exporting must query current data.
stored = snapshot(2);
await get('export-statistics').click();
assert.deepEqual(JSON.parse(await downloads[1].text()).statistics, stored);
assert.equal(total.textContent, '2');
document.hidden = true;
const beforeHidden = reads;
update(3);
update(4);
await flush();
assert.equal(reads, beforeHidden, 'do not read full history in a hidden page');
document.hidden = false;
document.visibilitychange();
await flush();
assert.equal(total.textContent, '4');
stored = snapshot(5);
link.click();
await flush();
assert.equal(total.textContent, '5');

// A failed read must never export previously displayed URLs.
const log = console.error;
const send = chrome.runtime.sendMessage;
const timer = globalThis.setTimeout;
console.error = () => {};
try {
    stored = null;
    await get('export-statistics').click();
    assert.equal(downloads.length, 2);
    update(1);
    await flush();
    assert.equal(total.textContent, '1');
    let attempts = 0;
    globalThis.setTimeout = cb => cb();
    chrome.runtime.sendMessage = async () => {
        attempts++;
        throw new Error('Service worker unavailable');
    };
    await get('export-statistics').click();
    assert.equal(attempts, 4);
} finally {
    console.error = log;
    chrome.runtime.sendMessage = send;
    globalThis.setTimeout = timer;
}
assert.equal(downloads.length, 2);
assert.match(notices.at(-1), /stat_export_error/);
assert.equal(total.textContent, 'stat_error');
assert.equal(table.children.length, 0);
update(1);
await flush();
assert.equal(total.textContent, '1', 'recover after the next valid storage write');

// A stream of increments cannot starve the download or keep reading when hidden.
const exporting = blockNext = Promise.withResolvers();
const underLoad = get('export-statistics').click();
const followUp = blockNext = Promise.withResolvers();
const beforeBurst = reads;
for (let n = 2; n <= 11; n++) update(n);
exporting.resolve();
await flush();
assert.equal(downloads.length, 3, 'a successful post-click read can finish before the next update');
await underLoad;
assert.equal(reads, beforeBurst + 1, 'coalesce increments into one follow-up read');
document.hidden = true;
update(12);
followUp.resolve();
await flush();
assert.equal(reads, beforeBurst + 1, 'a hidden page must stop following writes');
document.hidden = false;
document.visibilitychange();
await flush();
assert.equal(total.textContent, '12');
console.log('Statistics UI: 8 passed, 0 failed');
