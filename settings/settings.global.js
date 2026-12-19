/**
 * Manages the options page General tab and its hybrid-stored global settings.
 *
 * Holds the in-memory globalSettings object, loads and saves sync preferences plus local rule lists,
 * resolves the display theme, populates language choices, and wires controls for sound, auto-restore,
 * cache bypass, interval jitter, auto-recovery, smart pause, and language.
 */
import { setLanguage, getCurrentLanguage, showLanguageChangeNotification, getAvailableLanguages, t } from './chromeI18n.js';
import { showToast } from './modal.js';
import { confirmAndRequestWebNavigation, hasWebNavigationPermission } from './permissions.js';

/**
 * Fresh installs use these values. Existing users keep the migration
 * defaults applied by readAndApplyGlobalSettings.
 */
const DEFAULTS = {
    theme: 'auto', // 'auto' = follow the system theme (default for fresh installs)
    language: null, // Interface language (null = auto-detect)
    defaultSoundEnabled: false,
    autoRestoreTimers: true, // Auto-restart timers after a browser restart
    bypassCacheOnRefresh: false, // Hard refresh (bypassing the cache), off by default.
    intervalJitterEnabled: true, // Interval randomization, on by default for fresh installs.
    intervalJitterPercent: 20, // Jitter strength, % (duplicate of DEFAULT_JITTER_PERCENT from background/constants.js)
    autoRecoverEnabled: false, // Auto-recover a tab whose load failed or hung; opt-in and needs webNavigation.
    pauseWhileActiveEnabled: true, // Skip a refresh while the user is active (chrome.idle); on by default for everyone.
    whitelist: [],
    blacklist: [],
    scheduledRefreshes: []
};

let globalSettings = { ...DEFAULTS };
let settingsQueue = Promise.resolve();

/** Keep local edits, imports and storage change reloads in invocation order. */
function enqueueSettings(operation) {
    const result = settingsQueue.then(operation);
    settingsQueue = result.catch(() => {});
    return result;
}

/**
 * Global settings keys stored in chrome.storage.sync.globalSettings.
 *
 * Keep this identical to background/settings.js so every preference is saved and migrated through
 * the same storage area in both module trees.
 * @type {string[]}
 */
const SYNC_KEYS = ['theme', 'language', 'defaultSoundEnabled', 'autoRestoreTimers', 'bypassCacheOnRefresh', 'intervalJitterEnabled', 'intervalJitterPercent', 'autoRecoverEnabled', 'pauseWhileActiveEnabled'];
/**
 * Global settings keys stored in chrome.storage.local.globalLists because they can exceed sync quota.
 * @type {string[]}
 */
const LOCAL_KEYS = ['whitelist', 'blacklist', 'scheduledRefreshes'];
/**
 * Return a shallow copy of obj containing only the given keys whose value is defined.
 * @param {Object} obj - Source object.
 * @param {string[]} keys - Keys to keep (SYNC_KEYS or LOCAL_KEYS).
 * @returns {Object} New object with the selected, defined keys.
 */
function pickKeys(obj, keys) {
    const out = {};
    for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
    return out;
}

/**
 * Resolve the effective display theme. 'auto' follows the OS color scheme
 * (prefers-color-scheme); 'light'/'dark' are returned as-is.
 * Intentionally duplicated in popup/ui.js - popup and settings are separate
 * module trees and deliberately share no code; keep both copies in sync.
 * @param {('auto'|'light'|'dark')} theme
 * @returns {('light'|'dark')}
 */
function resolveTheme(theme) {
    if (theme === 'auto') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    return theme;
}

// --- DOM Elements (passed as arguments or direct access if module handles them) ---
// These will be passed to functions that need them from settings.js initially

// --- Populate Language Select ---
/**
 * Fill a language <select> with the available interface languages, preserving
 * the currently selected value across the rebuild. No-op if the element is null.
 * @param {HTMLSelectElement|null} languageSelect
 * @returns {void}
 */
