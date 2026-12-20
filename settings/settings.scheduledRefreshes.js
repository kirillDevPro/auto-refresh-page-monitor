/**
 * Renders and manages URL-pattern scheduled-refresh rules in the settings page.
 *
 * Provides search, pagination, add/edit/delete/toggle CRUD, validation, rule-count updates, and
 * recovery-mode display through the shared schedule modal and mode-label helpers.
 */
import { getGlobalSettings, saveScheduledRefreshes } from './settings.global.js';
import { t } from './chromeI18n.js';
import { formatIntervalLong } from './timeFormat.js';
import { showConfirm, showToast } from './modal.js';
import { openScheduleModal } from './scheduleModal.js';
import { refreshModeLabel } from './refreshModes.js';
import { jitterModeLabel } from './jitterModes.js';
import { recoverModeLabel } from './recoverModes.js';
import { escapeHtml } from './htmlUtils.js';
import { normalizeUrl, schedulePatternsOverlap, isValidSchedulePattern, isValidScheduleInterval } from './scheduleUtils.js';

/**
 * Maximum number of scheduled-refresh rules a user may create. Single source of
 * truth: the counter badge, the limit-reached guard, and the localized warning
 * message all derive from this value (the message embeds it via the {max} token).
 */
export const MAX_SCHEDULES = 300;

// Pagination state for the schedules list
let currentSchedulePage = 1;
const schedulesPerPage = 10; // Show 10 schedules per page
let allSchedules = [];
let filteredSchedules = []; // Holds the search-filtered subset
let currentSearchQuery = '';

// DOM Elements that this module will need (passed during setup)
let addScheduledRefreshButton, scheduledListUl;

// Search DOM elements
let schedulesSearchInput, clearSearchBtn, searchResultsInfo;

// Schedules pagination DOM elements
let schedulesPaginationContainer, schedulesPaginationInfoText, schedulesPaginationPages;
let schedulesPaginationFirstBtn, schedulesPaginationPrevBtn, schedulesPaginationNextBtn, schedulesPaginationLastBtn;

// Schedules count badge element
let schedulesCountElement;

/**
 * Wire up the scheduled-refreshes UI: cache DOM references (add button, list,
 * pagination controls, count badge, search input), insert the search-results-info
 * element, attach add/search/pagination event listeners, and do the initial render.
 * @param {Object} elements - DOM references collected by settings.js (addScheduledRefreshButton, scheduledListUl, optional schedulesCountElement).
 * @returns {void}
 */
export function initializeScheduledRefreshesUI(elements) {
    addScheduledRefreshButton = elements.addScheduledRefreshButton;
    scheduledListUl = elements.scheduledListUl;

    // Schedules pagination DOM elements
    schedulesPaginationContainer = document.getElementById('schedules-pagination-container');
    schedulesPaginationInfoText = document.getElementById('schedules-pagination-info-text');
    schedulesPaginationPages = document.getElementById('schedules-pagination-pages');
    schedulesPaginationFirstBtn = document.getElementById('schedules-pagination-first');
    schedulesPaginationPrevBtn = document.getElementById('schedules-pagination-prev');
    schedulesPaginationNextBtn = document.getElementById('schedules-pagination-next');
    schedulesPaginationLastBtn = document.getElementById('schedules-pagination-last');

    // Count badge element - fall back to a direct getElementById lookup for reliability
    schedulesCountElement = elements.schedulesCountElement || document.getElementById('schedules-count');

    // Search DOM elements
    schedulesSearchInput = document.getElementById('schedules-search');
    clearSearchBtn = document.getElementById('clear-search');

    // Create the element that displays search-results info
    if (scheduledListUl && scheduledListUl.parentNode) {
        searchResultsInfo = document.createElement('div');
        searchResultsInfo.className = 'search-results-info';
        searchResultsInfo.style.display = 'none';
        scheduledListUl.parentNode.insertBefore(searchResultsInfo, scheduledListUl);
    }

    if (addScheduledRefreshButton) {
        addScheduledRefreshButton.addEventListener('click', openAddScheduleModal);
    }

    // Search handlers
    if (schedulesSearchInput) {
        schedulesSearchInput.addEventListener('input', handleSearchInput);
        schedulesSearchInput.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                clearSearch();
            }
        });
    }
    if (clearSearchBtn) {
        clearSearchBtn.addEventListener('click', clearSearch);
    }

    // Pagination handlers
    if (schedulesPaginationFirstBtn) {
        schedulesPaginationFirstBtn.addEventListener('click', () => goToSchedulePage(1));
    }
    if (schedulesPaginationPrevBtn) {
        schedulesPaginationPrevBtn.addEventListener('click', () => goToSchedulePage(currentSchedulePage - 1));
    }
    if (schedulesPaginationNextBtn) {
        schedulesPaginationNextBtn.addEventListener('click', () => goToSchedulePage(currentSchedulePage + 1));
    }
    if (schedulesPaginationLastBtn) {
        schedulesPaginationLastBtn.addEventListener('click', () => goToSchedulePage(Math.ceil(getDisplaySchedules().length / schedulesPerPage)));
    }

    refreshAfterMutation();
}

