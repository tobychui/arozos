/*
    Roofora - main.js

    Boot and the game controller: loads (or starts) the city, replays the
    time the tab was closed, runs the real-time loop, saves, and turns taps
    into actions. The UI (ui.js) calls the methods here; nothing in the UI
    changes the state directly.
*/

import { TIME, ITEMS, FLOORS, POLICIES, FRIENDS, JOBS, TECH } from "./data.js";
import {
    newCity, W, H, idx, dayOf, hourOf, placeItem, removeItem, setFloor, canPlace, joinBuilding, canJoin, learnTech,
    markDirty, isOwnedCell, floorUnlocked, canAfford, cropUnlocked, joinCandidates, derive, freshDayLog
} from "./city.js";
import { step, prepare, catchUpSteps, snapshot, summarize, stepVisit } from "./sim.js";
import { Renderer } from "./render.js";
import { Input } from "./input.js";
import { Store, loadPrefs, savePrefs } from "./storage.js";
import { Sound } from "./audio.js";
import { UI } from "./ui.js";
import { giveGift, doTrade, friendCity } from "./friends.js";
import { endAct } from "./residents.js";
import { note } from "./social.js";

const AUTOSAVE_MS = 30000;

function todayKey() {
    const d = new Date();
    return d.getFullYear() + "-" + (d.getMonth() + 1) + "-" + d.getDate();
}

//Fill in anything an older save is missing
function migrate(s) {
    const fresh = newCity(s.seed || 1);
    for (const k of Object.keys(fresh)) {
        if (s[k] === undefined) {
            s[k] = fresh[k];
        }
    }
    for (const k in POLICIES) {
        if (!s.policies[k]) {
            s.policies[k] = POLICIES[k].def;
        }
    }
    for (const f of FRIENDS) {
        if (!s.friends[f.id]) {
            s.friends[f.id] = { points: 0, giftDay: -1, pending: null, level: 0 };
        }
    }
    s.extra = Object.assign({ items: {}, crops: {}, floors: {} }, s.extra);
    s.stats = Object.assign({}, fresh.stats, s.stats);
    for (const p of s.residents) {
        for (const j of JOBS) {
            if (p.jobs[j.id] === undefined) {
                p.jobs[j.id] = 1;
            }
            if (p.skills[j.id] === undefined) {
                p.skills[j.id] = 1;
            }
        }
        p.thoughts = p.thoughts || [];
        p.needs = Object.assign({ food: 0.8, rest: 0.8, fun: 0.7 }, p.needs);
    }
    return s;
}

function validSave(s) {
    return s && s.version === 1 && Array.isArray(s.cells) && s.cells.length === W * H && Array.isArray(s.buildings) && Array.isArray(s.residents);
}

class Game {
    constructor() {
        this.canvas = document.getElementById("view");
        this.R = new Renderer(this.canvas);
        this.sound = new Sound();
        this.store = new Store();
        this.prefs = loadPrefs();
        this.state = null;
        this.visit = null;
        this.tool = null;
        this.selection = null;
        this.hover = -1;
        this.follow = null;
        this.paused = false;
        this.catching = false;
        this.lastSave = performance.now();
        this.saveSoon = 0;
        this.highlight = null;
        this.highlightAt = 0;
    }

    /* -------------------------------------------------------- boot */

    async boot() {
        this.R.quality = this.prefs.quality;
        this.R.resize();
        window.addEventListener("resize", () => this.R.resize());
        this.sound.setVolumes(this.prefs);
        this.ui = new UI(this);
        this.input = new Input(this.canvas, this.R, {
            onTap: (x, y) => this.tap(x, y),
            onHover: (x, y) => this.hoverAt(x, y),
            onActivity: () => this.sound.start(),
            onPan: () => {
                this.follow = null;
            },
            onKey: (e) => this.key(e)
        });
        document.addEventListener("pointerdown", () => this.sound.start(), { once: false, passive: true });
        this.ui.boot("Opening the hatch...");
        await this.store.init();
        let saved = null;
        try {
            saved = await this.store.load();
        } catch (e) {
            saved = null;
        }
        if (validSave(saved)) {
            this.state = migrate(saved);
            prepare(this.state);
            this.R.fit(this.state);
            this.ui.init();
            await this.catchUp(Date.now() - (this.state.savedAt || Date.now()), true);
        } else {
            this.state = newCity((Date.now() ^ (Math.random() * 1e9)) >>> 0);
            this.state.bonusDate = todayKey();
            prepare(this.state);
            this.R.fit(this.state);
            this.ui.init();
            this.ui.bootDone();
            this.ui.intro();
        }
        document.addEventListener("visibilitychange", () => this.visibility());
        window.addEventListener("pagehide", () => this.store.saveLocalOnly(this.serialize()));
        this.last = performance.now();
        requestAnimationFrame((t) => this.frame(t));
    }