function populateLanguageSelect(languageSelect) {
    if (!languageSelect) return;

    // Save the currently selected language
    const currentValue = languageSelect.value;

    // Clear the existing options
    languageSelect.innerHTML = '';

    // Get the available languages and create the options
    const availableLanguages = getAvailableLanguages();
    availableLanguages.forEach(lang => {
        const option = document.createElement('option');
        option.value = lang.code;
        option.textContent = lang.name;
        languageSelect.appendChild(option);
    });
    
    // Restore the selected language
    if (currentValue) {
        languageSelect.value = currentValue;
    }
}

/** Serialize storage reads with edits so a late read cannot revert a save. */
export function loadGlobalSettings(...controls) {
    return enqueueSettings(() => readAndApplyGlobalSettings(...controls));
}

/**
 * Load globalSettings from hybrid storage and apply it to the General-tab UI.
 * Merges sync.globalSettings (small prefs) with local.globalLists (rule lists),
 * displaying legacy lists while the worker migrates them to local storage.
 * Applies existing-user migrations so jitter defaults on only for fresh
 * installs, theme 'auto' applies only to fresh installs, and auto-recovery stays off unless
 * explicitly enabled. Then
 * reflects every value onto the passed-in DOM controls and invokes the two
 * injected render callbacks. DOM/callback arguments are optional (null-guarded).
 * @param {HTMLSelectElement} [themeSelect]
 * @param {HTMLInputElement} [globalSoundNotificationCheckbox]
 * @param {HTMLInputElement} [autoRestoreTimersCheckbox]
 * @param {HTMLInputElement} [bypassCacheOnRefreshCheckbox]
 * @param {HTMLTextAreaElement} [whitelistUrlsTextarea]
 * @param {HTMLTextAreaElement} [blacklistUrlsTextarea]
 * @param {Function} [renderScheduledRefreshesFunc] - Re-renders the scheduled-refresh list.
 * @param {Function} [loadActivityLogFunc] - Loads the activity log.
 * @param {HTMLSelectElement|null} [languageSelect]
 * @param {HTMLInputElement|null} [intervalJitterEnabledCheckbox]
 * @param {HTMLElement|null} [intervalJitterPercentButtons] - Container of .jitter-percent-btn presets.
 * @param {HTMLInputElement|null} [autoRecoverEnabledCheckbox] - Global auto-recovery on/off toggle.
 * @param {HTMLInputElement|null} [pauseWhileActiveEnabledCheckbox] - Global smart-pause on/off toggle.
 * @returns {Promise<void>}
 */