/**
 * Validate schedule data collected from the modal: required fields, interval bounds, a valid
 * http(s) URL / prefix pattern, an exact-duplicate URL (normalized) or a strict pattern overlap with
 * an existing rule (runtime grammar), and the max-schedules limit when adding.
 * @param {Object} data - Candidate schedule data from the modal.
 * @param {string|null} excludeId - Existing rule id to skip during duplicate and overlap checks in edit mode.
 * @param {object[]} [list] - Latest rules when rechecking a queued edit.
 * @returns {string|null} Localized error message when invalid (exact duplicate wins over overlap), otherwise null.
 */
function validateScheduleData(data, excludeId, list = getGlobalSettings('scheduledRefreshes')) {
    if (!data.url) {
        return t('invalid_schedule_url');
    }
    if (!isValidScheduleInterval(data.interval)) {
        return t('schedule_time_hint');
    }

    // Duplicate/overlap checks run only when the URL is new or changed. Editing a rule without
    // changing its URL (an interval/mode/enabled edit) cannot introduce a NEW conflict, and a
    // pre-existing overlap - e.g. from an imported profile, or a rule created before overlap-blocking
    // shipped - must not trap the user out of editing that rule's other fields.
    const editingItem = excludeId ? list.find(i => i.id === excludeId) : null;
    const urlUnchanged = editingItem && editingItem.url === data.url;
    if (!urlUnchanged) {
        // Reject anything that is not a plausible http(s) URL / prefix pattern - garbage that could
        // never match a real tab. Inside the urlUnchanged guard (like the checks below), so a
        // legacy/imported invalid rule can still have its other (non-URL) fields edited.
        if (!isValidSchedulePattern(data.url)) {
            return t('invalid_schedule_url');
        }
        // Two policies, exact-duplicate first (it wins the message regardless of list position):
        //  1. Exact duplicate on the NORMALIZED url (protocol/www/case-insensitive) - existing behavior.
        //  2. Check both schemes for bare hosts using the runtime exact-or-prefix grammar, so a
        //     wildcard rule that would refresh the same page(s) as another rule is refused too.
        const normalizedUrl = normalizeUrl(data.url);
        let overlapItem = null;
        for (const item of list) {
            if (excludeId && item.id === excludeId) continue;
            if (normalizeUrl(item.url) === normalizedUrl) {
                return t('duplicate_schedule_url');
            }
            if (!overlapItem && schedulePatternsOverlap(data.url, item.url)) {
                overlapItem = item;
            }
        }
        if (overlapItem) {
            // Substitute {url} with a callback because replacement strings interpret $&, $', $`,
            // and $n in a raw URL as special patterns and could corrupt the displayed value.
            return t('overlapping_schedule_url').replace('{url}', () => overlapItem.url);
        }
    }

    // The schedule-count limit is enforced only when adding a new rule
    if (!excludeId && list.length >= MAX_SCHEDULES) {
        return t('max_schedules_reached').replace('{max}', MAX_SCHEDULES);
    }

    return null;
}