    //Replay time that passed with the tab closed (or hidden)
    async catchUp(ms, atBoot) {
        const minutes = Math.min(TIME.CATCHUP_CAP, Math.max(0, ms / TIME.REAL_MS_PER_MIN));
        if (minutes < 1) {
            if (atBoot) {
                this.ui.bootDone();
                this.dailyBonus(null);
            }
            return;
        }
        const big = minutes >= 120;
        const before = snapshot(this.state);
        const notes = [];
        this.state._away = notes;
        this.catching = true;
        if (big) {
            this.ui.boot("The city kept growing while you were away...", 0);
        }
        const gen = catchUpSteps(this.state, minutes);
        await new Promise((resolve) => {
            const run = () => {
                const t0 = performance.now();
                let r;
                do {
                    r = gen.next();
                    if (r.done || r.value >= 1) {
                        resolve();
                        return;
                    }
                } while (performance.now() - t0 < 30);
                if (big) {
                    this.ui.bootProgress(r.value);
                }
                setTimeout(run, 0);
            };
            run();
        });
        this.state._away = null;
        this.catching = false;
        const sum = summarize(this.state, before, notes);
        if (atBoot) {
            this.ui.bootDone();
        } else if (big) {
            this.ui.bootDone();
        }
        this.ui.refreshAll();
        if (big) {
            this.dailyBonus(sum, ms);
        } else if (atBoot) {
            this.dailyBonus(null);
        }
        this.requestSave(true);
    }

    //A small, skippable morning gift once per real day
    dailyBonus(summary, ms) {
        const today = todayKey();
        const bonus = this.state.bonusDate !== today ? { seeds: 3, supplies: 2, ideas: 1 } : null;
        if (!summary && !bonus) {
            return;
        }
        this.ui.awaySummary(summary, ms, bonus, (take) => {
            this.state.bonusDate = today;
            if (take && bonus) {
                for (const k in bonus) {
                    this.state.res[k] += bonus[k];
                }
                this.sound.play("gift");
            }
            this.requestSave();
        });
    }

    visibility() {
        if (document.hidden) {
            this.hiddenAt = Date.now();
            this.save();
        } else if (this.hiddenAt) {
            const gone = Date.now() - this.hiddenAt;
            this.hiddenAt = 0;
            this.last = performance.now();
            if (gone > 5000 && this.state && !this.catching) {
                this.catchUp(gone, false);
            }
        }
    }

    /* -------------------------------------------------------- loop */

    frame(ts) {
        const gap = (ts - this.last) / 1000;
        this.last = ts;
        const dt = Math.min(0.25, Math.max(0, gap));
        const s = this.state;
        if (s && !this.catching) {
            //A long stall (background tab, sleep) is caught up in coarse steps
            if (gap > 2 && !document.hidden) {
                const mins = Math.min(TIME.CATCHUP_CAP, (gap * 1000) / TIME.REAL_MS_PER_MIN);
                let left = mins;
                while (left > 0) {
                    const d = Math.min(TIME.STEP, left);
                    step(s, d);
                    left -= d;
                }
            } else if (!this.paused) {
                s._fx = s._fx || [];
                let left = (dt * 1000 * s.speed) / TIME.REAL_MS_PER_MIN;
                while (left > 1e-6) {
                    const d = Math.min(0.5, left);
                    step(s, d);
                    left -= d;
                }
            }
            if (this.visit) {
                this.visit.time = s.time;
                this.visit.weather = s.weather;
                stepVisit(this.visit, (dt * 1000) / TIME.REAL_MS_PER_MIN);
            }
            this.input.update(dt);
            this.followCam(dt);
            this.frameView(dt);
            this.updateHighlight();
            const view = this.visit || s;
            this.R.draw(view, {
                selection: this.visit ? null : this.selection,
                ghost: this.ghost(),
                highlight: this.visit ? null : this.highlight,
                highlightColor: this.tool && this.tool.kind === "join" ? "#ffd98a" : "#9fe3c0"
            });
            this.sound.update(hourOf(s.time), s.weather.kind, this.R.night || 0, s.speed);
            this.ui.update(dt);
            const now = performance.now();
            if (now - this.lastSave > AUTOSAVE_MS || (this.saveSoon && now > this.saveSoon)) {
                this.save();
            }
        }
        requestAnimationFrame((t) => this.frame(t));
    }

