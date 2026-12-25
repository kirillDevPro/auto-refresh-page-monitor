/**
 * "Today" on the Statistics page follows the user's calendar day, like the Activity Log filter.
 * Run: node tests/test_statistics_local_day.mjs
 */
process.env.TZ = 'America/Los_Angeles';
import assert from 'node:assert/strict';
import { Element, elements, local } from './fixtures/options.mjs';
import { statisticsCollector } from '../background/statisticsCollector.js';
import { initializeStatisticsUI } from '../settings/settings.statistics.js';

const RealDate = Date;
let now;
globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
};
chrome.storage.local.getBytesInUse = async () => 0;
chrome.storage.onChanged = { addListener() {} };
chrome.i18n.getMessage = key => (key === 'stat_today' ? '+{count} today' : key);
chrome.runtime.sendMessage = async () => ({ statistics: await statisticsCollector.getStatistics() });

for (const id of ['refreshes-change', 'tab-statistics']) elements.set(id, new Element());
elements.get('tab-statistics').classList.contains = name => name === 'active';
document.querySelector = () => new Element();
document.addEventListener = () => {};

// Dec 23, 15:30 in Los Angeles (UTC-8) is 23:30 UTC. One hour later it is still
// Dec 23 for the user, but already Dec 24 in UTC. Both refreshes happened today.
now = RealDate.UTC(2026, 11, 23, 23, 30);
await statisticsCollector.recordRefresh(1, 'https://day.example/', 60);
now = RealDate.UTC(2026, 11, 24, 0, 30);
await statisticsCollector.recordRefresh(1, 'https://day.example/', 60);
assert.equal(new Date().getHours(), 16, 'the test runs in Los Angeles time');

initializeStatisticsUI();
await new Promise(resolve => setImmediate(resolve));
await new Promise(resolve => setImmediate(resolve));
assert.equal(elements.get('refreshes-change').textContent, '+2 today');

// The last day started 16.5 hours ago, so it is inside a one-day period.
assert.equal((await statisticsCollector.getStatisticsByPeriod(1)).general.totalRefreshes, 2);

// 90 days before Dec 23 is Sep 24. That day is kept, the day before it is not.
local.statistics.daily['2026-09-24'] = { refreshes: 1 };
local.statistics.daily['2026-09-23'] = { refreshes: 1 };
await statisticsCollector.recordRefresh(1, 'https://day.example/', 60);
assert.deepEqual(Object.keys(local.statistics.daily).sort(), ['2026-09-24', '2026-12-23']);

console.log('PASS daily statistics follow the local calendar day');
