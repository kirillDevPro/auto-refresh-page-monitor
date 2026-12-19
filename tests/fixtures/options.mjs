/** Minimal options-page DOM, permission and hybrid storage fixtures. */
export const sync = {};
export const local = {};
export const writes = [];
export const notices = [];
export const messages = [];

export class Element {
    style = {};
    dataset = {};
    value = '';
    children = [];
    classes = new Set();
    classList = {
        toggle: (k, on) => on ? this.classes.add(k) : this.classes.delete(k),
        add: (...keys) => keys.forEach(k => this.classes.add(k)),
        remove: (...keys) => keys.forEach(k => this.classes.delete(k))
    };
    set innerHTML(html) { this.html = html; this.children = []; }
    get innerHTML() { return this.html ?? this.textContent ?? ''; }
    appendChild(child) {
        this.children.push(child);
        if (child.className?.startsWith('toast ')) notices.push(child.innerHTML);
    }
    querySelector() { return new Element(); }
    querySelectorAll() { return []; }
    addEventListener(type, cb) { this[type] = cb; }
}

export const elements = new Map();
globalThis.document = {
    body: new Element(),
    documentElement: new Element(),
    createElement: () => new Element(),
    getElementById: id => elements.get(id),
    querySelectorAll: () => []
};
globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {} }) };
globalThis.requestAnimationFrame = cb => cb();
globalThis.setTimeout = () => {}; // Toast animations never need to run.

/** Keep object identity separate across storage reads as in Chromium. */
function storageArea(data, name) {
    return {
        async get(key) { return { [key]: structuredClone(data[key]) }; },
        async set(items) { writes.push(name); Object.assign(data, structuredClone(items)); }
    };
}

globalThis.chrome = {
    i18n: { getMessage: key => key, getUILanguage: () => 'en-US' },
    storage: { local: storageArea(local, 'local'), sync: storageArea(sync, 'sync') },
    runtime: { sendMessage: async msg => messages.push(structuredClone(msg)) },
    permissions: { contains: async () => false }
};

const syncSet = chrome.storage.sync.set;
const localSet = chrome.storage.local.set;
/** Reset the stores and restore fault-injected writers. */
export function reset() {
    chrome.storage.sync.set = syncSet;
    chrome.storage.local.set = localSet;
    sync.globalSettings = { theme: 'dark', autoRestoreTimers: true, autoRecoverEnabled: true };
    local.globalLists = { blacklist: ['old'], whitelist: [], scheduledRefreshes: [] };
    writes.length = notices.length = messages.length = 0;
}
