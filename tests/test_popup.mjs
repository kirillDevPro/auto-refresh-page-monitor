/** Run the real popup controls and renderer with a deterministic clock and DOM. */
import assert from 'node:assert/strict';
import { INTERVAL_PRESETS } from '../shared/intervalPresets.js';

class Element {
    value = '';
    textContent = '';
    checked = false;
    disabled = false;
    dataset = {};
    style = {};
    validity = { badInput: false };
    classList = { add() {}, remove() {}, toggle() {} };
    addEventListener(type, fn) { this[type] = fn; }
    focus() { document.activeElement = this; }
    reportValidity() { return false; }
}
const elements = new Map();
const presets = [];
globalThis.document = {
    body: new Element(),
    getElementById(id) {
        if (!elements.has(id)) elements.set(id, new Element());
        return elements.get(id);
    },
    querySelector(selector) {
        if (selector === '.presets-section') return { replaceChildren(...buttons) { presets.splice(0, presets.length, ...buttons); } };
        if (selector === '.timer-display-section') return this.getElementById('timer');
        return null;
    },
    querySelectorAll: () => presets,
    createElement: () => new Element()
};
globalThis.window = { matchMedia: () => ({ matches: false }) };
let now = 0;
const timers = new Map();
let sequence = 0;
Date.now = () => now;
globalThis.setInterval = fn => {
    timers.set(++sequence, fn);
    return sequence;
};
globalThis.clearInterval = id => timers.delete(id);
const sent = [];
const prefs = { theme: 'light', intervalJitterEnabled: false };
globalThis.chrome = {
    i18n: { getMessage: key => key },
    storage: { sync: { get: async () => ({ globalSettings: prefs }) } },
    runtime: { sendMessage: async message => { sent.push(message); return { status: 'ok' }; } }
};
const ui = await import('../popup/ui.js');
const handlers = await import('../popup/eventHandlers.js');
const { setupStorageChangeListener } = await import('../popup/listeners.js');
const id = 4;
const input = ui.customIntervalInput;
ui.buildPresetButtons();
handlers.setupStartButtonListener(id, ui.startButton, input);
handlers.setupCustomIntervalButtonListener(id, input, ui.setCustomIntervalButton);
handlers.setupPauseButtonListener(id, ui.pauseButton);
handlers.setupPresetButtonListeners(id);
const active = { isActive: true, isPaused: false, interval: 180, jitterMode: 'off' };
const idle = { isActive: false, isPaused: false };
const range = { ...active, isCustom: true, interval: 60, jitterMode: 'on', jitterPercent: 50 };
const render = (state, remaining = 0) => ui.updateUIDisplay(state, prefs, remaining, id);
let passed = 0;
let failed = 0;
const send = chrome.runtime.sendMessage;
let onChange;
chrome.storage.onChanged = { addListener(fn) { onChange = fn; } };
setupStorageChangeListener(() => id);
const readyBeforeRender = presets.some(button => !button.disabled);

/** Simulate one timer callback after a delay, including throttled callbacks. */
async function tick(seconds) {
    now += seconds * 1000;
    for (const fn of [...timers.values()]) fn();
    await new Promise(resolve => setImmediate(resolve));
}

/** Isolate control state and messaging between scenarios. */
async function check(label, run) {
    chrome.runtime.sendMessage = send;
    sent.length = 0;
    input.validity.badInput = false;
    input.value = '';
    render(idle);
    try {
        await run();
        console.log('PASS', label);
        passed++;
    } catch (error) {
        console.error('FAIL', label, error.message);
        failed++;
    }
}

await check('a pending first read cannot send a preset with uninitialized options', () => {
    assert.equal(presets.length, INTERVAL_PRESETS.length);
    assert.equal(readyBeforeRender, false);
    assert.ok(presets.every(button => !button.disabled));
});

await check('an idle state read or mode change keeps a typed interval and range', () => {
    input.value = '95';
    ui.rangeMinInput.value = '40';
    ui.rangeMaxInput.value = '100';
    render({ ...idle, interval: null, jitterPercent: 0 });
    render({ ...idle, jitterMode: 'off', jitterPercent: 0 });
    ui.startButton.click();
    assert.equal(sent.pop().interval, 95);
    assert.equal(ui.rangeMinInput.value, '40');
    assert.equal(ui.rangeMaxInput.value, '100');
});

await check('Start and Set Custom both reject invalid entries without discarding input', () => {
    for (const value of ['10', '30.5', '999999', '']) {
        input.validity.badInput = value === '';
        for (const button of [ui.startButton, ui.setCustomIntervalButton]) {
            input.value = value;
            button.click();
            assert.equal(sent.length, 0, 'must not start on ' + value);
            assert.equal(input.value, value);
        }
    }
});

