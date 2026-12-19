/** Schedule time fields and localized hints must agree with the worker's bounds. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { MIN_INTERVAL_SECONDS, MAX_INTERVAL_SECONDS } from '../background/constants.js';
import { parseScheduleTime, isValidScheduleInterval } from '../settings/scheduleUtils.js';

const cases = [
    [['', '', '30'], 30], [['1', '02', '03'], 3723], [['23', '59', '59'], 86399],
    [['24', '', ''], 86400], [['24', '00', '01'], null], [['25', '0', '0'], null],
    [['0', '60', '0'], null], [['0', '0', '60'], null], [['0', '-1', '95'], null],
    [['1.5', '', ''], null], [['0', '1', '30.8'], null], [['0', '0', '29'], null],
    [['', '', ''], null], [['0', '1', 'bad'], null]
];
for (const [parts, expected] of cases) assert.equal(parseScheduleTime(...parts), expected, parts.join(':'));
for (const n of [MIN_INTERVAL_SECONDS, 90, MAX_INTERVAL_SECONDS]) assert.ok(isValidScheduleInterval(n));
for (const n of [29, 86401, NaN, 30.5, '30', null]) assert.ok(!isValidScheduleInterval(n));

const directory = new URL('../_locales/', import.meta.url);
const locales = readdirSync(directory);
assert.equal(locales.length, 27);
for (const locale of locales) {
    const messages = JSON.parse(readFileSync(new URL(locale + '/messages.json', directory), 'utf8'));
    const hint = messages.interval_bounds_hint.message.replace(/[۰-۹]/g, digit => String(digit.charCodeAt(0) - 0x6f0));
    assert.ok(hint.includes(String(MIN_INTERVAL_SECONDS)) && hint.includes(String(MAX_INTERVAL_SECONDS)), locale);
    const timeHint = messages.schedule_time_hint?.message || '';
    assert.ok(['00:00:30', '24:00:00', '59'].every(part => timeHint.includes(part)), locale);
    assert.ok(!messages.invalid_schedule_input, locale);
}
console.log(`Schedule input: ${cases.length} cases and ${locales.length} locales passed, 0 failed`);
