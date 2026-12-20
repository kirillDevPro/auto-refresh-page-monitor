// settings.urlRules.js — Settings page: whitelist/blacklist URL-pattern editor.
// Wires the "Save URL patterns" button to parse both textareas (one trimmed,
// non-empty pattern per line) into global settings, then persist and apply them.
import { saveAndApplyGlobalSettings } from './settings.global.js';
import { showToast } from './modal.js';
import { t } from './chromeI18n.js';

/** Require one nonempty, compilable URL expression in the editor and profiles. */
export function validFilter(pattern) {
    if (typeof pattern !== 'string' || !pattern.trim() || /[\r\n]/.test(pattern)) return false;
    try {
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}

/**
 * Wire the click handler on the "Save URL patterns" button.
 * Save only modified lists, leaving another page's changes to the other list intact.
 * @param {HTMLButtonElement} saveUrlPatternsButton - the save button.
 * @param {HTMLTextAreaElement} whitelistUrlsTextarea - textarea holding whitelist patterns.
 * @param {HTMLTextAreaElement} blacklistUrlsTextarea - textarea holding blacklist patterns.
 * @returns {void}
 */
export function setupUrlRulesHandlers(saveUrlPatternsButton, whitelistUrlsTextarea, blacklistUrlsTextarea) {
    if (saveUrlPatternsButton && whitelistUrlsTextarea && blacklistUrlsTextarea) {
        let pending = {};
        saveUrlPatternsButton.addEventListener('click', async () => {
            const fields = { whitelist: whitelistUrlsTextarea, blacklist: blacklistUrlsTextarea };
            const patch = {};
            const submitted = {};
            for (const [key, input] of Object.entries(fields)) {
                if (input.value !== input.defaultValue || key in pending) {
                    submitted[key] = input.value;
                    const lines = input.value.split('\n').map(s => s.trim());
                    const invalid = lines.findIndex(line => line && !validFilter(line));
                    if (invalid >= 0) {
                        input.focus();
                        showToast(t('invalid_url_pattern').replace('{line}', invalid + 1), 'error');
                        return;
                    }
                    patch[key] = lines.filter(Boolean);
                }
            }
            pending = submitted;
            const saved = !Object.keys(patch).length || await saveAndApplyGlobalSettings(patch);
            if (pending === submitted) pending = {};
            if (!saved) return;
            for (const [key, lines] of Object.entries(patch)) {
                const input = fields[key];
                input.defaultValue = lines.join('\n');
                if (input.value === submitted[key]) input.value = input.defaultValue;
            }
            showToast(t('url_rules_saved'), 'success');
        });
    }
}
