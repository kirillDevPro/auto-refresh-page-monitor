// statisticsCollector.js - Module for collecting extension usage statistics
import { STORAGE_QUOTA_BYTES } from './constants.js';
import { localDayKey } from '../shared/dayKey.js';

// Retention windows for auto-cleanup of old statistics data
const RETENTION_DAYS_DEFAULT = 90;     // normal cleanup run on every save
const RETENTION_DAYS_AGGRESSIVE = 30;  // when storage usage reaches 90% of quota

/**
 * Singleton collector that records page-refresh statistics into
 * chrome.storage.local. Tracks totals, per-day, per-URL, hourly, and
 * per-interval counters; serializes writes through an internal queue;
 * and runs retention-based plus quota-triggered graduated cleanup.
 */
export class StatisticsCollector {
    /** Start with an empty queue, without touching storage. */
    constructor() {
        this._tail = Promise.resolve();
        this._pendingRefreshes = null;
    }

    /**
     * Serialize reads, resets and refresh batches in arrival order. A caller that
     * needs a result sees the original rejection, while the next operation always
     * starts from a settled queue. Reads and resets split adjacent batches.
     * @param {Function} operation - Storage operation to run next.
     * @returns {Promise<*>} The operation's result.
     */
    _enqueue(operation) {
        this._pendingRefreshes = null;
        const result = this._tail.then(operation);
        this._tail = result.catch(error => console.error('Statistics operation failed:', error));
        return result;
    }

    /**
     * Read lazily so merely waking the worker never loads the entire history.
     * A rejected read must abort the update, or writing defaults would erase it.
     * @param {number} [startTime] - First event time if no history exists.
     * @returns {Promise<object>} Stored statistics, or defaults only if absent.
     */
    async _readStatistics(startTime) {
        const { statistics } = await chrome.storage.local.get('statistics');
        return statistics ?? this.getDefaultStatistics(startTime);
    }

    /** @returns {Promise<object>} A snapshot including all earlier refreshes. */
    getStatistics() {
        return this._enqueue(async () => {
            const stats = await this._readStatistics();
            if (!stats.general.extensionStartTime) {
                stats.general.extensionStartTime = Date.now();
                await this.saveStatistics(stats);
            }
            return stats;
        });
    }

    /**
     * Collect events waiting for the same turn in the write queue. No timer is
     * needed, so suspension cannot strand a delayed flush. Fire-and-forget callers
     * get the error-handled promise for exactly their batch.
     * @param {number} tabId - Source tab, retained for the alarm handler's API.
     * @param {string} url - URL that was refreshed.
     * @param {number} interval - Refresh interval in seconds.
     * @param {boolean} [success=true] - Whether the refresh succeeded.
     * @returns {Promise<void>}
     */
    recordRefresh(tabId, url, interval, success = true) {
        if (!this._pendingRefreshes) {
            const batch = [];
            this._enqueue(async () => {
                if (this._pendingRefreshes === batch) this._pendingRefreshes = null;
                const stats = await this._readStatistics(batch[0].timestamp);
                stats.general.extensionStartTime ||= batch[0].timestamp;
                for (const event of batch) this._applyRefresh(stats, event);
                await this.saveStatistics(stats);
            });
            this._pendingRefreshes = batch;
        }
        this._pendingRefreshes.push({ url, interval, success, timestamp: Date.now() });
        return this._tail;
    }

    /**
     * Fold an event into the existing counters using its arrival time, even
     * if the storage queue crossed midnight. Round only the displayed mean.
     * @param {object} stats - Mutable statistics snapshot.
     * @param {object} event - One queued refresh.
     */
    _applyRefresh(stats, { url, interval, success, timestamp }) {
        const date = new Date(timestamp);
        const today = localDayKey(date);
        const intervalMs = interval * 1000;
        const outcome = success ? 'successfulRefreshes' : 'failedRefreshes';

        const day = stats.daily[today] ??= {
            refreshes: 0, activeTime: 0, urls: {}, intervalSum: 0, intervalCount: 0,
            hourlyPattern: new Array(24).fill(0), successfulRefreshes: 0, failedRefreshes: 0
        };
        day.refreshes++;
        day.activeTime += intervalMs;
        day.intervalSum = (day.intervalSum || 0) + interval;
        day.intervalCount = (day.intervalCount || 0) + 1;
        day.hourlyPattern[date.getHours()]++;
        day[outcome]++;

        day.urls ??= {};
        const dayUrl = day.urls[url] ??= {
            refreshes: 0, activeTime: 0, successfulRefreshes: 0, failedRefreshes: 0
        };
        dayUrl.refreshes++;
        dayUrl.activeTime += intervalMs;
        dayUrl[outcome]++;

        const urlStats = stats.urls[url] ??= {
            totalRefreshes: 0, totalActiveTime: 0, successfulRefreshes: 0,
            failedRefreshes: 0, firstSeen: timestamp
        };
        urlStats.lastRefresh = timestamp;
        urlStats[outcome]++;
        for (const bucket of [stats.general, urlStats]) {
            bucket.totalRefreshes++;
            bucket.totalActiveTime += intervalMs;
            bucket.averageInterval = Math.round(bucket.totalActiveTime / 1000 / bucket.totalRefreshes);
        }
        stats.intervals[interval] = (stats.intervals[interval] || 0) + 1;
    }

