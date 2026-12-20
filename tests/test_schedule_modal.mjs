/** Exercise the real schedule dialog without browser extensions or external dependencies. */
import assert from 'node:assert/strict';
import { openScheduleModal } from '../settings/scheduleModal.js';

const nodes = [];
class Element {
    style = {};
    classList = { add() {}, remove() {} };
    validity = { badInput: false };
    children = [];
    appendChild(child) { this.children.push(child); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    remove() {}
    addEventListener(type, cb) { this[type] = cb; }
    setAttribute(name, value) { this[name] = value; }
    focus() { document.activeElement = this; }
    scrollIntoView() { this.scrolled = true; }
}
const trigger = new Element();
globalThis.chrome = { i18n: { getMessage: key => key } };
globalThis.requestAnimationFrame = cb => cb();
globalThis.document = {
    body: new Element(),
    activeElement: trigger,
    createElement(tag) {
        const node = Object.assign(new Element(), { tag });
        nodes.push(node);
        return node;
    },
    addEventListener(type, cb) { this[type] = cb; },
    removeEventListener() {}
};
const result = openScheduleModal({
    initial: { interval: 95 },
    validate: data => data.interval === null ? 'schedule_time_hint' : null
});
const modal = nodes.find(n => n.role === 'dialog');
assert.ok(nodes.some(n => n.id === modal['aria-labelledby'] && n.textContent === 'add_new_scheduled'));
for (const node of nodes.filter(n => n.tag === 'input' || n.tag === 'select')) {
    assert.ok(node['aria-label'] || (node.id && nodes.some(n => (n.htmlFor || n.for) === node.id)));
}
const submit = nodes.find(n => n.className === 'modal-btn modal-btn-confirm');
const seconds = nodes.filter(n => n.type === 'number')[2];
seconds.value = '60';
submit.click();
const error = nodes.find(n => n.role === 'alert');
assert.equal(error.textContent, 'schedule_time_hint');
assert.equal(error.scrolled, true);
assert.equal(document.activeElement, error);
assert.equal(error.tabIndex, -1);
function tab(shiftKey) {
    let blocked = false;
    document.keydown({ key: 'Tab', shiftKey, preventDefault() { blocked = true; } });
    assert.ok(blocked);
}
tab(true);
assert.equal(document.activeElement, submit);
document.body.focus();
tab(true);
assert.equal(document.activeElement, submit);
document.body.focus();
tab(false);
assert.equal(document.activeElement.id, 'schedule-url');
submit.focus();
tab(false);
assert.equal(document.activeElement.id, 'schedule-url');
tab(true);
assert.equal(document.activeElement, submit);
seconds.value = '35';
submit.click();
assert.equal((await result).interval, 95);
assert.equal(document.activeElement, trigger);
console.log('Schedule dialog: 4 passed, 0 failed');