    //On phones a bottom sheet covers most of the view: slide the city up
    //so the roofs stay visible above it
    frameView(dt) {
        const P = this.R.P;
        const sheet = document.getElementById("sheet");
        const cover = this.ui.sheetOpen() && !document.body.classList.contains("wide") ? sheet.offsetHeight : 0;
        const want = (P.ch < 640 ? -20 : 0) - cover * 0.45;
        P.offY += (want - P.offY) * Math.min(1, dt * 8);
    }

    followCam(dt) {
        if (!this.follow || this.visit) {
            return;
        }
        const p = this.state.residents.find((q) => q.id === this.follow);
        if (!p) {
            this.follow = null;
            return;
        }
        const P = this.R.P;
        const k = Math.min(1, dt * 4);
        P.fx += (p.x - P.fx) * k;
        P.fy += (p.y - P.fy) * k;
    }

    /* -------------------------------------------------------- saving */

    serialize() {
        const st = this.state;
        st.savedAt = Date.now();
        return JSON.stringify(st, function (k, v) {
            if (this === st && k === "d") {
                return undefined;
            }
            if (k && k[0] === "_") {
                return undefined;
            }
            if (k === "act") {
                if (v && this.inside && v.kind) {
                    return { kind: v.kind, target: v.target, work: v.work, phase: "work", path: [], pi: 0, data: {} };
                }
                return null;
            }
            return v;
        });
    }

    save() {
        if (!this.state || this.catching) {
            return;
        }
        this.lastSave = performance.now();
        this.saveSoon = 0;
        this.store.save(this.serialize());
    }

    requestSave(now) {
        this.saveSoon = performance.now() + (now ? 50 : 2000);
    }

    /* -------------------------------------------------------- input */

    key(e) {
        const k = e.key;
        if (k === " ") {
            this.togglePause();
            return true;
        }
        if (k === "Escape") {
            if (this.tool) {
                this.setTool(null);
            } else if (this.ui.sheetOpen()) {
                this.ui.closeSheet();
            } else {
                this.select(null);
            }
            return true;
        }
        if (k === "1" || k === "2" || k === "3") {
            this.setSpeed([1, 2, 4][parseInt(k, 10) - 1]);
            return true;
        }
        return false;
    }

    hoverAt(x, y) {
        if (!this.tool || x < 0) {
            this.hover = -1;
            return;
        }
        this.hover = this.R.pickRoof(this.visit || this.state, x, y);
    }

    ghost() {
        if (!this.tool || this.hover < 0 || this.visit) {
            return null;
        }
        const s = this.state;
        const x = this.hover % W, y = Math.floor(this.hover / W);
        if (this.tool.kind === "item") {
            return { i: this.hover, item: this.tool.id, ok: canPlace(s, x, y, this.tool.id).ok };
        }
        if (this.tool.kind === "floor") {
            const ok = isOwnedCell(s, x, y) && canAfford(s, FLOORS[this.tool.id].cost);
            return { i: this.hover, floor: this.tool.id, ok };
        }
        return null;
    }

    updateHighlight() {
        const now = performance.now();
        if (now - this.highlightAt < 400) {
            return;
        }
        this.highlightAt = now;
        const s = this.state;
        if (!this.tool) {
            this.highlight = null;
            return;
        }
        const set = new Set();
        if (this.tool.kind === "item") {
            for (const i of s.d.owned) {
                if (canPlace(s, i % W, Math.floor(i / W), this.tool.id).ok) {
                    set.add(i);
                }
            }
        } else if (this.tool.kind === "join") {
            for (const b of joinCandidates(s)) {
                for (let y = b.y; y < b.y + b.d; y++) {
                    for (let x = b.x; x < b.x + b.w; x++) {
                        set.add(idx(x, y));
                    }
                }
            }
        } else if (this.tool.kind === "remove") {
            for (const i of s.d.owned) {
                const it = s.cells[i].item;
                if (it && !ITEMS[it.id].fixed) {
                    set.add(i);
                }
            }
        }
        this.highlight = set;
    }

