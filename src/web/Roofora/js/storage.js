/*
    Roofora - storage.js

    Saves the city. Inside ArozOS the save lives in the user's appdata
    folder through backend/save.agi, so it follows them to any device; a
    copy is always kept in this browser's localStorage as well, which is
    also the only store when the gateway is not reachable (the app opened
    standalone). On load the newer of the two wins.
*/

const SCRIPT = "Roofora/backend/save.agi";
const LOCAL_KEY = "roofora.city.v1";

function agi(data, timeout = 20000) {
    return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
            if (!done) {
                done = true;
                reject(new Error("timeout"));
            }
        }, timeout);
        ao_module_agirun(SCRIPT, data, (resp) => {
            if (done) {
                return;
            }
            done = true;
            clearTimeout(timer);
            let obj = resp;
            try {
                if (typeof resp === "string") {
                    obj = JSON.parse(resp);
                }
            } catch (e) {
                reject(new Error("bad response"));
                return;
            }
            if (!obj || obj.ok !== true) {
                reject(new Error((obj && obj.error) || "request failed"));
                return;
            }
            resolve(obj);
        }, () => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                reject(new Error("gateway unreachable"));
            }
        });
    });
}

function readLocal(key) {
    try {
        const s = localStorage.getItem(key);
        return s ? JSON.parse(s) : null;
    } catch (e) {
        return null;
    }
}

function writeLocal(key, json) {
    try {
        localStorage.setItem(key, json);
        return true;
    } catch (e) {
        return false;
    }
}

export class Store {
    constructor() {
        this.mode = "local";
        this.saving = false;
        this.queued = null;
        this.user = "";
    }

    //The browser copy is kept per ArozOS user, so two accounts on one
    //browser never pick up each other's city
    get key() {
        return this.user ? LOCAL_KEY + ":" + this.user : LOCAL_KEY;
    }

    async init() {
        if (typeof ao_module_agirun === "function" && typeof $ !== "undefined") {
            try {
                const r = await agi({ action: "load" }, 8000);
                this.mode = "server";
                this.user = String(r.user || "");
                this.first = r.data || "";
                return this.mode;
            } catch (e) {
                //Fall back to this browser
            }
        }
        this.mode = "local";
        return this.mode;
    }

    get where() {
        return this.mode === "server" ? "your ArozOS account" : "this browser";
    }

    async load() {
        let server = null;
        if (this.mode === "server") {
            try {
                const raw = this.first !== undefined ? this.first : (await agi({ action: "load" })).data;
                this.first = undefined;
                server = raw ? JSON.parse(raw) : null;
            } catch (e) {
                server = null;
            }
        }
        const local = readLocal(this.key);
        if (server && local) {
            return (local.savedAt || 0) > (server.savedAt || 0) && local.seed === server.seed ? local : server;
        }
        return server || local;
    }

    //Keep only the newest pending save while one is in flight
    async save(json) {
        writeLocal(this.key, json);
        if (this.mode !== "server") {
            return true;
        }
        if (this.saving) {
            this.queued = json;
            return true;
        }
        this.saving = true;
        try {
            await agi({ action: "save", data: json });
        } catch (e) {
            this.lastError = e.message;
        }
        this.saving = false;
        if (this.queued) {
            const next = this.queued;
            this.queued = null;
            return this.save(next);
        }
        return true;
    }

    saveLocalOnly(json) {
        writeLocal(this.key, json);
    }

    async reset() {
        try {
            localStorage.removeItem(this.key);
        } catch (e) {
            //Nothing stored
        }
        if (this.mode === "server") {
            try {
                await agi({ action: "reset" });
            } catch (e) {
                this.lastError = e.message;
            }
        }
    }
}

const PREFS_KEY = "roofora.prefs.v1";

export function loadPrefs() {
    const def = { music: 0.45, ambience: 0.6, sfx: 0.6, quality: "high", ticker: true };
    try {
        return Object.assign(def, JSON.parse(localStorage.getItem(PREFS_KEY) || "{}"));
    } catch (e) {
        return def;
    }
}

export function savePrefs(p) {
    try {
        localStorage.setItem(PREFS_KEY, JSON.stringify(p));
    } catch (e) {
        //Prefs are a convenience only
    }
}