/** Another options page may have changed the list since the dialog validated its fields. */
function saveRule(data, id = null) {
    return saveScheduledRefreshes(rules => {
        const existing = id === null ? null : rules.find(item => item.id === id);
        if (id !== null && !existing) {
            showToast(t('settings_save_error'), 'error');
            return null;
        }
        const candidate = { ...existing, ...data };
        const error = validateScheduleData(candidate, id, rules);
        if (error) {
            showToast(error, 'error');
            return null;
        }
        if (existing) return rules.map(rule => rule === existing ? candidate : rule);
        let nextId = Date.now();
        while (rules.some(rule => rule.id === String(nextId))) nextId++;
        return [...rules, { ...data, id: String(nextId) }];
    });
}

/**
 * Open the schedule modal in add mode; on confirm, append a new rule (with a
 * timestamp-based id and the chosen url/interval/enabled/refreshMode/jitterMode/recoverMode) to
 * the global settings, persist+apply, reset to page 1, and re-render. (The modal itself requests
 * the webNavigation permission when recoverMode is set to 'on', reverting to 'default' on denial.)
 * @returns {Promise<void>}
 */
async function openAddScheduleModal() {
    const result = await openScheduleModal({
        isEdit: false,
        initial: { url: '', interval: 300, enabled: true, refreshMode: 'default', jitterMode: 'default', recoverMode: 'default' },
        validate: (data) => validateScheduleData(data, null),
    });
    if (!result) return;

    if (await saveRule(result)) {
        currentSchedulePage = 1;
        refreshAfterMutation();
    }
}

/**
 * Open the schedule modal in edit mode for the rule with the given id; on confirm,
 * merge the edited url/interval/enabled/refreshMode/jitterMode/recoverMode back into the existing
 * rule, persist+apply, and re-render. No-op if the id is not found.
 * @param {string} id - The id of the scheduled-refresh rule to edit.
 * @returns {Promise<void>}
 */
async function openEditScheduleModal(id) {
    const currentSettings = getGlobalSettings();
    const item = (currentSettings.scheduledRefreshes || []).find(i => i.id === id);
    if (!item) return;

    const initial = {
        url: item.url,
        interval: item.interval,
        enabled: item.enabled,
        refreshMode: item.refreshMode || 'default',
        jitterMode: item.jitterMode || 'default',
        recoverMode: item.recoverMode || 'default',
    };
    const result = await openScheduleModal({
        isEdit: true,
        initial,
        validate: (data) => validateScheduleData(data, id),
    });
    if (!result) return;

    // Keep unrelated fields changed in another page while this dialog was open.
    const changes = Object.fromEntries(Object.entries(result).filter(([key, value]) => initial[key] !== value));
    if (Object.keys(changes).length && await saveRule(changes, id)) {
        refreshAfterMutation();
    }
}

/**
 * Handle input in the search box: trim the query, run a search and show the clear
 * button when non-empty, otherwise clear the search.
 * @param {Event} e - The input event from the search field.
 */
function handleSearchInput(e) {
    currentSearchQuery = e.target.value.trim();
    if (clearSearchBtn) clearSearchBtn.style.display = currentSearchQuery ? 'block' : 'none';
    currentSchedulePage = 1;
    renderScheduledRefreshes();
}

/**
 * Clear the active search: reset the input and query state, hide the clear button and
 * search-results info, reset to page 1, and re-render the full list.
 * @returns {void}
 */
function clearSearch() {
    if (schedulesSearchInput) schedulesSearchInput.value = '';
    if (clearSearchBtn) clearSearchBtn.style.display = 'none';
    if (searchResultsInfo) searchResultsInfo.style.display = 'none';

    currentSearchQuery = '';
    filteredSchedules = [];
    currentSchedulePage = 1;
    renderScheduledRefreshes();
}

/**
 * Render the search-results info line: a "no results" message when nothing matched,
 * otherwise a localized "found N of M" summary.
 * @param {string} query - The search query (used in the no-results message).
 * @param {number} foundCount - Number of matching schedules.
 * @param {number} totalCount - Total number of schedules.
 */
function updateSearchResultsInfo(query, foundCount, totalCount) {
    if (!searchResultsInfo) return;

    if (foundCount === 0) {
        searchResultsInfo.textContent = t('no_search_results').replace('{query}', () => query);
    } else {
        searchResultsInfo.textContent = t('search_results')
            .replace('{count}', foundCount)
            .replace('{total}', totalCount);
    }
    searchResultsInfo.style.display = 'block';
}

