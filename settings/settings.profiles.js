/** Validate settings profiles before changing either store or the live UI. */
import { getGlobalSettings, pickGlobalSettings, saveAndApplyGlobalSettings } from './settings.global.js';
import { showToast } from './modal.js';
import { isSupportedLanguage, t } from './chromeI18n.js';
import { hasWebNavigationPermission } from './permissions.js';
import { isValidSchedulePattern, isValidScheduleInterval } from './scheduleUtils.js';
import { MAX_SCHEDULES } from './settings.scheduledRefreshes.js';
import { REFRESH_MODES } from './refreshModes.js';
import { JITTER_MODES } from './jitterModes.js';
import { RECOVER_MODES } from './recoverModes.js';
import { validFilter } from './settings.urlRules.js';

/** Percentages may be fractional for a saved interval range. */
function isPercent(value) {
    return Number.isFinite(value) && value >= 0 && value <= 100;
}

/**
 * Old profiles could match a literal prefix of a web scheme, including
 * the empty prefix. Preserve that spelling without allowing arbitrary
 * invalid URLs ending in a wildcard or changing the new-rule editor.
 */
function isProfilePattern(pattern) {
    if (isValidSchedulePattern(pattern)) return true;
    if (typeof pattern !== 'string' || !pattern.endsWith('*')) return false;
    const prefix = pattern.slice(0, -1);
    return ['http://', 'https://'].some(scheme => scheme.startsWith(prefix));
}

/** Older exports may omit individual mode settings, which inherit global defaults. */
function validRules(rules) {
    if (!Array.isArray(rules) || rules.length > MAX_SCHEDULES) return false;
    const ids = new Set();
    for (const rule of rules) {
        if (typeof rule?.id !== 'string' || !rule.id.trim() || ids.has(rule.id)) return false;
        ids.add(rule.id);
        if (!isProfilePattern(rule.url) || !isValidScheduleInterval(rule.interval) ||
            typeof rule.enabled !== 'boolean') return false;
        if (rule.jitterPercent !== undefined && !isPercent(rule.jitterPercent)) return false;
        for (const [key, modes] of [['refreshMode', REFRESH_MODES], ['jitterMode', JITTER_MODES], ['recoverMode', RECOVER_MODES]]) {
            if (rule[key] !== undefined && !modes.some(mode => mode.value === rule[key])) return false;
        }
    }
    return true;
}

/** Ignore unknown top-level fields, but reject an invalid known field atomically. */
function readProfile(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const profile = pickGlobalSettings(data);
    if (!Object.keys(profile).length) return null;
    for (const [key, value] of Object.entries(profile)) {
        switch (key) {
            case 'theme':
                if (!['auto', 'light', 'dark'].includes(value)) return null;
                break;
            case 'language':
                if (value !== null && !isSupportedLanguage(value)) return null;
                break;
            case 'intervalJitterPercent':
                if (!isPercent(value)) return null;
                break;
            case 'whitelist':
            case 'blacklist':
                if (!Array.isArray(value) || !value.every(validFilter)) return null;
                break;
            case 'scheduledRefreshes':
                if (!validRules(value)) return null;
                break;
            default:
                if (typeof value !== 'boolean') return null;
        }
    }
    return profile;
}

/** Import has no user gesture for a permission prompt. Only adjust imported fields. */
async function restrictImportedRecovery(profile) {
    const rules = profile.scheduledRefreshes || [];
    if (!profile.autoRecoverEnabled && !rules.some(rule => rule.recoverMode === 'on')) return false;
    if (await hasWebNavigationPermission()) return false;
    if (profile.autoRecoverEnabled) profile.autoRecoverEnabled = false;
    for (const rule of rules) {
        if (rule.recoverMode === 'on') rule.recoverMode = 'off';
    }
    return true;
}

/** Export a snapshot, or apply a valid partial profile and refresh the options page. */
export function setupProfileHandlers(exportProfilesButton, importProfilesButton, importProfilesInput, reloadSettings) {
    if (exportProfilesButton) {
        exportProfilesButton.addEventListener('click', () => {
            const content = JSON.stringify(getGlobalSettings(), null, 2);
            const blob = new Blob([content], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'pages-auto-updater-settings.json';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            showToast(t('profile_exported'), 'success');
        });
    }

    if (!importProfilesButton || !importProfilesInput) return;
    importProfilesButton.addEventListener('click', () => importProfilesInput.click());
    importProfilesInput.addEventListener('change', (event) => {
        const file = event.target.files[0];
        if (!file) return;
        importProfilesInput.value = '';
        const reader = new FileReader();
        reader.onerror = () => showToast(t('profile_import_error'), 'error');
        reader.onload = async (e) => {
            try {
                const profile = readProfile(JSON.parse(e.target.result));
                if (!profile) {
                    showToast(t('profile_invalid'), 'error');
                    return;
                }
                const downgraded = await restrictImportedRecovery(profile);
                if (!await saveAndApplyGlobalSettings(profile)) return;
                await reloadSettings();
                showToast(t('profile_imported'), 'success');
                if (downgraded) showToast(t('recover_permission_denied'), 'info');
            } catch (error) {
                console.error('Error importing settings:', error);
                showToast(t('profile_import_error'), 'error');
            }
        };
        reader.readAsText(file);
    });
}