    /**
     * Aggregate statistics over the last `days` days. Filters daily records
     * by date, re-derives general totals and average interval from them,
     * and rebuilds per-URL period totals on top of all-time URL base data.
     * The `intervals` map is passed through unfiltered (not stored per day).
     * @param {number|string|null} [days=30] - Days to include; 'all' or null returns everything.
     * @returns {Promise<object>} Aggregated {general, daily, urls, intervals}.
     */
    async getStatisticsByPeriod(days = 30) {
        const allStats = await this.getStatistics();

        if (days === 'all' || days === null) {
            return allStats;
        }

        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - days);
        const cutoffTimestamp = cutoffDate.getTime();

        // 1. Filter the daily records
        const filteredDaily = {};
        Object.keys(allStats.daily).forEach(dateKey => {
            // Without a zone suffix the key is parsed as local midnight, matching localDayKey.
            if (new Date(`${dateKey}T00:00`).getTime() >= cutoffTimestamp) {
                filteredDaily[dateKey] = allStats.daily[dateKey];
            }
        });

        // 2. Aggregate the data. Spreading allStats.general preserves extensionStartTime/
        // lastResetDate (the consumer needs them for extensionAge); the counters below are zeroed.
        const newGeneralStats = { ...allStats.general, totalRefreshes: 0, totalActiveTime: 0, averageInterval: 0 };
        const urlsInPeriodData = {};
        let intervalSum = 0;
        let intervalCount = 0;

        Object.values(filteredDaily).forEach(dayStats => {
            // Aggregate the general metrics
            newGeneralStats.totalRefreshes += dayStats.refreshes || 0;
            newGeneralStats.totalActiveTime += dayStats.activeTime || 0;
            if (dayStats.intervalSum !== undefined && dayStats.intervalCount !== undefined) {
                intervalSum += dayStats.intervalSum;
                intervalCount += dayStats.intervalCount;
            }

            // Aggregate the per-URL data
            if (dayStats.urls) {
                Object.entries(dayStats.urls).forEach(([url, urlDayStats]) => {
                    if (!urlsInPeriodData[url]) {
                        urlsInPeriodData[url] = { totalRefreshes: 0, totalActiveTime: 0, successfulRefreshes: 0, failedRefreshes: 0 };
                    }
                    urlsInPeriodData[url].totalRefreshes += urlDayStats.refreshes || 0;
                    urlsInPeriodData[url].totalActiveTime += urlDayStats.activeTime || 0;
                    urlsInPeriodData[url].successfulRefreshes += urlDayStats.successfulRefreshes || 0;
                    urlsInPeriodData[url].failedRefreshes += urlDayStats.failedRefreshes || 0;
                });
            }
        });
        
        newGeneralStats.averageInterval = intervalCount > 0 ? Math.round(intervalSum / intervalCount) : 0;

        // 3. Build the final `filteredUrls` object
        const filteredUrls = {};
        Object.entries(urlsInPeriodData).forEach(([url, periodData]) => {
            const baseAllTimeData = allStats.urls[url] || {};
            filteredUrls[url] = {
                ...baseAllTimeData,
                ...periodData,
                averageInterval: periodData.totalRefreshes
                    ? Math.round(periodData.totalActiveTime / 1000 / periodData.totalRefreshes)
                    : 0
            };
        });