    tap(sx, sy) {
        this.sound.start();
        if (this.visit) {
            const hit = this.R.pick(this.visit, sx, sy);
            if (hit && hit.kind === "res") {
                this.ui.toast(hit.p.name + " lives in " + this.visit.name + ".");
            }
            return;
        }
        const s = this.state;
        if (this.tool) {
            const i = this.R.pickRoof(s, sx, sy);
            this.hover = i;
            if (i < 0) {
                return;
            }
            this.useTool(i);
            return;
        }
        const hit = this.R.pick(s, sx, sy);
        if (!hit) {
            this.select(null);
            return;
        }
        if (hit.kind === "res") {
            this.select({ kind: "res", id: hit.p.id });
        } else if (hit.kind === "vis") {
            this.select({ kind: "vis", p: hit.p });
        } else if (hit.kind === "pet") {
            this.select({ kind: "pet", p: hit.p });
        } else {
            const c = s.cells[hit.i];
            const b = s.buildings[c.b];
            if (!b.owned) {
                this.select({ kind: "building", b: b.id, i: hit.i });
            } else {
                this.select({ kind: "cell", i: hit.i });
            }
        }
        this.sound.play("click");
    }

    useTool(i) {
        const s = this.state;
        const x = i % W, y = Math.floor(i / W);
        const t = this.tool;
        if (t.kind === "item") {
            const can = canPlace(s, x, y, t.id);
            if (!can.ok) {
                this.ui.toast(can.reason);
                this.sound.play("deny");
                return;
            }
            placeItem(s, x, y, t.id);
            this.sound.play("place");
            this.fx(i, "build");
            if (!canAfford(s, ITEMS[t.id].cost)) {
                this.ui.toast("Out of supplies for another " + ITEMS[t.id].name.toLowerCase() + ".");
            }
        } else if (t.kind === "floor") {
            if (!isOwnedCell(s, x, y)) {
                this.ui.toast("Not your roof yet");
                this.sound.play("deny");
                return;
            }
            if (s.cells[i].floor === t.id) {
                return;
            }
            if (!setFloor(s, x, y, t.id)) {
                this.ui.toast("Not enough supplies");
                this.sound.play("deny");
                return;
            }
            this.sound.play("place");
        } else if (t.kind === "remove") {
            const it = s.cells[i].item;
            if (!it || ITEMS[it.id].fixed || !isOwnedCell(s, x, y)) {
                return;
            }
            const built = it.built >= 1;
            this.releaseWorkers(i);
            removeItem(s, x, y);
            this.sound.play("remove");
            this.ui.toast(ITEMS[it.id].name + " removed" + (built ? " (half the supplies back)." : " (all supplies back)."));
        } else if (t.kind === "join") {
            const b = s.buildings[s.cells[i].b];
            this.select({ kind: "building", b: b.id, i });
            return;
        }
        this.requestSave();
        this.ui.refreshAll();
    }

    fx(i, kind) {
        const s = this.state;
        if (s._fx) {
            s._fx.push({ x: (i % W) + 0.5, y: Math.floor(i / W) + 0.5, kind, t: performance.now() });
        }
    }

    //Anyone walking to or working on this cell stops
    releaseWorkers(i) {
        for (const p of this.state.residents) {
            if (p.act && p.act.target === i && !p.inside) {
                endAct(this.state, p);
            }
        }
    }

    /* -------------------------------------------------------- actions */

    select(sel) {
        this.selection = sel;
        this.ui.showCard(sel);
    }

    setTool(tool) {
        this.tool = tool;
        this.hover = -1;
        this.highlightAt = 0;
        this.ui.showTool(tool);
        if (tool) {
            this.select(null);
        }
    }

    setSpeed(v) {
        this.state.speed = v;
        this.paused = false;
        this.ui.refreshTop();
    }

    togglePause() {
        this.paused = !this.paused;
        this.ui.refreshTop();
    }

    setPlan(i, crop) {
        const it = this.state.cells[i].item;
        if (!it || !cropUnlocked(this.state, crop)) {
            return;
        }
        it.plan = crop;
        this.requestSave();
    }

    //Pull up the current crop so the new plan is sown next
    replant(i) {
        const it = this.state.cells[i].item;
        if (!it || !it.crop) {
            return;
        }
        this.releaseWorkers(i);
        it.crop = null;
        it.growth = 0;
        it.pest = 0;
        markDirty(this.state);
        this.requestSave();
    }

    cancelBlueprint(i) {
        const x = i % W, y = Math.floor(i / W);
        this.releaseWorkers(i);
        removeItem(this.state, x, y);
        this.sound.play("remove");
        this.requestSave();
    }

    demolish(i) {
        this.cancelBlueprint(i);
    }

    learn(id) {
        if (learnTech(this.state, id)) {
            this.sound.play("unlock");
            const t = TECH.find((x) => x.id === id);
            note(this.state, "Learned " + (t ? t.name : id) + ".", "tech", false);
            this.requestSave(true);
            return true;
        }
        this.sound.play("deny");
        return false;
    }

