/**
 * Match persisted timers to the tabs Chrome restored. Tab ids change between
 * browser sessions. Never carry a timer across ids on a worker-only restart.
 */
import { tabAlarmName, recoverAlarmName, clampInterval, TAB_ALARM_PREFIX } from './constants.js';
import { ensureGlobalSettingsLoaded, getGlobalAppSettings } from './settings.js';
import { cancelPendingReload, isRefreshInFlight } from './inFlightTabs.js';

const SESSION_KEY = 'timerSessionReady';
const PENDING_PREFIX = 'timerPending_';
let preparation;
let sessionReady = false;
let upgrading = false;
let browserStarted = false;
const transferredAt = new Map();
const pendingCountdowns = new Map();

/** Before the first arm, popup reads and pause share the initial interval. */
export function pendingCountdown(alarmName) {
    return pendingCountdowns.get(alarmName) ?? 0;
}

/** An armed or deliberately removed timer no longer needs its startup value. */
export async function finishTimerRestore(alarmName) {
    if (!pendingCountdowns.delete(alarmName)) return;
    try {
        await chrome.storage.session.remove(PENDING_PREFIX + alarmName);
    } catch (error) {
        console.warn('Failed to clear the initial timer countdown:', error.message);
    }
}

/** Ignore a delayed alarm queued for the previous occupant of a reused id. */
export function predatesTimerTransfer(tabId, scheduledTime) {
    const time = transferredAt.get(tabId);
    return time !== undefined && scheduledTime < time;
}

/** Only an in-place extension upgrade can reuse live ids from a legacy version. */
export function noteExtensionUpgrade() {
    upgrading = true;
}

/** Browser startup takes precedence if an extension update arrives at the same time. */
export function noteBrowserStartup() {
    browserStarted = true;
}

/** Only HTTP(S) pages can host a scheduled or restored timer. */
export function isRefreshableUrl(url) {
    return typeof url === 'string' && /^https?:\/\//i.test(url);
}

/** Chrome can expose a restored page as about:blank before its first commit. */
export function restoredPageUrl(tab) {
    return isRefreshableUrl(tab?.url) ? tab.url : tab?.pendingUrl || tab?.url;
}

/**
 * Store an equality key for the complete address, including query and fragment,
 * without adding a copy of the page URL to each timer. Private tabs never move.
 */
export async function timerIdentity(tab) {
    const url = restoredPageUrl(tab);
    if (tab?.incognito || !isRefreshableUrl(url)) return null;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return { hash, index: tab.index, windowId: tab.windowId };
}

/** Read only per-tab records when Chrome can enumerate keys separately. */
async function readTimerRecords() {
    const local = chrome.storage.local;
    const all = local.getKeys ? null : await local.get(null);
    const keys = (all ? Object.keys(all) : await local.getKeys())
        .filter(key => /^tab_\d+(?:_(?:remainingTime|lastArmed|loadStartedAt|recovery))?$/.test(key));
    const stateKeys = keys.filter(key => /^tab_\d+$/.test(key));
    const states = all || (stateKeys.length ? await local.get(stateKeys) : {});
    return { keys, states };
}

/** Group by exact URL first. Positions only break ties within the same URL. */
function groupByAddress(items) {
    const groups = new Map();
    for (const item of items) {
        const key = item.restore.hash;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(item);
    }
    return groups;
}

/** A position is usable only if exactly one window contributes that index. */
function uniquePositions(items) {
    const positions = new Map();
    for (const item of items) {
        const index = item.restore.index;
        if (Number.isInteger(index)) positions.set(index, positions.has(index) ? null : item);
    }
    return positions;
}

/**
 * Transfer unique matches one-to-one. Multiple windows can have identical
 * URLs at identical indices, so never pick an arbitrary tab from a tie.
 */
