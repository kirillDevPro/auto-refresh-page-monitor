/**
 * Orchestrates the options page after DOMContentLoaded.
 *
 * Queries settings-page DOM elements, coalesces storage-change reloads for sync prefs and local
 * rule lists, loads global settings, and initializes the UI modules. The General-tab wiring includes the global
 * smart-pause checkbox and threads it through settings load, handler setup, and profile import.
 */
import { initializeTabs } from './settings.tabs.js';
import {
    loadGlobalSettings,
    setupGeneralSettingsHandlers
} from './settings.global.js';
import { setupUrlRulesHandlers } from './settings.urlRules.js';
import {
    initializeScheduledRefreshesUI,
    refreshAfterMutation
} from './settings.scheduledRefreshes.js';
import { initializeStatisticsUI } from './settings.statistics.js';
import { setupProfileHandlers } from './settings.profiles.js';
import { initializeActivityLogUI, loadActivityLog } from './settings.activityLog.js';
import { initializeShortcutsUI } from './settings.shortcuts.js';

/**
 * Initialize the options page once its DOM is available.
 * @returns {void}
 */
document.addEventListener('DOMContentLoaded', () => {
    // General-tab controls, including smart pause (pauseWhileActiveEnabled).
    const themeSelect = document.getElementById('theme-select');
    const languageSelect = document.getElementById('language-select');
    const globalSoundNotificationCheckbox = document.getElementById('global-sound-notification');
    const autoRestoreTimersCheckbox = document.getElementById('auto-restore-timers');
    const bypassCacheOnRefreshCheckbox = document.getElementById('bypass-cache-on-refresh');
    const intervalJitterEnabledCheckbox = document.getElementById('interval-jitter-enabled');
    const intervalJitterPercentButtons = document.getElementById('interval-jitter-percent');
    const autoRecoverEnabledCheckbox = document.getElementById('auto-recover-enabled');
    const pauseWhileActiveEnabledCheckbox = document.getElementById('pause-while-active-enabled');

    // URL Rules
    const whitelistUrlsTextarea = document.getElementById('whitelist-urls');
    const blacklistUrlsTextarea = document.getElementById('blacklist-urls');
    const saveUrlPatternsButton = document.getElementById('save-url-patterns');

    // Scheduled Refreshes; add/edit happens in the schedule modal.
    const addScheduledRefreshButton = document.getElementById('add-scheduled-refresh');
    const scheduledListUl = document.getElementById('scheduled-list-ul');

    // Profiles
    const exportProfilesButton = document.getElementById('export-profiles');
    const importProfilesInput = document.getElementById('import-profiles-input');
    const importProfilesButton = document.getElementById('import-profiles');

    // Activity Log
    const clearLogButton = document.getElementById('clear-log');
    const logContainer = document.getElementById('log-container');

    const reloadSettings = () => loadGlobalSettings(
        themeSelect, globalSoundNotificationCheckbox, autoRestoreTimersCheckbox, bypassCacheOnRefreshCheckbox,
        whitelistUrlsTextarea, blacklistUrlsTextarea,
        refreshAfterMutation, loadActivityLog, languageSelect,
        intervalJitterEnabledCheckbox, intervalJitterPercentButtons, autoRecoverEnabledCheckbox,
        pauseWhileActiveEnabledCheckbox
    );

    // Coalesced settings reload listener and initial load.
    let _settingsReloadTimer = null;
    chrome.storage.onChanged.addListener((changes, namespace) => {
        if (namespace === 'local' && changes.activityLogs) loadActivityLog();
        // Prefs change in sync.globalSettings; rule lists change in local.globalLists.
        // Coalesce the two notifications from a mixed profile import.
        if ((namespace === 'sync' && changes.globalSettings) || (namespace === 'local' && changes.globalLists)) {
            if (_settingsReloadTimer) clearTimeout(_settingsReloadTimer);
            _settingsReloadTimer = setTimeout(() => {
                _settingsReloadTimer = null;
                reloadSettings();
            }, 150);
        }
    });
    
    // Initialize tab switching
    initializeTabs(); 

    // Initial load of settings and setup of general settings handlers.
    reloadSettings().then(() => {
        setupGeneralSettingsHandlers(themeSelect, globalSoundNotificationCheckbox, autoRestoreTimersCheckbox, bypassCacheOnRefreshCheckbox, languageSelect, intervalJitterEnabledCheckbox, intervalJitterPercentButtons, autoRecoverEnabledCheckbox, pauseWhileActiveEnabledCheckbox);
        setupUrlRulesHandlers(saveUrlPatternsButton, whitelistUrlsTextarea, blacklistUrlsTextarea);
        initializeScheduledRefreshesUI({
            addScheduledRefreshButton,
            scheduledListUl,
            schedulesCountElement: document.getElementById('schedules-count')
        });
        setupProfileHandlers(exportProfilesButton, importProfilesButton, importProfilesInput, reloadSettings);
        initializeActivityLogUI({ logContainer, clearLogButton });
        
        // Initialize the statistics module
        initializeStatisticsUI();

        // Populate the keyboard-shortcuts card with the live bindings (descriptions are static data-i18n).
        initializeShortcutsUI();
    });
});
