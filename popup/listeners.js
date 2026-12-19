// Refresh the current tab when storage or the system theme changes.
import { fetchAndUpdateUIPopup } from './ui.js';

/**
 * Register a chrome.storage.onChanged listener that refetches the popup UI when the
 * current tab's persisted state changes. Refetches on a write to local `tab_{id}` or
 * `tab_{id}_remainingTime`, `tab_{id}_lastArmed`, or to `sync.globalSettings`; ignores changes when there is
 * no current tab.
 * @param {() => (number|undefined)} getCurrentTabId - Returns the active tab id, or falsy if none.
 */
export function setupStorageChangeListener(getCurrentTabId) {
    chrome.storage.onChanged.addListener((changes, namespace) => {
        const currentTabId = getCurrentTabId();
        if (!currentTabId) return;
        const key = `tab_${currentTabId}`;
        if ((namespace === 'local' && (changes[key] || changes[key + '_remainingTime'] || changes[key + '_lastArmed'])) ||
            (namespace === 'sync' && changes.globalSettings)) {
            return fetchAndUpdateUIPopup(currentTabId);
        }
    });
}

// Re-applies the theme when the OS color scheme changes (prefers-color-scheme). A full refetch
// keeps the dark-theme class in sync via resolveTheme inside updateUIDisplay — for explicit
// light/dark the theme does not move (resolveTheme returns that value), for 'auto' it follows the OS.
/**
 * Register a prefers-color-scheme media-query listener that refetches the popup UI on OS
 * scheme change, so resolveTheme re-syncs the dark-theme class while theme==='auto'.
 * @param {() => (number|undefined)} getCurrentTabId - Returns the active tab id, or falsy if none.
 */
export function setupSystemThemeChangeListener(getCurrentTabId) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        const currentTabId = getCurrentTabId();
        if (currentTabId) fetchAndUpdateUIPopup(currentTabId);
    });
}
