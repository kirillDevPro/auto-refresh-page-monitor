/**
 * Manages popup DOM references, preset and range rendering, countdown display, theme resolution,
 * bulk-result output, and state synchronization from background tab state plus global settings.
 */
import { formatTime, sendMessageWithRetry } from './utils.js';
import { t } from './i18n.js';
import { INTERVAL_PRESETS } from '../shared/intervalPresets.js';
import { baseAndPercentToRange } from '../shared/intervalRange.js';

// Popup DOM references used by event handlers and UI rendering.
export const statusMessageEl = document.getElementById('status-message');
export const refreshCountEl = document.getElementById('refresh-count');
// Preset buttons are generated from the shared INTERVAL_PRESETS (single source of truth
// shared with the settings schedule modal — see shared/intervalPresets.js), not hardcoded
// in popup.html. `buildPresetButtons()` populates this live binding before localization.
export let presetButtons = [];
export const customIntervalInput = document.getElementById('custom-interval-value');
export const setCustomIntervalButton = document.getElementById('set-custom-interval');
export const rangeMinInput = document.getElementById('range-min');
export const rangeMaxInput = document.getElementById('range-max');
export const setRangeButton = document.getElementById('set-range');
export const startButton = document.getElementById('start-refresh');
export const pauseButton = document.getElementById('pause-refresh');
export const stopButton = document.getElementById('stop-refresh');
export const soundNotificationCheckbox = document.getElementById('sound-notification');
export const refreshModeSelect = document.getElementById('refresh-mode');
export const jitterModeSelect = document.getElementById('jitter-mode');
export const recoverModeSelect = document.getElementById('recover-mode');
export const jitterIndicator = document.getElementById('jitter-indicator');
export const jitterIndicatorText = document.getElementById('jitter-indicator-text');
export const settingsButton = document.getElementById('settings-button');
export const countdownTimerEl = document.getElementById('countdown-timer');
export const timerDisplaySection = document.querySelector('.timer-display-section');
export const bulkResultEl = document.getElementById('bulk-result');

let countdownIntervalId = null;
let stateRetryTimer = null;
let latestRequest = 0;
let emptyCountdowns = 0;
export let currentActiveTabSettings = {}; // Latest known full tabSettings.

// Localization is initialized and refreshed centrally in popup.js
// (initializePopupI18n + a storage.onChanged listener), so there are no duplicate
// initializeLanguage()/listeners here.

/**
 * Render preset buttons from the shared INTERVAL_PRESETS list and update the presetButtons binding.
 * Idempotent: repeated localization updates reuse the existing buttons so click listeners survive.
 * @returns {void}
 */
export function buildPresetButtons() {
    if (presetButtons.length > 0) return;
    const section = document.querySelector('.presets-section');
    if (!section) return;
    section.replaceChildren(...INTERVAL_PRESETS.map(p => {
        const btn = document.createElement('button');
        btn.disabled = true;
        btn.dataset.interval = p.value;
        btn.dataset.i18n = p.key;
        btn.textContent = p.key; // placeholder; localizePageElements() replaces it with the translation
        return btn;
    }));
    presetButtons = document.querySelectorAll('.presets-section button');
}


/**
 * Render against a wall-clock deadline, including after a delayed tick.
 * A periodic alarm can advance without changing any stored value (smart
 * pause). At zero ask the worker for the new deadline, with at most one
 * pending request and a slower retry if the new alarm is not ready yet.
 */
function startOrUpdateCountdownDisplay(seconds, tabId) {
    if (countdownIntervalId !== null) clearInterval(countdownIntervalId);
    const initial = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    const deadline = Date.now() + initial * 1000;
    emptyCountdowns = initial > 0 ? 0 : Math.min(emptyCountdowns + 1, 5);
    if (countdownTimerEl) {
        countdownTimerEl.textContent = formatTime(initial);
        countdownTimerEl.style.display = 'block';
    }
    if (timerDisplaySection) timerDisplaySection.style.display = 'block';

    countdownIntervalId = setInterval(() => {
        const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
        if (countdownTimerEl) countdownTimerEl.textContent = formatTime(remaining);
        if (!remaining) {
            clearInterval(countdownIntervalId);
            countdownIntervalId = null;
            fetchAndUpdateUIPopup(tabId);
        }
    }, Math.max(1, emptyCountdowns) * 1000);
}

/**
 * Stop the countdown display: clear the 1s interval, reset the id, and hide the timer
 * section and the countdown element.
 * @returns {void}
 */
function stopCountdownDisplay() {
    emptyCountdowns = 0;
    if (countdownIntervalId) clearInterval(countdownIntervalId);
    countdownIntervalId = null;
    if (timerDisplaySection) timerDisplaySection.style.display = 'none';
    if (countdownTimerEl) countdownTimerEl.style.display = 'none';
}