await check('empty Start uses the first preset and valid custom bounds are inclusive', () => {
    ui.startButton.click();
    assert.equal(sent.pop().interval, INTERVAL_PRESETS[0].value);
    for (const value of ['30', '86400']) {
        input.value = value;
        ui.startButton.click();
        const request = sent.pop();
        assert.ok(request.isCustom);
        assert.equal(request.interval, Number(value));
    }
});

await check('paused range offers one Resume action without starting over', () => {
    render({ ...range, isPaused: true }, 17);
    assert.equal(ui.pauseButton.textContent, 'resume');
    assert.equal(ui.startButton.disabled, true);
    assert.equal(ui.pauseButton.disabled, false);
    assert.equal(timers.size, 0);
    ui.pauseButton.click();
    assert.deepEqual(sent, [{ action: 'resume', tabId: id }]);
});

await check('switching from a range to a preset clears stale values', () => {
    render(range, 36);
    assert.equal(Number(ui.rangeMinInput.value), 30);
    assert.equal(Number(ui.rangeMaxInput.value), 90);
    render(active, 180);
    for (const field of [input, ui.rangeMinInput, ui.rangeMaxInput]) assert.equal(field.value, '');
    input.value = '72';
    render({ ...active, refreshCount: 1 }, 179);
    assert.equal(input.value, '72', 'an unrelated refresh must not erase a draft');
});

await check('a delayed older response cannot resurrect the timer after stop', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const replies = [first, second];
    chrome.runtime.sendMessage = () => replies.shift().promise;
    const old = ui.fetchAndUpdateUIPopup(id);
    await new Promise(resolve => setImmediate(resolve));
    const latest = ui.fetchAndUpdateUIPopup(id);
    second.resolve({ settings: idle, remainingTimeForPopup: 0 });
    await latest;
    first.resolve({ settings: active, remainingTimeForPopup: 60 });
    await old;
    assert.equal(ui.currentActiveTabSettings.isActive, false);
    assert.equal(timers.size, 0);
});

await check('the countdown uses elapsed time and resyncs at zero even without a storage event', async () => {
    let queries = 0;
    chrome.runtime.sendMessage = async request => {
        assert.equal(request.action, 'getTabState');
        queries++;
        return { settings: active, remainingTimeForPopup: 177 };
    };
    render(active, 8);
    await tick(5);
    assert.equal(ui.countdownTimerEl.textContent, '00:03');
    assert.equal(queries, 0);
    await tick(6);
    assert.equal(queries, 1);
    assert.equal(ui.countdownTimerEl.textContent, '02:57');
    assert.equal(timers.size, 1);
    render({ ...active, isPaused: true }, 175);
    await tick(2);
    assert.equal(timers.size, 0);
    assert.equal(ui.countdownTimerEl.textContent, '02:55');
});

await check('active zero waits for the worker and never starts overlapping requests', async () => {
    const pending = Promise.withResolvers();
    let requests = 0;
    chrome.runtime.sendMessage = () => { requests++; return pending.promise; };
    render(active, 0);
    await tick(1);
    await tick(2);
    assert.equal(requests, 1);
    pending.resolve({ settings: idle, remainingTimeForPopup: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(timers.size, 0);
});

await check('a re-arm with identical settings refreshes the deadline', async () => {
    render(active, 35);
    chrome.runtime.sendMessage = async () => ({ settings: active, remainingTimeForPopup: 180 });
    await onChange({ tab_4_lastArmed: { newValue: now } }, 'local');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ui.countdownTimerEl.textContent, '03:00');
});

await check('an exhausted request recovers from idle, paused and zero with one retry', async () => {
    const timeout = globalThis.setTimeout;
    const clear = globalThis.clearTimeout;
    const error = console.error;
    globalThis.setTimeout = (fn, delay) => {
        if (delay < 4000) return queueMicrotask(fn);
        const id = ++sequence;
        timers.set(id, () => { timers.delete(id); fn(); });
        return id;
    };
    globalThis.clearTimeout = globalThis.clearInterval;
    console.error = () => {};
    try {
        for (const initial of [active, idle, { ...active, isPaused: true }]) {
            chrome.runtime.sendMessage = async () => { throw new Error('test outage'); };
            render(initial, 1);
            if (initial === active) await tick(1);
            else await ui.fetchAndUpdateUIPopup(id);
            assert.equal(ui.statusMessageEl.textContent, 'popup_tab_error');
            assert.equal(timers.size, 1);
            chrome.runtime.sendMessage = async () => ({ settings: active, remainingTimeForPopup: 100 });
            await tick(5);
            assert.equal(ui.countdownTimerEl.textContent, '01:40');
        }
    } finally {
        globalThis.setTimeout = timeout;
        globalThis.clearTimeout = clear;
        console.error = error;
    }
});

console.log(`Popup: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