function matchTimers(records, available) {
    const targets = groupByAddress(available);
    const matches = new Map();
    for (const [hash, timers] of groupByAddress(records)) {
        const tabs = targets.get(hash);
        if (!tabs) continue;
        const unique = timers.length === 1 && tabs.length === 1;
        const sources = unique ? timers : uniquePositions(timers).values();
        const destinations = unique ? null : uniquePositions(tabs);
        for (const timer of sources) {
            if (!timer) continue;
            const target = unique ? tabs[0] : destinations.get(timer.restore.index);
            if (target) matches.set(timer.id, target);
        }
    }
    return matches;
}

/** Resolve addresses and positions before allowing any id-based shortcuts. */
async function planRemap(keys, states) {
    const tabs = await chrome.tabs.query({});
    const expired = new Set(keys.map(key => Number(key.split('_')[1])));
    const available = [];
    const hasTimers = Array.from(expired).some(id => states[`tab_${id}`]?.isActive);
    const candidates = await Promise.all(tabs.map(async tab => ({
        id: tab.id, restore: hasTimers ? await timerIdentity(tab) : null
    })));
    const manual = getGlobalAppSettings().autoRestoreTimers !== false;
    const inPlaceUpgrade = upgrading && !browserStarted;
    for (const tab of candidates) {
        const existing = states[`tab_${tab.id}`];
        const matches = tab.restore && (existing?.restore === undefined || existing.restore?.hash === tab.restore.hash);
        if (inPlaceUpgrade && existing?.isActive && matches) {
            expired.delete(tab.id);
        } else if (tab.restore) {
            available.push(tab);
        }
    }
    const records = [];
    for (const id of expired) {
        const state = states[`tab_${id}`];
        if (state?.isActive && state.restore?.hash && (manual || state.isScheduled)) {
            records.push({ id, restore: state.restore });
        }
    }
    const matches = matchTimers(records, available);
    const updates = {};
    for (const [sourceId, target] of matches) {
        if (sourceId === target.id) {
            expired.delete(sourceId);
            continue;
        }
        // A failed tab cleanup can leave an alarm without a storage record.
        // Never let a transferred timer inherit that alarm's period or retry.
        expired.add(target.id);
        const key = `tab_${target.id}`;
        const restored = {
            ...states[`tab_${sourceId}`], alarmName: tabAlarmName(target.id), restore: target.restore, isAutoRefresh: false
        };
        delete restored.awaitingLoadStart;
        updates[key] = restored;
        updates[`${key}_remainingTime`] = restored.isPaused
            ? (restored.remainingTimeOnPause ?? restored.interval) : restored.interval;
    }
    // Stopped timers keep their preferences on extension reload, but a reused
    // id must remain available for an exact match from a different source.
    for (const { id } of candidates) {
        const key = `tab_${id}`;
        const idle = states[key];
        if (!idle || idle.isActive || updates[key]) continue;
        // A stop belongs to the current tab, not a future occupant of its id.
        if (idle.stoppedByUser && !inPlaceUpgrade) continue;
        expired.delete(id);
    }
    const active = new Map();
    for (const { id } of candidates) {
        const key = `tab_${id}`;
        const timer = updates[key] || (!expired.has(id) && states[key]);
        if (timer?.isActive && !timer.isPaused) active.set(id, clampInterval(timer.interval));
    }
    return { updates, expired, active, hasTransfers: records.length > 0 };
}

/**
 * Chrome may restore several windows in batches. Allow a short quiet period
 * after the last tab creation, bounded so normal browsing cannot hold up
 * controls indefinitely. An interrupted worker retries the uncommitted scan.
 */
function waitForStartupBatch() {
    return new Promise(resolve => {
        let quiet;
        const limit = setTimeout(finish, 1000);
        function created() {
            clearTimeout(quiet);
            quiet = setTimeout(finish, 200);
        }
        function finish() {
            clearTimeout(quiet);
            clearTimeout(limit);
            chrome.tabs.onCreated.removeListener(created);
            resolve();
        }
        chrome.tabs.onCreated.addListener(created);
        created();
    });
}