async function readAndApplyGlobalSettings(
    themeSelect,
    globalSoundNotificationCheckbox,
    autoRestoreTimersCheckbox,
    bypassCacheOnRefreshCheckbox,
    whitelistUrlsTextarea,
    blacklistUrlsTextarea,
    renderScheduledRefreshesFunc, // Function to call
    loadActivityLogFunc,         // Function to call
    languageSelect = null,       // Language select element
    intervalJitterEnabledCheckbox = null,  // Jitter on/off toggle
    intervalJitterPercentButtons = null,   // Jitter strength (%) preset buttons container
    autoRecoverEnabledCheckbox = null,     // Auto-recovery on/off toggle
    pauseWhileActiveEnabledCheckbox = null // Smart-pause on/off toggle
) {
    // Hybrid storage: small prefs in sync.globalSettings (cross-device), large
    // rule lists in local.globalLists (sync is limited to 8KB per item). Merge both parts.
    // Let the worker own migration. Reading the legacy lists here avoids a
    // second writer racing an options save or a concurrent worker bootstrap.
    const [syncData, localData] = await Promise.all([
        chrome.storage.sync.get('globalSettings'),
        chrome.storage.local.get('globalLists')
    ]);
    const syncPart = syncData.globalSettings || {};
    const listsPart = localData.globalLists || pickKeys(syncPart, LOCAL_KEYS);
    globalSettings = {
        ...DEFAULTS,
        ...pickKeys(syncPart, SYNC_KEYS),     // Synced prefs
        // Ensure arrays are always arrays even if loaded data is missing them
        whitelist: Array.isArray(listsPart.whitelist) ? listsPart.whitelist.filter(s => typeof s === 'string') : [],
        blacklist: Array.isArray(listsPart.blacklist) ? listsPart.blacklist.filter(s => typeof s === 'string') : [],
        scheduledRefreshes: Array.isArray(listsPart.scheduledRefreshes)
            ? listsPart.scheduledRefreshes.filter(rule => typeof rule?.url === 'string') : []
    };

    // Same rule as background/settings.js: jitter on by default only for fresh installs; existing
    // users (no intervalJitterEnabled key yet) stay off so the toggle reflects their real state.
    if (syncData.globalSettings && !('intervalJitterEnabled' in syncPart)) {
        globalSettings.intervalJitterEnabled = false;
    }

    // Same migration as in background/settings.js: theme 'auto' is the default only
    // for fresh installs; existing users with no theme key stay on 'dark' so an update
    // does not change their appearance.
    if (syncData.globalSettings && !('theme' in syncPart)) {
        globalSettings.theme = 'dark';
    }

    // Same migration as in background/settings.js: auto-recovery stays off for existing users (no
    // autoRecoverEnabled key) so an update neither starts reloading their tabs nor prompts for the
    // webNavigation permission unasked. Fresh installs default to false too.
    if (syncData.globalSettings && !('autoRecoverEnabled' in syncPart)) {
        globalSettings.autoRecoverEnabled = false;
    }

    // Smart pause defaults ON for EVERYONE (fresh installs and existing users alike) by product
    // decision: unlike jitter/theme/auto-recover above, there is deliberately NO migration guard here,
    // so an existing user with no pauseWhileActiveEnabled key inherits the `true` default.

    if (themeSelect) themeSelect.value = globalSettings.theme;
    document.body.classList.toggle('dark-theme', resolveTheme(globalSettings.theme) === 'dark');
    if (globalSoundNotificationCheckbox) globalSoundNotificationCheckbox.checked = globalSettings.defaultSoundEnabled || false;
    if (autoRestoreTimersCheckbox) autoRestoreTimersCheckbox.checked = globalSettings.autoRestoreTimers !== false; // Default true
    if (bypassCacheOnRefreshCheckbox) bypassCacheOnRefreshCheckbox.checked = globalSettings.bypassCacheOnRefresh === true; // Default false
    if (intervalJitterEnabledCheckbox) intervalJitterEnabledCheckbox.checked = globalSettings.intervalJitterEnabled === true; // On for fresh installs; existing users migrated to off
    // Reflect the auto-recover checkbox as checked only when the setting is on AND the optional
    // webNavigation permission is actually granted. Otherwise recovery is inert (no listeners registered),
    // so showing it "on" would lie - e.g. when autoRecoverEnabled synced from another device where the
    // permission was granted, or the user revoked it in chrome://extensions. Display-only: the stored
    // value is left untouched (mutating it would fight cross-device sync); re-checking re-requests it.
    if (autoRecoverEnabledCheckbox) {
        autoRecoverEnabledCheckbox.checked = globalSettings.autoRecoverEnabled === true && (await hasWebNavigationPermission());
    }
    // Smart pause needs no extra permission (chrome.idle is declared in the manifest), so the checkbox
    // simply reflects the stored flag. On by default for everyone (no migration guard).
    if (pauseWhileActiveEnabledCheckbox) pauseWhileActiveEnabledCheckbox.checked = globalSettings.pauseWhileActiveEnabled === true;
    if (intervalJitterPercentButtons) {
        const jitterPct = Number(globalSettings.intervalJitterPercent ?? 20);
        intervalJitterPercentButtons.querySelectorAll('.jitter-percent-btn').forEach(btn => {
            btn.classList.toggle('active', Number(btn.dataset.percent) === jitterPct);
        });
    }
    // A preference change also triggers a reload. Only replace URL drafts
    // when the corresponding saved list has actually changed.
    for (const [field, patterns] of [[whitelistUrlsTextarea, globalSettings.whitelist],
        [blacklistUrlsTextarea, globalSettings.blacklist]]) {
        if (!field) continue;
        const text = patterns.join('\n');
        if (field.defaultValue !== text) {
            field.defaultValue = text;
            field.value = text;
        }
    }
    
    // Populate the language dropdown and set the selected language
    if (languageSelect) {
        populateLanguageSelect(languageSelect);
        const savedLanguage = globalSettings.language || getCurrentLanguage();
        languageSelect.value = savedLanguage;
    }

    if (renderScheduledRefreshesFunc) renderScheduledRefreshesFunc();
    if (loadActivityLogFunc) loadActivityLogFunc();
}

