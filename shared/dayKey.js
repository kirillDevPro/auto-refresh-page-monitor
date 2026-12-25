/**
 * Day keys of the daily statistics. The worker writes them and the options page
 * looks up "today", so both must agree on where the user's day starts.
 */

/**
 * @param {Date} [date]
 * @returns {string} The local calendar day as YYYY-MM-DD.
 */
export function localDayKey(date = new Date()) {
    const pad = (value, length) => String(value).padStart(length, '0');
    return [pad(date.getFullYear(), 4), pad(date.getMonth() + 1, 2), pad(date.getDate(), 2)].join('-');
}
