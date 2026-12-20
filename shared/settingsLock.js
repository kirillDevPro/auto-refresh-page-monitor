/** Serialize hybrid storage updates across options pages and worker migration. */
export function withSettingsLock(operation) {
    const locks = globalThis.navigator?.locks;
    return locks ? locks.request('globalSettings', operation) : operation();
}