/**
 * Save just the edited fields, based on the latest value in each affected
 * store. Capture caller-owned values now, before another handler can edit them.
 * @param {object} changes - Preferences and/or lists to replace.
 * @returns {Promise<boolean>} True after all required writes succeed.
 */
export function saveAndApplyGlobalSettings(changes) {
    const patch = structuredClone(pickKeys(changes, [...SYNC_KEYS, ...LOCAL_KEYS]));
    return enqueueSettings(() => persistSettings(patch));
}

/**
 * Apply a rule edit to the latest list inside the same queue as other saves.
 * @param {(rules: object[]) => object[]} edit - Return the replacement rules.
 * @returns {Promise<boolean>}
 */
export function saveScheduledRefreshes(edit) {
    return enqueueSettings(() => persistSettings({}, edit));
}

/** Read the local lists, falling back to the legacy sync copy until migration. */
async function readLists(prefs) {
    const { globalLists } = await chrome.storage.local.get('globalLists');
    if (globalLists) return globalLists;
    const source = prefs ?? (await chrome.storage.sync.get('globalSettings')).globalSettings;
    return pickKeys(source || {}, LOCAL_KEYS);
}

/** Storage can reorder object keys, but list order and primitive types matter. */
function sameStoredValue(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
        keys.every(key => Object.hasOwn(b, key) && sameStoredValue(a[key], b[key]));
}

/**
 * Keep the only legacy copy until local storage is durable. For a profile
 * spanning both stores, undo a failed second write only if no other page
 * has changed the lists in the meantime.
 */
async function persistSettings(patch, editRules) {
    const syncPatch = pickKeys(patch, SYNC_KEYS);
    const localPatch = pickKeys(patch, LOCAL_KEYS);
    let prefs, previousLists, lists;
    try {
        if (Object.keys(syncPatch).length) {
            const { globalSettings: stored } = await chrome.storage.sync.get('globalSettings');
            prefs = { ...(stored || pickKeys(DEFAULTS, SYNC_KEYS)), ...syncPatch };
        }
        if (editRules || Object.keys(localPatch).length) {
            previousLists = await readLists(prefs);
            if (editRules) {
                localPatch.scheduledRefreshes = editRules(previousLists.scheduledRefreshes || []);
            }
            lists = { ...pickKeys(DEFAULTS, LOCAL_KEYS), ...previousLists, ...localPatch };
            await chrome.storage.local.set({ globalLists: lists });
        }
        if (prefs) {
            // A preference-only save leaves any unmigrated legacy lists intact.
            if (lists) for (const key of LOCAL_KEYS) delete prefs[key];
            try {
                await chrome.storage.sync.set({ globalSettings: prefs });
            } catch (error) {
                if (lists) {
                    const { globalLists } = await chrome.storage.local.get('globalLists');
                    if (sameStoredValue(globalLists, lists)) {
                        await chrome.storage.local.set({ globalLists: { ...pickKeys(DEFAULTS, LOCAL_KEYS), ...previousLists } });
                    }
                }
                throw error;
            }
        }
    } catch (error) {
        console.error('Failed to save global settings:', error);
        showToast(t('settings_save_error'), 'error');
        return false;
    }
    const saved = { ...syncPatch, ...localPatch };
    globalSettings = { ...globalSettings, ...saved };
    chrome.runtime.sendMessage({ action: 'globalSettingsUpdated', newSettings: saved })
        .catch(() => { /* storage.onChanged also notifies the worker. */ });
    return true;
}