    join(bid) {
        const s = this.state;
        const b = s.buildings[bid];
        const can = canJoin(s, b);
        if (!can.ok) {
            this.ui.toast(can.reason);
            this.sound.play("deny");
            return false;
        }
        joinBuilding(s, b);
        //Old clutter on the new roof becomes salvage; the neighbours come too
        for (let y = b.y; y < b.y + b.d; y++) {
            for (let x = b.x; x < b.x + b.w; x++) {
                const c = s.cells[idx(x, y)];
                if (c.item && c.item.id === "hatch") {
                    continue;
                }
                if (!c.junk && c.item) {
                    c.item = null;
                }
            }
        }
        if (!s.cells[b.hatch].item) {
            s.cells[b.hatch].item = { id: "hatch", built: 1, cond: 1 };
        }
        s.cells[b.hatch].junk = null;
        derive(s);
        note(s, b.name + " joined the rooftop garden!", "event", true);
        import("./residents.js").then(({ moveIn }) => {
            const n = Math.min(b.folk, 2);
            for (let k = 0; k < n; k++) {
                const p = moveIn(s, "as " + b.name + " joined the garden");
                if (p) {
                    p.home = b.id;
                    p.x = (b.hatch % W) + 0.5;
                    p.y = Math.floor(b.hatch / W) + 0.5;
                }
            }
            this.ui.refreshAll();
        });
        this.sound.play("join");
        this.setTool(null);
        this.select({ kind: "cell", i: b.hatch });
        this.requestSave(true);
        return true;
    }

    setJob(pid, job, v) {
        const p = this.state.residents.find((q) => q.id === pid);
        if (p) {
            p.jobs[job] = v;
            if (p.act && p.act.job === job && v === 0) {
                endAct(this.state, p);
            }
            this.requestSave();
        }
    }

    setPolicy(k, v) {
        this.state.policies[k] = v;
        markDirty(this.state);
        this.requestSave();
    }

    gift(fid, good) {
        if (giveGift(this.state, fid, good)) {
            this.sound.play("gift");
            this.requestSave(true);
            return true;
        }
        this.sound.play("deny");
        return false;
    }

    trade(id) {
        if (doTrade(this.state, id)) {
            this.sound.play("gift");
            this.requestSave(true);
            return true;
        }
        this.sound.play("deny");
        return false;
    }

    startVisit(fid) {
        this.visit = friendCity(this.state, fid);
        this.savedCam = { fx: this.R.P.fx, fy: this.R.P.fy, fz: this.R.P.fz, zoom: this.R.P.zoom };
        this.setTool(null);
        this.select(null);
        this.R.fit(this.visit);
        this.ui.showVisit(this.visit);
    }

    endVisit() {
        this.visit = null;
        if (this.savedCam) {
            Object.assign(this.R.P, this.savedCam);
        }
        this.ui.showVisit(null);
    }

    rename(name) {
        const n = String(name || "").trim().slice(0, 32);
        if (n) {
            this.state.name = n;
            this.requestSave();
            this.ui.refreshTop();
        }
    }

    setPrefs(p) {
        Object.assign(this.prefs, p);
        savePrefs(this.prefs);
        this.sound.setVolumes(this.prefs);
        if (p.quality) {
            this.R.quality = p.quality;
            this.R.resize();
        }
    }

    async newGame(name) {
        await this.store.reset();
        this.visit = null;
        this.state = newCity((Date.now() ^ (Math.random() * 1e9)) >>> 0, name);
        this.state.bonusDate = todayKey();
        prepare(this.state);
        this.R.fit(this.state);
        this.select(null);
        this.setTool(null);
        this.ui.refreshAll();
        this.save();
    }

    centerOn(i) {
        const P = this.R.P;
        P.fx = (i % W) + 0.5;
        P.fy = Math.floor(i / W) + 0.5;
        P.fz = this.state.cells[i].h * 0.8;
    }

    followResident(id) {
        this.follow = id;
        const p = this.state.residents.find((q) => q.id === id);
        if (p) {
            this.R.P.fz = this.state.cells[idx(Math.floor(p.x), Math.floor(p.y))].h * 0.8;
        }
    }
}

const game = new Game();
window.roofora = game;
game.boot().catch((e) => {
    const el = document.getElementById("boot");
    if (el) {
        el.classList.remove("hide");
        el.innerHTML = '<div class="boot-title">Roofora</div><div class="boot-err">Could not start: ' + String(e && e.message ? e.message : e).replace(/</g, "&lt;") + "</div>";
    }
    console.error(e);
});