/**
 * Resolve the effective display theme. 'auto' follows the OS color scheme
 * (prefers-color-scheme); 'light'/'dark' are returned as-is.
 * Intentionally duplicated in settings/settings.global.js — popup and settings
 * are separate module trees and deliberately share no code; keep both copies in sync.
 * @param {('auto'|'light'|'dark')} theme
 * @returns {('light'|'dark')}
 */
export function resolveTheme(theme) {
    if (theme === 'auto') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return theme;
}

/**
 * Synchronize the entire popup UI to the given tab/global state: apply the resolved theme,
 * compute whether jitter is active, set the status text (with a '~' marker when jitter is
 * active), refresh count, sound checkbox, refresh-mode/jitter-mode/recover-mode selects, the
 * jitter badge, preset/custom/range interval controls, button enablement, and the countdown display.
 * No-op when currentTabId is falsy.
 * @param {object} tabSettings - Per-tab refresh state (may be null/empty).
 * @param {object} globalSettings - Global settings (theme, jitter, defaults); falls back to { theme: 'auto' } when null/undefined.
 * @param {number} [remainingTimeForPopup] - Seconds remaining for the countdown; falls back to the interval.
 * @param {number} currentTabId - Active tab id; the function returns early if absent.
 * @returns {void}
 */
export function updateUIDisplay(tabSettings, globalSettings, remainingTimeForPopup, currentTabId) {
    if (!currentTabId) return;
    const previous = currentActiveTabSettings;
    currentActiveTabSettings = tabSettings || {};

    const effectiveTabSettings = currentActiveTabSettings;
    const effectiveGlobalSettings = globalSettings || { theme: 'auto' };

    document.body?.classList.toggle('dark-theme', resolveTheme(effectiveGlobalSettings.theme) === 'dark');

    const currentInterval = effectiveTabSettings.interval;
    const isPaused = effectiveTabSettings.isPaused || false;
    // Is jitter active for this tab? A short copy of the resolveJitterPercent logic: popup is
    // a separate module tree and does not import background (like the duplicated
    // MIN_INTERVAL_SECONDS). Important: also factor in the % strength (as resolveJitterPercent
    // does), otherwise the popup tilde and the icon-title tilde would diverge when enabled=true
    // but percent is <= 0 / invalid.
    // A per-item percent (set by an interval RANGE) wins over the global %, but ONLY under an explicit
    // 'on' — mirroring resolveJitterPercent's total invariant, so a range tab shows its real strength.
    const jitterModeActive = effectiveTabSettings.jitterMode === 'on' ||
        (effectiveTabSettings.jitterMode !== 'off' && effectiveGlobalSettings.intervalJitterEnabled === true);
    const itemPercent = Number(effectiveTabSettings.jitterPercent);
    const usesItemPercent = effectiveTabSettings.jitterMode === 'on' && Number.isFinite(itemPercent) && itemPercent > 0;
    const jitterPercent = usesItemPercent ? itemPercent : Number(effectiveGlobalSettings.intervalJitterPercent);
    const jitterActive = jitterModeActive && Number.isFinite(jitterPercent) && jitterPercent > 0;

    // Use localized status strings
    let statusText;
    if (effectiveTabSettings.isActive) {
        if (isPaused) {
            statusText = t('pause');
        } else {
            // A separate key 'status_active', not 'status': popup.html already renders the
            // static prefix "Status:", otherwise we'd get a duplicated "Status: Status (60s)".
            // The tilde signals that the interval is randomized.
            statusText = `${t('status_active')} (${jitterActive ? '~' : ''}${currentInterval}${t('unit_sec_short')})`;
        }
    } else {
        statusText = t('idle');
    }
    if (statusMessageEl) statusMessageEl.textContent = statusText;

    if (refreshCountEl) refreshCountEl.textContent = effectiveTabSettings.refreshCount || 0;
    if (soundNotificationCheckbox) {
        soundNotificationCheckbox.checked = effectiveTabSettings.soundEnabled ?? effectiveGlobalSettings.defaultSoundEnabled ?? false;
    }
    if (refreshModeSelect) {
        refreshModeSelect.value = effectiveTabSettings.refreshMode || 'default';
    }
    if (jitterModeSelect) {
        jitterModeSelect.value = effectiveTabSettings.jitterMode || 'default';
    }
    if (recoverModeSelect) {
        recoverModeSelect.value = effectiveTabSettings.recoverMode || 'default';
    }

    // Badge under the timer: "<Random> +/-N%" only on an active tab with jitter enabled
    // (>0%). t('jitter_badge') is the localized prefix word.
    if (jitterIndicator) {
        if (jitterActive && effectiveTabSettings.isActive && !effectiveTabSettings.isPaused) {
            if (jitterIndicatorText) {
                const shownPct = Math.min(Math.round(jitterPercent), 100);
                jitterIndicatorText.textContent = `${t('jitter_badge')} ±${shownPct}%`;
            }
            jitterIndicator.style.display = 'inline-flex';
        } else {
            jitterIndicator.style.display = 'none';
        }
    }

    // Applying an interval also sends the selected sound and mode preferences.
    // Wait for the first successful state read before accepting these actions.
    for (const control of [customIntervalInput, rangeMinInput, rangeMaxInput,
        setCustomIntervalButton, setRangeButton, soundNotificationCheckbox,
        refreshModeSelect, jitterModeSelect, recoverModeSelect]) {
        if (control) control.disabled = false;
    }
    presetButtons.forEach(btn => {
        btn.disabled = false;
        btn.classList.remove('active');
        if (effectiveTabSettings.isActive && !effectiveTabSettings.isCustom && parseInt(btn.dataset.interval) === currentInterval) {
            btn.classList.add('active');
        }
    });

    // Reflect a changed timer, leaving an in-progress edit alone on unrelated
    // storage notifications and countdown updates.
    const active = !!effectiveTabSettings.isActive;
    const intervalChanged = !!previous.isActive !== active || (active && (
        previous.interval !== currentInterval || !!previous.isCustom !== !!effectiveTabSettings.isCustom
    ));
    if (customIntervalInput && intervalChanged) {
        customIntervalInput.value = active && effectiveTabSettings.isCustom ? currentInterval : '';
    }
    const previousPercent = previous.jitterMode === 'on' ? Number(previous.jitterPercent) || 0 : 0;
    const rangeChanged = intervalChanged || (active && previousPercent !== (usesItemPercent ? itemPercent : 0));
    if (rangeMinInput && rangeMaxInput && rangeChanged) {
        const range = usesItemPercent && active ? baseAndPercentToRange(currentInterval, itemPercent) : null;
        rangeMinInput.value = range?.min ?? '';
        rangeMaxInput.value = range?.max ?? '';
    }

    if (startButton) startButton.disabled = !!effectiveTabSettings.isActive;
    if (pauseButton) {
        pauseButton.disabled = !effectiveTabSettings.isActive;
        pauseButton.textContent = t(isPaused ? 'resume' : 'pause');
    }
    if (stopButton) stopButton.disabled = !effectiveTabSettings.isActive;

    const remaining = remainingTimeForPopup ?? currentInterval;
    if (!effectiveTabSettings.isActive) {
        stopCountdownDisplay();
    } else if (isPaused) {
        stopCountdownDisplay();
        if (countdownTimerEl) {
            countdownTimerEl.textContent = formatTime(remaining);
            countdownTimerEl.style.display = 'block';
        }
        if (timerDisplaySection) timerDisplaySection.style.display = 'block';
    } else {
        startOrUpdateCountdownDisplay(remaining, currentTabId);
    }
}