/**
 * Attach change handlers to every General-tab control. Each handler saves its own
 * field and reflects the persisted value, including after a failure. Also registers
 * a prefers-color-scheme listener that live-updates the body theme while theme==='auto',
 * and reloads the interface language on change.
 * All arguments are optional and null-guarded.
 * @param {HTMLSelectElement} [themeSelect]
 * @param {HTMLInputElement} [globalSoundNotificationCheckbox]
 * @param {HTMLInputElement} [autoRestoreTimersCheckbox]
 * @param {HTMLInputElement} [bypassCacheOnRefreshCheckbox]
 * @param {HTMLSelectElement|null} [languageSelect]
 * @param {HTMLInputElement|null} [intervalJitterEnabledCheckbox]
 * @param {HTMLElement|null} [intervalJitterPercentButtons] - Container of .jitter-percent-btn presets.
 * @param {HTMLInputElement|null} [autoRecoverEnabledCheckbox] - Global auto-recovery toggle (requests the webNavigation permission when checked).
 * @param {HTMLInputElement|null} [pauseWhileActiveEnabledCheckbox] - Global smart-pause toggle (no extra permission needed).
 * @returns {void}
 */
export function setupGeneralSettingsHandlers(themeSelect, globalSoundNotificationCheckbox, autoRestoreTimersCheckbox, bypassCacheOnRefreshCheckbox, languageSelect = null, intervalJitterEnabledCheckbox = null, intervalJitterPercentButtons = null, autoRecoverEnabledCheckbox = null, pauseWhileActiveEnabledCheckbox = null) {
    if (themeSelect) {
        themeSelect.addEventListener('change', async () => {
            await saveAndApplyGlobalSettings({ theme: themeSelect.value });
            themeSelect.value = globalSettings.theme;
            document.body.classList.toggle('dark-theme', resolveTheme(globalSettings.theme) === 'dark');
        });
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
            if (globalSettings.theme === 'auto') {
                document.body.classList.toggle('dark-theme', resolveTheme('auto') === 'dark');
            }
        });
    }

    for (const [control, key] of [
        [globalSoundNotificationCheckbox, 'defaultSoundEnabled'],
        [autoRestoreTimersCheckbox, 'autoRestoreTimers'],
        [bypassCacheOnRefreshCheckbox, 'bypassCacheOnRefresh'],
        [intervalJitterEnabledCheckbox, 'intervalJitterEnabled'],
        [pauseWhileActiveEnabledCheckbox, 'pauseWhileActiveEnabled']
    ]) {
        control?.addEventListener('change', async () => {
            await saveAndApplyGlobalSettings({ [key]: control.checked });
            control.checked = globalSettings[key];
        });
    }
    if (autoRecoverEnabledCheckbox) {
        autoRecoverEnabledCheckbox.addEventListener('change', async () => {
            const enabled = autoRecoverEnabledCheckbox.checked;
            if (enabled && !await confirmAndRequestWebNavigation()) {
                autoRecoverEnabledCheckbox.checked = false;
                showToast(t('recover_permission_denied'), 'info');
                return;
            }
            await saveAndApplyGlobalSettings({ autoRecoverEnabled: enabled });
            autoRecoverEnabledCheckbox.checked = globalSettings.autoRecoverEnabled && await hasWebNavigationPermission();
        });
    }
    if (intervalJitterPercentButtons) {
        intervalJitterPercentButtons.addEventListener('click', async (event) => {
            const button = event.target.closest('.jitter-percent-btn');
            if (!button) return;
            const pct = Number(button.dataset.percent);
            if (!Number.isFinite(pct)) return;
            await saveAndApplyGlobalSettings({ intervalJitterPercent: pct });
            intervalJitterPercentButtons.querySelectorAll('.jitter-percent-btn').forEach(b =>
                b.classList.toggle('active', Number(b.dataset.percent) === globalSettings.intervalJitterPercent));
        });
    }
    if (languageSelect) {
        languageSelect.addEventListener('change', async () => {
            const language = languageSelect.value;
            if (await saveAndApplyGlobalSettings({ language })) {
                await setLanguage(language);
                showLanguageChangeNotification();
            }
            languageSelect.value = globalSettings.language || getCurrentLanguage();
        });
    }
}

/** Return a detached snapshot, including false and null preferences. */
export function getGlobalSettings(key) {
    return structuredClone(key ? globalSettings[key] : globalSettings);
}
