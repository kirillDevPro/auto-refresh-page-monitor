/**
 * Exercise the real collector with snapshot-based storage, including read/write
 * failures, a reset during an in-flight write, and a burst of simultaneous tabs.
 * Run: node tests/test_statistics_collector.mjs
 */
import assert from 'node:assert/strict';

let stored;
let reads = 0;
let writes = 0;
let measurements = 0;
let failRead = false;
let failWrite = false;
let beforeWrite;
const local = {
    async get(key) {
        assert.equal(key, 'statistics');
        reads++;
        if (failRead) throw new Error('read unavailable');
        return { statistics: structuredClone(stored) };
    },
    async set({ statistics }) {
        writes++;
        if (failWrite) throw new Error('write unavailable');
        await beforeWrite?.();
        stored = structuredClone(statistics);
    },
    async getBytesInUse(key) {
        assert.equal(key, 'statistics');
        measurements++;
        return 1024;
    }
};
global.chrome = { storage: { local } };
const { statisticsCollector: collector } = await import('../background/statisticsCollector.js');
const { setupMessageHandler } = await import('../background/messageHandler.js');
let onMessage;
chrome.runtime = { onMessage: { addListener(listener) { onMessage = listener; } } };
setupMessageHandler({ statisticsCollector: collector });
assert.equal(reads, 0, 'waking the service worker should not deserialize history');
const url = 'https://stats.example/';
let passed = 0;
let failed = 0;

/** Run independent scenarios so the initial failing run reports every regression. */
async function check(name, run) {
    stored = collector.getDefaultStatistics();
    reads = writes = measurements = 0;
    failRead = failWrite = false;
    beforeWrite = null;
    const report = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    try {
        await run();
        assert.ok(errors.every(([, error]) => /^(read|write) unavailable$/.test(error?.message)));
        passed++;
        console.log('PASS', name);
    } catch (error) {
        failed++;
        report('FAIL', name, error.message, errors);
    } finally {
        console.error = report;
    }
}

await check('a failed storage read never replaces history with a default object', async () => {
    await collector.recordRefresh(1, url, 60);
    const snapshot = structuredClone(stored);
    failRead = true;
    await collector.recordRefresh(2, 'https://other.example/', 30);
    assert.deepEqual(stored, snapshot);
    await assert.rejects(collector.getStatistics(), /read unavailable/);
    failRead = false;
    await collector.recordRefresh(3, url, 30);
    assert.equal(stored.general.totalRefreshes, 2);
});

await check('reset is ordered after a blocked write and before subsequent refreshes', async () => {
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    beforeWrite = () => {
        beforeWrite = null;
        started.resolve();
        return resume.promise;
    };
    const first = collector.recordRefresh(1, url, 90);
    await started.promise;
    const reset = collector.resetStatistics();
    const next = collector.recordRefresh(2, url, 45);
    resume.resolve();
    await Promise.all([first, reset, next]);
    assert.deepEqual(stored.intervals, { 45: 1 });
    assert.equal(stored.general.totalRefreshes, 1);
});

await check('reset failure reaches the message handler and leaves the queue usable', async () => {
    failWrite = true;
    const response = await new Promise(resolve => onMessage({ action: 'resetStatistics' }, {}, resolve));
    assert.equal(response.status, 'error');
    failWrite = false;
    await collector.recordRefresh(1, url, 45);
    assert.equal(stored.general.totalRefreshes, 1);
});

await check('a delayed first read or reset cannot start the history after the event', async () => {
    stored = undefined;
    const now = Date.now;
    let time = now();
    Date.now = () => time;
    try {
        const first = collector.recordRefresh(1, url, 60);
        time += 20;
        await first;
        assert.equal(stored.general.extensionStartTime, stored.urls[url].firstSeen);
        assert.equal(stored.general.lastResetDate, stored.urls[url].firstSeen);
        const reset = collector.resetStatistics();
        const second = collector.recordRefresh(2, url, 45);
        time += 20;
        await Promise.all([reset, second]);
        assert.equal(stored.general.lastResetDate, stored.urls[url].firstSeen);
    } finally {
        Date.now = now;
    }
});

await check('100 concurrent events need one storage cycle and preserve all counters', async () => {
    const secondUrl = 'https://other.example/';
    const burst = Array.from({ length: 100 }, (_, i) =>
        collector.recordRefresh(i + 1, i < 80 ? url : secondUrl, i % 2 ? 60 : 90, i % 4 !== 0));
    await Promise.all(burst);
    assert.equal(stored.general.totalRefreshes, 100);
    assert.equal(stored.general.totalActiveTime, 7500000);
    assert.equal(stored.urls[url].successfulRefreshes, 60);
    assert.equal(stored.urls[secondUrl].failedRefreshes, 5);
    assert.deepEqual(stored.intervals, { 60: 50, 90: 50 });
    const days = Object.values(stored.daily);
    assert.equal(days.reduce((n, d) => n + d.refreshes, 0), 100);
    assert.equal(days.reduce((n, d) => n + (d.urls[url]?.failedRefreshes || 0), 0), 20);
    assert.equal(days.flatMap(d => d.hourlyPattern).reduce((a, b) => a + b), 100);
    console.log(`Burst storage calls: get=${reads}, set=${writes}, getBytesInUse=${measurements}`);
    assert.deepEqual([reads, writes, measurements], [1, 1, 1]);
});

await check('reads include earlier records and exclude later ones', async () => {
    const first = collector.recordRefresh(1, url, 60);
    const snapshot = collector.exportStatistics();
    const next = collector.recordRefresh(1, url, 120);
    const [, data] = await Promise.all([first, snapshot, next]);
    assert.deepEqual(data.intervals, { 60: 1 });
    assert.equal(stored.general.totalRefreshes, 2);
});

await check('rounded averages use exact duration, including after retention cleanup', async () => {
    await collector.recordRefresh(1, url, 90);
    stored.daily = { '2000-01-01': Object.values(stored.daily)[0] };
    for (let i = 0; i < 99; i++) await collector.recordRefresh(1, url, 30);
    assert.equal(stored.daily['2000-01-01'], undefined);
    assert.equal(stored.general.averageInterval, 31);
    assert.equal(stored.urls[url].averageInterval, 31);
    assert.equal(stored.general.totalActiveTime, 3060000);
    const recent = await collector.getStatisticsByPeriod(7);
    assert.equal(recent.general.averageInterval, 30);
    assert.equal(recent.urls[url].averageInterval, 30);
});

console.log(`Statistics: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
