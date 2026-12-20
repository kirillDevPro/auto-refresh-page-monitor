// settings.urlRules.js — Settings page: whitelist/blacklist URL-pattern editor.
// Wires the "Save URL patterns" button to parse both textareas (one trimmed,
// non-empty pattern per line) into global settings, then persist and apply them.
import { saveAndApplyGlobalSettings } from './settings.global.js';
import { showToast } from './modal.js';
import { t } from './chromeI18n.js';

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
        saveUrlPatternsButton.addEventListener('click', async () => {
            const fields = { whitelist: whitelistUrlsTextarea, blacklist: blacklistUrlsTextarea };
            const patch = {};
            const submitted = {};
            for (const [key, input] of Object.entries(fields)) {
                if (input.value !== input.defaultValue) {
                    submitted[key] = input.value;
                    patch[key] = input.value.split('\n').map(s => s.trim()).filter(Boolean);
                }
            }
            if (Object.keys(patch).length && !await saveAndApplyGlobalSettings(patch)) return;
            for (const [key, lines] of Object.entries(patch)) {
                const input = fields[key];
                input.defaultValue = lines.join('\n');
                if (input.value === submitted[key]) input.value = input.defaultValue;
            }
            showToast(t('url_rules_saved'), 'success');
        });
    }
}
