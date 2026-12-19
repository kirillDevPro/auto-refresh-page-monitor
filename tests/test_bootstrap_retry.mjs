/** Timers must recover even if storage outlasts the worker's short bootstrap retry. */
import assert from 'node:assert/strict';
import { alarms, tabs, local, fire } from './fixtures/worker.mjs';
import { ALARM_NAMES, KEEPALIVE_INTERVAL_MINUTES, tabAlarmName } from '../background/constants.js';
import { initializeLifecycle, ensureInitialized, handleKeepaliveAlarm, resetInitialization } from '../background/lifecycle.js';
import { initializeAlarmHandler } from '../background/alarmHandler.js';
import { initializeStateManagement } from '../background/state.js';
import { reapplyTimersOnStartup } from '../background/scheduler.js';
import { clearBadgeTimer } from '../background/iconController.js';

let attempts = 0;
const error = new Error('test storage outage');
initializeLifecycle({
    async mainInitialize() {
        attempts++;
        if (attempts <= 3) throw error;
    }
});
const report = console.error;
console.error = (label, cause) => {
    if (cause !== error && !cause?.message?.includes('keepalive alarm')) report(label, cause);
};
try {
    await assert.rejects(ensureInitialized(), /test storage outage/);
    await assert.rejects(ensureInitialized(), /test storage outage/);
    const alarm = alarms.get(ALARM_NAMES.KEEPALIVE);
    assert.equal(alarm?.periodInMinutes, KEEPALIVE_INTERVAL_MINUTES);
    await handleKeepaliveAlarm();
    assert.equal(attempts, 3);
    assert.ok(alarms.has(ALARM_NAMES.KEEPALIVE));
    await handleKeepaliveAlarm();
    assert.equal(attempts, 4);
    await handleKeepaliveAlarm();
    await ensureInitialized();
    assert.equal(attempts, 4, 'healthy ticks must not repeat bootstrap');
    const create = chrome.alarms.create;
    resetInitialization();
    alarms.clear();
    let restored = false;
    initializeLifecycle({ async mainInitialize() { restored = true; } });
    chrome.alarms.create = (...args) => {
        if (!restored) throw error;
        return create(...args);
    };
    await ensureInitialized();
    assert.ok(alarms.has(ALARM_NAMES.KEEPALIVE), 'retry if restore freed an alarm slot');
    resetInitialization();
    alarms.clear();
    chrome.alarms.create = async () => { throw error; };
    await assert.rejects(ensureInitialized(), /keepalive/i);
    chrome.alarms.create = create;
    await ensureInitialized();
    assert.ok(alarms.has(ALARM_NAMES.KEEPALIVE));

    resetInitialization();
    initializeStateManagement({ updateIconBadge: async () => {} });
    initializeLifecycle({ mainInitialize: reapplyTimersOnStartup });
    let sweeps = 0;
    initializeAlarmHandler({ checkStuckLoads: async () => { sweeps++; } });
    for (const id of [1, 2]) {
        tabs.set(id, { id, url: 'https://test.example/' });
        local['tab_' + id] = { isActive: true, interval: 60, alarmName: tabAlarmName(id) };
    }
    chrome.alarms.create = (name, info) => {
        if (name === tabAlarmName(1)) throw error;
        return create(name, info);
    };
    try {
        await chrome.alarms.onAlarm.fire(alarms.get(ALARM_NAMES.KEEPALIVE));
        assert.ok(alarms.has(tabAlarmName(2)), 'restore continues after a broken tab');
        assert.equal(sweeps, 1, 'a tab failure must not block unrelated checks');
        await fire(2);
        assert.ok(local.tab_2.isAutoRefresh);
        const healthyTimer = alarms.get(tabAlarmName(2));
        chrome.alarms.create = create;
        await chrome.alarms.onAlarm.fire(alarms.get(ALARM_NAMES.KEEPALIVE));
        assert.ok(alarms.has(tabAlarmName(1)), 'the missing timer recovers on a later tick');
        assert.equal(sweeps, 2);
        assert.ok(local.tab_2.isAutoRefresh, 'the retry must not reset a healthy tab still loading');
        assert.equal(alarms.get(tabAlarmName(2)), healthyTimer, 'leave a healthy timer alone');
    } finally {
        clearBadgeTimer(1);
        clearBadgeTimer(2);
    }
    console.log('Bootstrap recovery: 5 passed, 0 failed');
} finally {
    console.error = report;
}
