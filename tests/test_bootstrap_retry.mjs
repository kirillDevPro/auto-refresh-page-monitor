/** Timers must recover even if storage outlasts the worker's short bootstrap retry. */
import assert from 'node:assert/strict';
import { alarms } from './fixtures/worker.mjs';
import { ALARM_NAMES, KEEPALIVE_INTERVAL_MINUTES } from '../background/constants.js';
import { initializeLifecycle, ensureInitialized, handleKeepaliveAlarm } from '../background/lifecycle.js';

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
    if (cause !== error) report(label, cause);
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
    console.log('Bootstrap recovery: 1 passed, 0 failed');
} finally {
    console.error = report;
}
