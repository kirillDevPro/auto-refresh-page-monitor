/**
 * Keep independent tab controls concurrent. A window/group action waits for
 * all earlier controls and later controls wait for that entire batch, since
 * tab membership and available capacity are known only after querying Chrome.
 * Only user entry points join this queue. Individual steps inside a batch use
 * the ordinary per-tab state queue directly.
 */
const pending = new Set();
let latestBatch;

/**
 * @param {Function} operation - One user command.
 * @param {boolean} [batch] - Whether it may affect multiple tabs.
 * @returns {Promise<*>} The command's own result, including any rejection.
 */
export function runControl(operation, batch = false) {
    const previous = batch ? Promise.all(pending) : latestBatch;
    const result = previous ? previous.then(operation) : operation();
    const release = () => {
        pending.delete(done);
        if (latestBatch === done) latestBatch = undefined;
    };
    const done = result.then(release, release);
    pending.add(done);
    if (batch) latestBatch = done;
    return result;
}