/**
 * Fetch the current global settings (from sync storage) and per-tab state (from the
 * background service worker, via sendMessageWithRetry), then call updateUIDisplay to render
 * the popup. Migrates existing users whose stored settings predate the 'auto' theme option
 * (no theme key) to 'dark'. Ignore stale replies. Keep the last known
 * state and retry after a messaging outage, even with no running countdown.
 * @param {number} currentTabId - The active tab id to fetch and render state for.
 * @returns {Promise<void>}
 */
export async function fetchAndUpdateUIPopup(currentTabId) {
    if (!currentTabId) return;
    const request = ++latestRequest;
    if (stateRetryTimer !== null) clearTimeout(stateRetryTimer);
    stateRetryTimer = null;
    try {
        const [globalData, response] = await Promise.all([
            chrome.storage.sync.get('globalSettings'),
            sendMessageWithRetry({ action: 'getTabState', tabId: currentTabId })
        ]);
        if (request !== latestRequest) return;
        if (!response?.settings) throw new Error('Missing tab state');
        // An existing profile without a theme predates the 'auto' default.
        const prefs = globalData.globalSettings
            ? { theme: 'dark', ...globalData.globalSettings }
            : { theme: 'auto', defaultSoundEnabled: false };
        updateUIDisplay(response.settings, prefs, response.remainingTimeForPopup, currentTabId);
    } catch (error) {
        if (request !== latestRequest) return;
        console.error('Error fetching popup state:', error.message);
        stateRetryTimer = setTimeout(() => fetchAndUpdateUIPopup(currentTabId), 5000);
        if (statusMessageEl) statusMessageEl.textContent = t('popup_tab_error');
    }
}