        return {
            general: newGeneralStats,
            daily: filteredDaily,
            urls: filteredUrls,
            intervals: allStats.intervals,
        };
    }

    /**
     * Run standard retention cleanup, persist the stats, then check storage
     * usage. Above 90% of quota: graduated cleanup — stage 1 shrinks
     * retention to 30 days, stage 2 prunes URLs to the top 100 by
     * lastRefresh. There is no stage that wipes everything silently; if
     * usage is still high it is only logged.
     * @param {object} stats - The statistics object to persist (mutated by cleanup).
     * @returns {Promise<void>}
     */
    async saveStatistics(stats) {
        try {
            // Clean up old data (older than 90 days)
            this.cleanupOldData(stats);
            await chrome.storage.local.set({ statistics: stats });

            // Check storage usage — graduated cleanup instead of a destructive wipe
            const bytesInUse = await chrome.storage.local.getBytesInUse('statistics');
            const usagePercentage = (bytesInUse / STORAGE_QUOTA_BYTES) * 100;

            if (usagePercentage > 90) {
                console.warn(`Storage usage at ${usagePercentage.toFixed(1)}% — running aggressive cleanup`);

                // Stage 1: Aggressive cleanup (shrink retention to 30 days)
                this._aggressiveCleanup(stats);
                await chrome.storage.local.set({ statistics: stats });

                // Re-check
                const bytesAfterStage1 = await chrome.storage.local.getBytesInUse('statistics');
                const usageAfterStage1 = (bytesAfterStage1 / STORAGE_QUOTA_BYTES) * 100;

                if (usageAfterStage1 > 90) {
                    // Stage 2: Keep only the top 100 URLs by lastRefresh
                    this._pruneUrlsToLimit(stats, 100);
                    await chrome.storage.local.set({ statistics: stats });
                    console.warn(`Storage at ${usageAfterStage1.toFixed(1)}% after stage 1 — pruning URLs to top 100`);
                }

                // No stage 3 — never wipe all statistics silently
                const bytesAfterStage2 = await chrome.storage.local.getBytesInUse('statistics');
                const usageAfterStage2 = (bytesAfterStage2 / STORAGE_QUOTA_BYTES) * 100;
                if (usageAfterStage2 > 90) {
                    console.error(`Storage still at ${usageAfterStage2.toFixed(1)}% after all cleanup stages. Manual reset may be needed.`);
                }
            }
        } catch (error) {
            console.error('Error saving statistics:', error);
        }
    }

    /**
     * Overwrite stored statistics with a fresh default object.
     * @returns {Promise<void>}
     */
    resetStatistics() {
        const resetAt = Date.now();
        return this._enqueue(() => chrome.storage.local.set({
            statistics: this.getDefaultStatistics(resetAt)
        }));
    }

    /**
     * Return the current statistics augmented with an exportDate (ISO
     * timestamp) and a version string, suitable for download/backup.
     * @returns {Promise<object>} Statistics plus {exportDate, version}.
     */
    async exportStatistics() {
        const stats = await this.getStatistics();
        return {
            ...stats,
            exportDate: new Date().toISOString(),
            version: '1.0.0'
        };
    }

    /**
     * Build a fresh, empty statistics object with general counters seeded
     * (extensionStartTime and lastResetDate set to the event time) and empty daily,
     * urls, and intervals maps.
     * @param {number} [startTime] - Timestamp of the first refresh or reset.
     * @returns {object} A default statistics object.
     */
    getDefaultStatistics(startTime = Date.now()) {
        return {
            general: {
                totalRefreshes: 0,
                extensionStartTime: startTime,
                totalActiveTime: 0,
                averageInterval: 0,
                lastResetDate: startTime
            },
            daily: {},
            urls: {},
            intervals: {}
        };
    }

    /**
     * Shared cleanup: delete daily records before the cutoff date, URLs not
     * refreshed since the cutoff (or with a null lastRefresh), and zero/
     * negative interval-count entries. Mutates `stats` in place.
     * @param {object} stats - The statistics object to prune.
     * @param {number} retentionDays - Days to retain; older data is removed.
     */
    _cleanupOlderThan(stats, retentionDays) {
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
        const cutoffKey = localDayKey(cutoffDate);
        const cutoffTimestamp = cutoffDate.getTime();

        // Delete old daily data
        Object.keys(stats.daily).forEach(dateKey => {
            if (dateKey < cutoffKey) {
                delete stats.daily[dateKey];
            }
        });

        // Delete URLs not refreshed within the retention window (or with a null lastRefresh)
        if (stats.urls) {
            Object.keys(stats.urls).forEach(url => {
                const urlData = stats.urls[url];
                if (!urlData.lastRefresh || urlData.lastRefresh < cutoffTimestamp) {
                    delete stats.urls[url];
                }
            });
        }

        // Delete zero-count interval entries
        if (stats.intervals) {
            Object.keys(stats.intervals).forEach(key => {
                if (!stats.intervals[key] || stats.intervals[key] <= 0) {
                    delete stats.intervals[key];
                }
            });
        }
    }

    /**
     * Standard retention cleanup (90 days). Mutates `stats` in place.
     * @param {object} stats - The statistics object to prune.
     */
    cleanupOldData(stats) {
        this._cleanupOlderThan(stats, RETENTION_DAYS_DEFAULT);
    }

    /**
     * Aggressive retention cleanup (30 days), used when storage exceeds 90%
     * of quota. Mutates `stats` in place.
     * @param {object} stats - The statistics object to prune.
     */
    _aggressiveCleanup(stats) {
        this._cleanupOlderThan(stats, RETENTION_DAYS_AGGRESSIVE);
    }

    /**
     * Keep only the `limit` most recently refreshed URLs (by lastRefresh),
     * deleting the rest from stats.urls. No-op when at or below the limit.
     * Mutates `stats` in place.
     * @param {object} stats - The statistics object to prune.
     * @param {number} limit - Maximum number of URLs to retain.
     */
    _pruneUrlsToLimit(stats, limit) {
        if (!stats.urls) return;
        const urls = Object.entries(stats.urls);
        if (urls.length <= limit) return;

        urls.sort((a, b) => (b[1].lastRefresh || 0) - (a[1].lastRefresh || 0));

        const toKeep = new Set(urls.slice(0, limit).map(([url]) => url));
        Object.keys(stats.urls).forEach(url => {
            if (!toKeep.has(url)) {
                delete stats.urls[url];
            }
        });
    }

}

// Export the single shared instance
export const statisticsCollector = new StatisticsCollector();