/**
 * Return the schedules to display, NEWEST-first: the filtered subset when a search is active,
 * otherwise the full list, reversed on a COPY. New rules are appended to storage, so reversing
 * shows the latest additions on top while editing a rule leaves its stored position unchanged.
 *
 * The .slice() is required: this accessor is called several times per render/pagination cycle,
 * so an in-place .reverse() on the shared view array (allSchedules / filteredSchedules) would
 * flip it back and forth between calls. (Stored order is safe regardless - getGlobalSettings
 * returns a deep copy - but the view arrays are reused.)
 * @returns {Object[]} A newest-first copy of the schedules currently being displayed.
 */
function getDisplaySchedules() {
    return (currentSearchQuery ? filteredSchedules : allSchedules).slice().reverse();
}

/** Rebuild the page from the current search and the latest loaded list. */
function renderScheduledRefreshes() {
    if (!scheduledListUl) return;
    scheduledListUl.innerHTML = '';
    if (currentSearchQuery) {
        const query = currentSearchQuery.toLowerCase();
        filteredSchedules = allSchedules.filter(rule => rule.url.toLowerCase().includes(query));
        updateSearchResultsInfo(currentSearchQuery, filteredSchedules.length, allSchedules.length);
    } else if (searchResultsInfo) {
        searchResultsInfo.style.display = 'none';
    }
    const displaySchedules = getDisplaySchedules();
    const displayTotal = displaySchedules.length;
    const totalPages = Math.max(1, Math.ceil(displayTotal / schedulesPerPage));
    currentSchedulePage = Math.min(currentSchedulePage, totalPages);

    if (displayTotal === 0) {
        const li = document.createElement('li');
        li.className = 'no-schedules';
        if (currentSearchQuery) {
            li.textContent = t('no_search_results').replace('{query}', () => currentSearchQuery);
        } else {
            li.textContent = t('no_schedules');
        }
        scheduledListUl.appendChild(li);
        hideSchedulesPagination();
        return;
    }

    // Show pagination when there are more than schedulesPerPage entries
    if (displayTotal > schedulesPerPage) {
        showSchedulesPagination();
        renderSchedulesPagination(displayTotal);
    } else {
        hideSchedulesPagination();
    }

    // Compute the slice range for the current page
    const startIndex = (currentSchedulePage - 1) * schedulesPerPage;
    const endIndex = Math.min(startIndex + schedulesPerPage, displayTotal);
    const pageSchedules = displaySchedules.slice(startIndex, endIndex);

    pageSchedules.forEach(item => {
        const li = document.createElement('li');
        li.dataset.id = item.id;
        const detailsDiv = document.createElement('div');
        detailsDiv.className = 'scheduled-item-details';

        const intervalText = formatIntervalLong(item.interval);

        // Escape the URL first, then highlight the matched text on the already-safe
        // string. This way a user-supplied URL cannot inject HTML (XSS), and <mark> is
        // added only by our own code on top of the escaped text.
        const safeUrl = escapeHtml(item.url);
        let displayUrl = safeUrl;
        if (currentSearchQuery) {
            const safeQuery = escapeHtml(currentSearchQuery);
            const regex = new RegExp(`(${safeQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
            displayUrl = safeUrl.replace(regex, '<mark>$1</mark>');
        }

        const urlDiv = document.createElement('div');
        urlDiv.className = 'url';
        urlDiv.title = item.url;  // Auto-escaped: property assignment, not HTML parsing
        urlDiv.innerHTML = displayUrl;  // escaped text + our own <mark> only

        const metaDiv = document.createElement('div');
        metaDiv.className = 'meta';

        const intervalSpan = document.createElement('span');
        intervalSpan.className = 'interval';
        intervalSpan.textContent = intervalText;

        const modeSpan = document.createElement('span');
        modeSpan.className = 'refresh-mode-badge';
        modeSpan.textContent = refreshModeLabel(item.refreshMode);

        const jitterSpan = document.createElement('span');
        jitterSpan.className = 'jitter-mode-badge';
        jitterSpan.textContent = jitterModeLabel(item.jitterMode);

        const recoverSpan = document.createElement('span');
        recoverSpan.className = 'recover-mode-badge';
        recoverSpan.textContent = recoverModeLabel(item.recoverMode);

        const statusSpan = document.createElement('span');
        statusSpan.className = `status ${item.enabled ? 'enabled' : 'disabled'}`;
        statusSpan.textContent = item.enabled ? t('status_enabled') : t('status_disabled');

        // The " | " separators between segments are drawn in CSS
        // (.meta > span:not(:last-child)::after), so each segment wraps as a whole
        // unit and a wrapped line never starts with a stray separator.
        metaDiv.appendChild(intervalSpan);
        metaDiv.appendChild(modeSpan);
        metaDiv.appendChild(jitterSpan);
        metaDiv.appendChild(recoverSpan);
        metaDiv.appendChild(statusSpan);

        detailsDiv.appendChild(urlDiv);
        detailsDiv.appendChild(metaDiv);
        const actionsDiv = document.createElement('div');
        actionsDiv.className = 'scheduled-item-actions';
        const toggleButton = document.createElement('button');
        toggleButton.textContent = item.enabled ? t('disable') : t('enable');
        toggleButton.className = 'toggle-scheduled-item';
        toggleButton.addEventListener('click', () => toggleScheduledItem(item.id));
        const editButton = document.createElement('button');
        editButton.textContent = t('edit');
        editButton.className = 'edit-scheduled-item';
        editButton.addEventListener('click', () => openEditScheduleModal(item.id));
        const deleteButton = document.createElement('button');
        deleteButton.textContent = t('delete');
        deleteButton.className = 'delete-scheduled-item';
        deleteButton.addEventListener('click', () => deleteScheduledItem(item.id));
        actionsDiv.appendChild(toggleButton);
        actionsDiv.appendChild(editButton);
        actionsDiv.appendChild(deleteButton);
        li.appendChild(detailsDiv);
        li.appendChild(actionsDiv);
        scheduledListUl.appendChild(li);
    });
}

/**
 * Refresh after any local edit, profile import or external storage change.
 * The counter uses the total list size, independent of the current search.
 */
export function refreshAfterMutation() {
    if (!scheduledListUl) return;
    allSchedules = getGlobalSettings('scheduledRefreshes');
    if (schedulesCountElement) {
        const count = allSchedules.length;
        const maxCount = MAX_SCHEDULES;
        schedulesCountElement.textContent = `(${count}/${maxCount})`;
        const danger = count >= maxCount * 0.9;
        schedulesCountElement.classList.toggle('danger', danger);
        schedulesCountElement.classList.toggle('warning', !danger && count >= maxCount * 0.75);
    }
    renderScheduledRefreshes();
}

/**
 * Toggle the enabled state of the rule with the given id, persist+apply, then reconcile the view.
 * No-op if the id is not found.
 * @param {string} id - The id of the scheduled-refresh rule to toggle.
 * @returns {Promise<void>}
 */
async function toggleScheduledItem(id) {
    if (await saveScheduledRefreshes(rules => rules.map(rule =>
        rule.id === id ? { ...rule, enabled: !rule.enabled } : rule))) {
        refreshAfterMutation();
    }
}

/**
 * Ask for confirmation, then delete the rule with the given id and reconcile the view if confirmed.
 * @param {string} id - The id of the scheduled-refresh rule to delete.
 * @returns {Promise<void>}
 */
async function deleteScheduledItem(id) {
    const confirmed = await showConfirm(
        t('delete_schedule_confirm'),
        t('delete_schedule_title'),
        { type: 'danger', confirmText: t('delete'), cancelText: t('cancel') }
    );
    if (confirmed && await saveScheduledRefreshes(rules => rules.filter(rule => rule.id !== id))) {
        refreshAfterMutation();
    }
}

/**
 * Navigate to the given 1-based page of the displayed schedules and re-render.
 * No-op if the page is out of range.
 * @param {number} page - The target page number (1-based).
 * @returns {void}
 */
function goToSchedulePage(page) {
    const displaySchedules = getDisplaySchedules();
    const totalPages = Math.ceil(displaySchedules.length / schedulesPerPage);
    if (page < 1 || page > totalPages) return;

    currentSchedulePage = page;
    renderScheduledRefreshes();
}

/**
 * Render the pagination control for the schedules list: the "showing N of M" info line,
 * the enabled/disabled state of the first/prev/next/last buttons, and the windowed page
 * number buttons (up to 5 visible, with leading/trailing ellipses and first/last shortcuts).
 * @returns {void}
 */
function renderSchedulesPagination(displayTotal) {
    if (!schedulesPaginationContainer || !schedulesPaginationInfoText || !schedulesPaginationPages) return;

    const totalPages = Math.ceil(displayTotal / schedulesPerPage);
    const startItem = (currentSchedulePage - 1) * schedulesPerPage + 1;
    const endItem = Math.min(currentSchedulePage * schedulesPerPage, displayTotal);

    // Update the pagination info line
    const paginationKey = currentSearchQuery ? 'pagination_shown_schedules_found' : 'pagination_shown_schedules';
    schedulesPaginationInfoText.textContent = t(paginationKey)
        .replace('{start}', startItem)
        .replace('{end}', endItem)
        .replace('{total}', displayTotal);

    // Update the navigation buttons' enabled/disabled state
    if (schedulesPaginationFirstBtn) schedulesPaginationFirstBtn.disabled = currentSchedulePage === 1;
    if (schedulesPaginationPrevBtn) schedulesPaginationPrevBtn.disabled = currentSchedulePage === 1;
    if (schedulesPaginationNextBtn) schedulesPaginationNextBtn.disabled = currentSchedulePage === totalPages;
    if (schedulesPaginationLastBtn) schedulesPaginationLastBtn.disabled = currentSchedulePage === totalPages;

    // Clear and rebuild the page number buttons
    schedulesPaginationPages.innerHTML = '';

    // Page-number display logic
    const maxVisiblePages = 5;
    let startPage = Math.max(1, currentSchedulePage - Math.floor(maxVisiblePages / 2));
    let endPage = Math.min(totalPages, startPage + maxVisiblePages - 1);

    // Adjust if there aren't enough pages at the end
    if (endPage - startPage + 1 < maxVisiblePages) {
        startPage = Math.max(1, endPage - maxVisiblePages + 1);
    }

    // Add the first page and an ellipsis if needed
    if (startPage > 1) {
        addSchedulePageButton(1);
        if (startPage > 2) {
            addScheduleEllipsis();
        }
    }

    // Add the visible pages
    for (let i = startPage; i <= endPage; i++) {
        addSchedulePageButton(i);
    }

    // Add an ellipsis and the last page if needed
    if (endPage < totalPages) {
        if (endPage < totalPages - 1) {
            addScheduleEllipsis();
        }
        addSchedulePageButton(totalPages);
    }
}

/**
 * Append a clickable page-number button to the pagination control, marking it active
 * when it matches the current page.
 * @param {number} pageNum - The page number this button navigates to.
 * @returns {void}
 */
function addSchedulePageButton(pageNum) {
    const button = document.createElement('button');
    button.className = `pagination-page ${pageNum === currentSchedulePage ? 'active' : ''}`;
    button.textContent = pageNum;
    button.addEventListener('click', () => goToSchedulePage(pageNum));
    schedulesPaginationPages.appendChild(button);
}

/**
 * Append a non-clickable "..." ellipsis span to the pagination control.
 * @returns {void}
 */
function addScheduleEllipsis() {
    const ellipsis = document.createElement('span');
    ellipsis.className = 'pagination-ellipsis';
    ellipsis.textContent = '...';
    schedulesPaginationPages.appendChild(ellipsis);
}

/**
 * Show the schedules pagination container (display: flex).
 * @returns {void}
 */
function showSchedulesPagination() {
    if (schedulesPaginationContainer) {
        schedulesPaginationContainer.style.display = 'flex';
    }
}

/**
 * Hide the schedules pagination container (display: none).
 * @returns {void}
 */
function hideSchedulesPagination() {
    if (schedulesPaginationContainer) {
        schedulesPaginationContainer.style.display = 'none';
    }
}