/** Reconcile only the open tabs at startup. Future visits cannot revive old timers. */
async function remapTimers() {
    const { keys, states } = await readTimerRecords();
    if (!keys.length) return;
    if (!await ensureGlobalSettingsLoaded('timerSession')) throw new Error('Cannot restore timers without settings');
    let plan = await planRemap(keys, states);
    // A second tab with the same address may arrive even if the first
    // snapshot found a candidate for every timer.
    if (plan.hasTransfers) {
        await waitForStartupBatch();
        plan = await planRemap(keys, states);
    }
    const { updates, expired, active } = plan;
    if (!expired.size && !active.size) return;
    const obsolete = new Set();
    for (const id of expired) {
        obsolete.add(tabAlarmName(id));
        obsolete.add(recoverAlarmName(id));
    }
    const alarms = await chrome.alarms.getAll();
    await Promise.all(alarms.filter(a => obsolete.has(a.name)).map(a => chrome.alarms.clear(a.name)));
    const remove = keys.filter(key => expired.has(Number(key.split('_')[1])) && !Object.hasOwn(updates, key));
    if (Object.keys(updates).length) {
        // Retire old states in the same write as their destinations. If remove
        // fails, a retry cannot give the same timer to a second identical URL.
        for (const key of remove) if (/^tab_\d+$/.test(key)) updates[key] = null;
        await chrome.storage.local.set(updates);
        // A delivery may already hold the reload lock while waiting for this
        // migration. Release its claim on the new timer before startup arms it.
        for (const [key, state] of Object.entries(updates)) {
            if (!state?.isActive) continue;
            const id = Number(key.slice(4));
            transferredAt.set(id, Date.now());
            cancelPendingReload(id);
        }
    }
    if (remove.length) await chrome.storage.local.remove(remove);
    // The durable arming timestamp is best effort. Only a surviving alarm
    // or an in-flight delivery proves this timer already has a deadline.
    const surviving = new Set(alarms.filter(a => !obsolete.has(a.name)).map(a => a.name));
    pendingCountdowns.clear();
    for (const [id, seconds] of active) {
        const name = tabAlarmName(id);
        if (!surviving.has(name) && !isRefreshInFlight(id)) pendingCountdowns.set(name, seconds);
    }
}

/** A worker can exit between creating an alarm and retiring its initial delay. */
async function recoverPendingCountdowns(session) {
    const pending = Object.keys(session).filter(key => key.startsWith(PENDING_PREFIX + TAB_ALARM_PREFIX));
    if (!pending.length) return;
    const live = new Set((await chrome.alarms.getAll()).map(alarm => alarm.name));
    await Promise.all(pending.map(key => {
        const name = key.slice(PENDING_PREFIX.length);
        const id = Number(name.slice(TAB_ALARM_PREFIX.length));
        pendingCountdowns.set(name, session[key]);
        if (live.has(name) || isRefreshInFlight(id)) return finishTimerRestore(name);
    }));
}

/** Return the pending startup barrier, or nothing once this worker is ready. */
export function ensureTimerSession() {
    if (sessionReady || !chrome.storage.session) return;
    if (!preparation) {
        preparation = (async () => {
            // Session storage holds only the readiness flag and countdowns
            // between transfer and the first arm. The worker may sleep here.
            const session = await chrome.storage.session.get(null);
            if (!session[SESSION_KEY]) {
                await remapTimers();
                const initial = { [SESSION_KEY]: true };
                for (const [name, seconds] of pendingCountdowns) initial[PENDING_PREFIX + name] = seconds;
                await chrome.storage.session.set(initial);
            } else {
                await recoverPendingCountdowns(session);
            }
            sessionReady = true;
        })().catch(error => {
            preparation = null;
            throw error;
        });
    }
    return preparation;
}

/** Navigation events received before remapping need their tab snapshot checked. */
export function isTimerSessionReady() {
    return sessionReady || !chrome.storage.session;
}
