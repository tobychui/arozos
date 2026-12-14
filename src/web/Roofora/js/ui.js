/*
    Roofora - ui.js

    Every DOM panel: the top bar (time, weather, resources, greenness and
    speed), the ticker, view buttons, the bottom navigation, the sheets
    (a bottom sheet on phones, a side panel on wide screens), the card for
    whatever is selected, the build bar, the modals and the toasts.

    The UI only reads the state and calls methods on the game (main.js);
    it never changes the state itself.
*/

import {
    ITEMS, JUNK, FLOORS, CROPS, GOODS, TECH, TECH_TIERS, TIERS, TRAITS, JOBS, POLICIES, FRIENDS, FRIEND_LEVELS,
    WEATHER, TIME, MAX_RESIDENTS, GREEN_MILESTONES
} from "./data.js";
import {
    W, idx, dayOf, clockLabel, itemUnlocked, cropUnlocked, floorUnlocked, techDone, techAvailable, techTierOpen,
    canAfford, joinCandidates, joinCost, canJoin, nextMilestone, isOwnedCell, tooSmall
} from "./city.js";
import { moodParts, moodWord, activityText } from "./residents.js";
import { relationsOf, statusLabel, residentById } from "./social.js";
import { friendLevel, friendDef, giftable, giftValue, canGift, tradesToday, canTrade, sideLabel, friendTier } from "./friends.js";
import { hasEffect, eventName } from "./events.js";
import { icon, weatherIcon } from "./icons.js";

const $ = (sel, root = document) => root.querySelector(sel);

function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const NAV = [
    { id: "build", name: "Build", icon: "build" },
    { id: "people", name: "People", icon: "people" },
    { id: "work", name: "Work", icon: "work" },
    { id: "garden", name: "Garden", icon: "grow" },
    { id: "ideas", name: "Ideas", icon: "ideas" },
    { id: "journal", name: "Journal", icon: "journal" },
    { id: "friends", name: "Friends", icon: "friends" }
];

const TITLES = {
    build: "Build", people: "Residents", work: "Work and policies", garden: "Garden and stores",
    ideas: "Ideas", journal: "Journal", friends: "Friend cities"
};

const BUILD_CATS = [
    { id: "grow", name: "Grow", icon: "grow" },
    { id: "water", name: "Water", icon: "water" },
    { id: "kitchen", name: "Kitchen", icon: "meal" },
    { id: "comfort", name: "Comfort", icon: "heart" },
    { id: "nature", name: "Nature", icon: "leaf" },
    { id: "decor", name: "Decor", icon: "sparkle" },
    { id: "floors", name: "Floors", icon: "floor" },
    { id: "tools", name: "Tools", icon: "gear" }
];

const RES = [
    { id: "water", name: "Water", info: "Water in store and how much your barrels and tanks hold. Rain fills them; every roof in the garden adds a little from the mains." },
    { id: "supplies", name: "Supplies", info: "Supplies pay for building. Gatherers clear old clutter and salvage scrap for more." },
    { id: "seeds", name: "Seeds", info: "Seeds are sown in planters. Every harvest gives some back." },
    { id: "compost", name: "Compost", info: "Compost bins turn scraps into compost. Crops sown with compost grow a quarter faster." },
    { id: "ideas", name: "Ideas", info: "Spend ideas in the Ideas tab. Residents earn them by studying, and a little every day." },
    { id: "meals", name: "Meals", info: "Cooked meals in store. Cooks make them from the harvest; residents eat twice a day." }
];

const JOB_SHORT = { repair: "Fix", water: "Water", harvest: "Pick", plant: "Plant", build: "Build", cook: "Cook", gather: "Gather", study: "Study" };
const JOB_ICON = { repair: "build", water: "water", harvest: "grow", plant: "seeds", build: "supplies", cook: "meal", gather: "compost", study: "book" };
const NOTE_ICON = { event: "sparkle", social: "heart", arrival: "home", friend: "gift", tech: "ideas", build: "build", repair: "build", note: "leaf" };

const HELP = [
    "Your residents work on their own. Open <b>Work</b> to choose who does which jobs and how the roof is run.",
    "<b>Build</b> places blueprints. Residents with the build job bring them to life. Supplies come from clearing old clutter and salvaging scrap.",
    "Planters grow whatever crop you choose. Tap a planter to change its crop.",
    "<b>Ideas</b> unlock new crops, buildings and decor. Greenness opens new tiers of ideas.",
    "Once the garden is green enough, invite a building next door to join (Build, then Tools). New neighbours move in when there is room.",
    "Visit <b>Friends</b>, leave a gift once a day, and trade. Friendship brings presents.",
    "Time passes while you are away, up to three days. Nothing is lost for good and nobody gets hurt.",
    "Drag to look around, pinch or scroll to zoom, the arrow buttons or Q and E to rotate. Space pauses, 1 to 3 set the speed."
];

function narrow() {
    return window.innerWidth < 860;
}

function pct(v) {
    return Math.round(Math.max(0, Math.min(1, v)) * 100);
}

function bar(v, cls = "") {
    return '<span class="bar ' + cls + '"><i style="width:' + pct(v) + '%"></i></span>';
}

function plural(n, one, many) {
    return n + " " + (n === 1 ? one : many || one + "s");
}

//Game minutes as words: "1 day and 4 hours", "35 minutes"
function gameSpan(min) {
    const m = Math.round(min);
    const d = Math.floor(m / TIME.DAY);
    const h = Math.floor((m % TIME.DAY) / 60);
    if (d > 0) {
        return plural(d, "day") + (h ? " and " + plural(h, "hour") : "");
    }
    if (h > 0) {
        return plural(h, "hour");
    }
    return plural(Math.max(1, m), "minute");
}

function realSpan(ms) {
    const min = Math.round(ms / 60000);
    if (min < 60) {
        return plural(Math.max(1, min), "minute");
    }
    const h = Math.round(min / 60);
    if (h < 48) {
        return plural(h, "hour");
    }
    return plural(Math.round(h / 24), "day");
}

function techName(id) {
    const t = TECH.find((x) => x.id === id);
    return t ? t.name : id;
}

export class UI {
    constructor(game) {
        this.g = game;
        this.tab = null;
        this.buildCat = "grow";
        this.personId = null;
        this.lastTouch = 0;
        this.topAt = 0;
        this.cardAt = 0;
        this.sheetAt = 0;
        this.armed = null;
        this.armedAt = 0;
        this.modalActs = {};
        this.bootTimer = 0;
        this.noteFn = (text, kind) => this.tick(text, kind);
    }

    get s() {
        return this.g.state;
    }

    /* -------------------------------------------------------- boot overlay */

    boot(msg, progress) {
        const el = $("#boot");
        clearTimeout(this.bootTimer);
        el.classList.remove("hide", "fade");
        $(".boot-msg", el).textContent = msg;
        $(".boot-bar", el).classList.toggle("hide", progress === undefined);
        if (progress !== undefined) {
            this.bootProgress(progress);
        }
    }

    bootProgress(v) {
        $("#boot .boot-bar i").style.width = pct(v) + "%";
    }

    bootDone() {
        const el = $("#boot");
        el.classList.add("fade");
        clearTimeout(this.bootTimer);
        this.bootTimer = setTimeout(() => el.classList.add("hide"), 500);
    }

    /* -------------------------------------------------------- setup */

    init() {
        this.buildTop();
        $("#nav").innerHTML = NAV.map((n) => '<button data-act="tab:' + n.id + '" data-tab="' + n.id + '" aria-label="' + n.name + '">' + icon(n.icon) + "<span>" + n.name + "</span></button>").join("");
        $("#viewctl").innerHTML =
            '<button data-act="rot:-1" title="Rotate left (Q)">' + icon("rotl") + "</button>" +
            '<button data-act="rot:1" title="Rotate right (E)">' + icon("rotr") + "</button>" +
            '<button data-act="zoom:in" title="Zoom in (+)">' + icon("zoomin") + "</button>" +
            '<button data-act="zoom:out" title="Zoom out (-)">' + icon("zoomout") + "</button>" +
            '<button data-act="fit" title="Back to your roofs">' + icon("center") + "</button>";
        $("#sheet").innerHTML = '<div class="sheet-head"><div class="sheet-title"></div><button class="icon-btn" data-act="close" title="Close">' + icon("close") + '</button></div><div class="sheet-body"></div>';

        document.addEventListener("click", (e) => {
            const el = e.target.closest("[data-act]");
            if (!el || el.disabled) {
                return;
            }
            this.act(el.dataset.act, el);
        });
        document.addEventListener("input", (e) => {
            const el = e.target;
            if (el.dataset && el.dataset.pref) {
                this.g.setPrefs({ [el.dataset.pref]: parseFloat(el.value) });
            }
        });
        const touched = () => {
            this.lastTouch = performance.now();
        };
        for (const id of ["#sheet", "#card", "#modal"]) {
            const el = $(id);
            el.addEventListener("pointerdown", touched, true);
            el.addEventListener("wheel", touched, { capture: true, passive: true });
            el.addEventListener("scroll", touched, true);
        }
        $("#modal").addEventListener("keydown", (e) => {
            if (e.key === "Enter" && e.target.tagName === "INPUT") {
                const btn = $("#modal .btn.primary");
                if (btn) {
                    btn.click();
                }
            }
            e.stopPropagation();
        });
        window.addEventListener("resize", () => document.body.classList.toggle("wide", !narrow()));
        document.body.classList.toggle("wide", !narrow());
        this.applyPrefs();
        this.refreshAll();
    }

    applyPrefs() {
        document.body.classList.toggle("no-ticker", !this.g.prefs.ticker);
    }

    buildTop() {
        const res = RES.map((r) => '<button class="chip res-' + r.id + '" data-act="res:' + r.id + '" title="' + r.name + '">' + icon(r.id === "meals" ? "meal" : r.id) + '<b id="r-' + r.id + '"></b></button>').join("");
        $("#top").innerHTML =
            '<div class="tb-row">' +
            '<button class="tb-city" data-act="settings"><span class="tb-name" id="tName"></span><span class="tb-time"><span id="tWeather"></span><span id="tClock"></span></span></button>' +
            '<button class="tb-green" data-act="open:journal" title="Greenness">' + icon("leaf") + '<b id="tGreen"></b><span class="tb-gside"><span class="bar"><i id="tGreenBar"></i></span><small id="tTier"></small></span></button>' +
            '<div class="tb-right"><div class="speed" id="tSpeed">' +
            '<button data-act="speed:0" title="Pause (Space)">' + icon("pause") + "</button>" +
            '<button data-act="speed:1" title="Normal speed (1)">' + icon("play") + "</button>" +
            '<button data-act="speed:2" title="Fast (2)">' + icon("fast") + "</button>" +
            '<button data-act="speed:4" title="Fastest (3)">' + icon("fastest") + "</button></div>" +
            '<button class="icon-btn" data-act="settings" title="Settings">' + icon("gear") + "</button></div>" +
            "</div>" +
            '<div class="tb-row tb-res">' + res + '<span id="tEffects"></span></div>';
    }

    /* -------------------------------------------------------- frame */

    update() {
        const s = this.s;
        if (!s) {
            return;
        }
        if (s._onNote !== this.noteFn) {
            s._onNote = this.noteFn;
        }
        const now = performance.now();
        if (now - this.topAt > 300) {
            this.topAt = now;
            this.refreshTop();
        }
        const idle = now - this.lastTouch > 2500 && !this.focusedInput();
        if (now - this.cardAt > 600 && (idle || now - this.cardAt > 4000)) {
            this.cardAt = now;
            if (this.g.selection && now - this.lastTouch > 700) {
                this.renderCard();
            }
        }
        if (this.tab && idle && now - this.sheetAt > 2000) {
            this.renderSheet();
        }
        if (this.armed && now - this.armedAt > 3000) {
            this.armed = null;
            this.renderCard();
        }
    }

    focusedInput() {
        const a = document.activeElement;
        return a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.tagName === "SELECT");
    }

    refreshAll() {
        if (!this.s) {
            return;
        }
        this.refreshTop();
        this.renderCard();
        this.renderSheet();
        this.showTool(this.g.tool);
    }

    refreshTop() {
        const s = this.s, g = this.g;
        if (!s || !s.d) {
            return;
        }
        $("#tName").textContent = s.name;
        const night = (g.R.night || 0) > 0.5;
        $("#tWeather").innerHTML = icon(weatherIcon(s.weather.kind, night)) + "<span>" + (WEATHER[s.weather.kind] ? WEATHER[s.weather.kind].name : "") + "</span>";
        $("#tClock").textContent = "Day " + (dayOf(s.time) + 1) + " · " + clockLabel(s.time);
        const green = s.d.green;
        const next = nextMilestone(s);
        let lo = 0;
        for (const m of GREEN_MILESTONES) {
            if (m <= s.bestGreen) {
                lo = m;
            }
        }
        $("#tGreen").textContent = green;
        $("#tGreenBar").style.width = (next ? pct((green - lo) / (next - lo)) : 100) + "%";
        let best = 0;
        for (const b of s.buildings) {
            if (b.owned && b.tier > best) {
                best = b.tier;
            }
        }
        $("#tTier").textContent = TIERS[best].name + (next ? " · next " + next : "");
        const val = {
            water: Math.floor(s.res.water) + "/" + s.d.waterCap,
            supplies: Math.floor(s.res.supplies),
            seeds: Math.floor(s.res.seeds),
            compost: Math.floor(s.res.compost),
            ideas: Math.floor(s.res.ideas),
            meals: (s.inv.meal || 0) + (s.inv.hearty || 0)
        };
        for (const k in val) {
            const el = document.getElementById("r-" + k);
            if (el.textContent !== String(val[k])) {
                el.textContent = val[k];
            }
        }
        const eff = [];
        for (const e of s.effects) {
            if (e.kind === "festival" || e.kind === "market") {
                eff.push('<button class="chip fx" data-act="' + (e.kind === "market" ? "open:friends" : "res:festival") + '">' + icon(e.kind === "market" ? "trade" : "sparkle") + "<b>" + eventName(e.kind) + "</b></button>");
            }
        }
        const effHtml = eff.join("");
        if (this.effHtml !== effHtml) {
            this.effHtml = effHtml;
            $("#tEffects").innerHTML = effHtml;
        }
        const sp = g.paused ? 0 : s.speed;
        for (const b of $("#tSpeed").children) {
            b.classList.toggle("on", parseInt(b.dataset.act.split(":")[1], 10) === sp);
        }
    }

    /* -------------------------------------------------------- ticker and toasts */

    tick(text, kind) {
        if (this.g.catching || !this.g.prefs.ticker) {
            return;
        }
        const box = $("#ticker");
        const el = document.createElement("div");
        el.className = "tick k-" + kind;
        el.innerHTML = icon(NOTE_ICON[kind] || "leaf") + "<span>" + esc(text) + "</span>";
        box.appendChild(el);
        while (box.children.length > 3) {
            box.removeChild(box.firstChild);
        }
        setTimeout(() => el.classList.add("out"), 7000);
        setTimeout(() => el.remove(), 7600);
    }

    toast(text) {
        const box = $("#toasts");
        const el = document.createElement("div");
        el.className = "toast";
        el.textContent = text;
        box.appendChild(el);
        while (box.children.length > 3) {
            box.removeChild(box.firstChild);
        }
        setTimeout(() => el.classList.add("out"), 2600);
        setTimeout(() => el.remove(), 3100);
    }

    /* -------------------------------------------------------- actions */

    act(a, el) {
        const g = this.g;
        const parts = a.split(":");
        const k = parts[0], v = parts[1], w = parts[2];
        g.sound.start();
        switch (k) {
            case "tab":
                this.openTab(this.tab === v ? null : v);
                g.sound.play(this.tab ? "open" : "click");
                break;
            case "open":
                this.openTab(v);
                g.sound.play("open");
                break;
            case "close":
                this.closeSheet();
                break;
            case "speed":
                if (v === "0") {
                    g.togglePause();
                } else {
                    g.setSpeed(parseInt(v, 10));
                }
                break;
            case "settings":
                this.settings();
                break;
            case "res":
                if (v === "festival") {
                    this.toast("A rooftop festival! Residents gather to dance, eat and laugh.");
                } else {
                    this.toast(RES.find((r) => r.id === v).info);
                }
                break;
            case "rot":
                g.input.rotate(parseInt(v, 10));
                break;
            case "zoom":
                g.input.zoomTo(g.R.P.zoom * (v === "in" ? 1.25 : 0.8));
                break;
            case "fit":
                g.follow = null;
                g.R.fit(g.visit || this.s);
                break;
            case "bcat":
                this.buildCat = v;
                this.renderSheet(true);
                break;
            case "place":
                g.setTool({ kind: "item", id: v });
                break;
            case "floor":
                g.setTool({ kind: "floor", id: v });
                break;
            case "tool":
                g.setTool({ kind: v });
                break;
            case "tooldone":
                g.setTool(null);
                break;
            case "toolchange":
                this.openTab("build");
                break;
            case "join":
                if (g.join(parseInt(v, 10))) {
                    this.renderSheet(true);
                }
                break;
            case "showb": {
                const b = this.s.buildings[parseInt(v, 10)];
                g.centerOn(b.hatch);
                g.select({ kind: "building", b: b.id, i: b.hatch });
                if (narrow()) {
                    this.closeSheet();
                }
                break;
            }
            case "person":
                this.personId = parseInt(v, 10);
                this.openTab("people");
                break;
            case "pback":
                this.personId = null;
                this.renderSheet(true);
                break;
            case "follow": {
                const p = residentById(this.s, parseInt(v, 10));
                if (p) {
                    g.followResident(p.id);
                    if (narrow()) {
                        this.closeSheet();
                    }
                    this.toast("Following " + p.name + ". Drag the view to stop.");
                }
                break;
            }
            case "job": {
                const p = residentById(this.s, parseInt(v, 10));
                if (p) {
                    g.setJob(p.id, w, ((p.jobs[w] || 0) + 1) % 3);
                    g.sound.play("click");
                    this.renderSheet(true);
                }
                break;
            }
            case "policy":
                g.setPolicy(v, w);
                g.sound.play("click");
                this.renderSheet(true);
                break;
            case "learn":
                if (g.learn(v)) {
                    this.toast("Learned " + techName(v) + ".");
                    this.renderSheet(true);
                    this.refreshTop();
                }
                break;
            case "plan":
                g.setPlan(parseInt(v, 10), w);
                g.sound.play("click");
                this.renderCard();
                break;
            case "replant":
                g.replant(parseInt(v, 10));
                this.toast("Pulled up. The new crop goes in next.");
                this.renderCard();
                break;
            case "cancelbp":
                g.cancelBlueprint(parseInt(v, 10));
                g.select(null);
                break;
            case "remove":
                if (this.armed === a) {
                    this.armed = null;
                    g.demolish(parseInt(v, 10));
                    g.select(null);
                    this.toast("Removed. Half the supplies came back.");
                } else {
                    this.armed = a;
                    this.armedAt = performance.now();
                    this.renderCard();
                }
                break;
            case "buildhere":
                this.openTab("build");
                break;
            case "deselect":
                g.select(null);
                break;
            case "centre": {
                const i = parseInt(v, 10);
                g.follow = null;
                g.centerOn(i);
                g.select({ kind: "cell", i });
                if (narrow()) {
                    this.closeSheet();
                }
                break;
            }
            case "visit":
                g.startVisit(v);
                break;
            case "home":
                g.endVisit();
                break;
            case "giftpick":
                this.giftModal(v);
                break;
            case "gift": {
                const f = friendDef(v);
                if (g.gift(v, w)) {
                    this.closeModal();
                    this.toast("Your gift is on its way to " + f.host + ".");
                    this.renderSheet(true);
                }
                break;
            }
            case "trade":
                if (g.trade(v)) {
                    this.toast("Traded.");
                    this.renderSheet(true);
                }
                break;
            case "m": {
                const fn = this.modalActs[v];
                if (fn) {
                    fn(el);
                }
                break;
            }
            default:
                break;
        }
    }

    /* -------------------------------------------------------- sheet */

    sheetOpen() {
        return !!this.tab;
    }

    openTab(tab) {
        if (!tab) {
            this.closeSheet();
            return;
        }
        if (tab !== this.tab) {
            this.scrollMemo = 0;
            if (tab !== "people") {
                this.personId = this.tab === "people" ? null : this.personId;
            }
        }
        this.tab = tab;
        document.body.classList.add("sheet-open");
        $("#sheet").classList.remove("hide");
        if (narrow() && this.g.selection) {
            this.g.select(null);
        }
        this.renderSheet(true);
        this.navState();
    }

    closeSheet() {
        this.tab = null;
        this.personId = null;
        document.body.classList.remove("sheet-open");
        $("#sheet").classList.add("hide");
        this.navState();
    }

    navState() {
        for (const b of $("#nav").children) {
            b.classList.toggle("on", b.dataset.tab === this.tab);
        }
    }

    renderSheet(reset) {
        if (!this.tab || !this.s) {
            return;
        }
        this.sheetAt = performance.now();
        const body = $("#sheet .sheet-body");
        const keep = reset ? 0 : body.scrollTop;
        let html = "";
        switch (this.tab) {
            case "build": html = this.buildSheet(); break;
            case "people": html = this.personId ? this.personSheet() : this.peopleSheet(); break;
            case "work": html = this.workSheet(); break;
            case "garden": html = this.gardenSheet(); break;
            case "ideas": html = this.ideasSheet(); break;
            case "journal": html = this.journalSheet(); break;
            case "friends": html = this.friendsSheet(); break;
            default: break;
        }
        let title = TITLES[this.tab] || "";
        if (this.tab === "people" && this.personId) {
            const p = residentById(this.s, this.personId);
            title = p ? p.name : title;
        }
        $("#sheet .sheet-title").textContent = title;
        if (body.dataset.html !== html) {
            body.innerHTML = html;
            body.dataset.html = html;
        }
        body.scrollTop = keep;
    }

    costHtml(cost) {
        const s = this.s;
        const out = [];
        for (const k in cost) {
            const short = (s.res[k] || 0) < cost[k];
            out.push('<span class="cost' + (short ? " short" : "") + '">' + icon(k) + cost[k] + "</span>");
        }
        return out.length ? out.join("") : '<span class="cost free">Free</span>';
    }

    /* ---------- build */

    buildSheet() {
        const s = this.s, R = this.g.R, tool = this.g.tool;
        let h = '<div class="tabs">' + BUILD_CATS.map((c) => '<button class="' + (c.id === this.buildCat ? "on" : "") + '" data-act="bcat:' + c.id + '">' + icon(c.icon) + "<span>" + c.name + "</span></button>").join("") + "</div>";
        if (this.buildCat === "tools") {
            return h + this.toolsSheet();
        }
        h += '<div class="grid">';
        if (this.buildCat === "floors") {
            for (const id in FLOORS) {
                const def = FLOORS[id];
                const un = floorUnlocked(s, id);
                if (def.gift && !un) {
                    continue;
                }
                const on = tool && tool.kind === "floor" && tool.id === id;
                h += '<button class="tile' + (on ? " on" : "") + (un ? "" : " locked") + '" data-act="floor:' + id + '"' + (un ? "" : " disabled") + ' title="' + esc(def.desc) + '">' +
                    '<img src="' + R.floorThumb(id) + '" alt="">' +
                    "<b>" + def.name + "</b>" +
                    '<span class="costs">' + this.costHtml(def.cost) + "</span>" +
                    (un ? "<small>" + esc(def.desc) + "</small>" : '<small class="need">Needs ' + techName(def.tech) + "</small>") +
                    "</button>";
            }
        } else {
            for (const id in ITEMS) {
                const def = ITEMS[id];
                if (def.cat !== this.buildCat) {
                    continue;
                }
                const un = itemUnlocked(s, id);
                if (def.gift && !un) {
                    continue;
                }
                const on = tool && tool.kind === "item" && tool.id === id;
                h += '<button class="tile' + (on ? " on" : "") + (un ? "" : " locked") + (un && !canAfford(s, def.cost) ? " poor" : "") + '" data-act="place:' + id + '"' + (un ? "" : " disabled") + ' title="' + esc(def.desc) + '">' +
                    '<img src="' + R.itemThumb(id) + '" alt="">' +
                    "<b>" + def.name + "</b>" +
                    '<span class="costs">' + this.costHtml(def.cost) + "</span>" +
                    (un ? "<small>" + esc(def.desc) + "</small>" : '<small class="need">' + icon("ideas") + "Needs " + techName(def.tech) + "</small>") +
                    "</button>";
            }
            if (this.buildCat === "decor") {
                const gifts = Object.keys(ITEMS).filter((id) => ITEMS[id].gift && !itemUnlocked(s, id)).length;
                if (gifts) {
                    h += '<div class="tile ghost-tile">' + icon("gift") + "<small>" + plural(gifts, "more piece") + " of decor come as presents from friend cities.</small></div>";
                }
            }
        }
        h += "</div>";
        return h;
    }

    toolsSheet() {
        const s = this.s, tool = this.g.tool;
        let h = '<div class="grid">' +
            '<button class="tile' + (tool && tool.kind === "remove" ? " on" : "") + '" data-act="tool:remove"><span class="tile-ico">' + icon("trash") + "</span><b>Remove</b><small>Tap an item to take it away. Blueprints give every supply back, built items half.</small></button>" +
            '<button class="tile' + (tool && tool.kind === "join" ? " on" : "") + '" data-act="tool:join"><span class="tile-ico">' + icon("expand") + "</span><b>Invite a building</b><small>Shows the roofs next to yours that could join the garden.</small></button>" +
            "</div>";
        const cands = joinCandidates(s);
        h += '<h3 class="sub">Neighbouring buildings</h3>';
        if (!cands.length) {
            h += '<p class="hint">No buildings touch your roofs.</p>';
        }
        h += '<p class="hint">When a building joins, its roof becomes yours to garden, its clutter turns into salvage, and a neighbour or two move into the garden.</p>';
        for (const b of cands) {
            const jc = joinCost(s, b);
            const can = canJoin(s, b);
            h += '<div class="row">' +
                '<div class="row-main"><b>' + esc(b.name) + "</b><small>" + plural(b.h, "floor") + " · " + b.w + " x " + b.d + " roof · needs greenness " + jc.green + "</small></div>" +
                '<span class="costs">' + this.costHtml(jc.cost) + "</span>" +
                '<button class="btn small" data-act="showb:' + b.id + '">' + icon("visit") + "</button>" +
                '<button class="btn small primary" data-act="join:' + b.id + '"' + (can.ok ? "" : ' disabled title="' + esc(can.reason) + '"') + ">Invite</button>" +
                "</div>" +
                (can.ok ? "" : '<p class="hint need">' + esc(can.reason) + "</p>");
        }
        return h;
    }

    /* ---------- people */

    peopleSheet() {
        const s = this.s, R = this.g.R;
        const living = s.residents.length;
        const room = Math.min(MAX_RESIDENTS, s.d.housing);
        let h = '<p class="hint">' + plural(living, "resident") + " · homes for " + room + ". New neighbours move in when there is room and the garden is lovely.</p>";
        h += '<div class="list">';
        for (const p of s.residents) {
            h += '<button class="prow" data-act="person:' + p.id + '">' +
                '<img src="' + R.personThumb(p) + '" alt="">' +
                '<span class="prow-main"><b>' + esc(p.name) + "</b><small>" + p.traits.map((t) => TRAITS[t].name).join(", ") + '</small><small class="act">' + esc(activityText(s, p)) + "</small></span>" +
                '<span class="prow-mood"><small>' + moodWord(p.mood) + "</small>" + bar(p.mood / 100, "mood") + "</span>" +
                "</button>";
        }
        h += "</div>";
        return h;
    }

    personSheet() {
        const s = this.s, R = this.g.R;
        const p = residentById(s, this.personId);
        if (!p) {
            this.personId = null;
            return this.peopleSheet();
        }
        const home = s.buildings[p.home];
        let h = '<div class="phead"><button class="btn small" data-act="pback">' + icon("back") + "All residents</button></div>";
        h += '<div class="pcard"><img src="' + R.personThumb(p) + '" alt=""><div>' +
            "<b>" + esc(p.name) + "</b>" +
            "<small>Lives in " + esc(home ? home.name : "the garden") + " · since day " + (p.joined + 1) + "</small>" +
            '<small class="act">' + esc(activityText(s, p)) + "</small>" +
            "</div></div>";
        h += '<div class="btnrow"><button class="btn" data-act="follow:' + p.id + '">' + icon("follow") + "Follow</button></div>";
        h += '<div class="traits">' + p.traits.map((t) => '<div class="trait"><b>' + TRAITS[t].name + "</b><small>" + TRAITS[t].desc + "</small></div>").join("") + "</div>";

        h += '<h3 class="sub">Mood: ' + moodWord(p.mood) + " (" + Math.round(p.mood) + ")</h3>" + bar(p.mood / 100, "mood big");
        h += '<p class="hint">A happier resident works faster and does finer work.</p>';
        const parts = moodParts(s, p).sort((a, b) => b.v - a.v);
        h += '<div class="mparts">' + parts.map((x) => '<div class="mpart"><span class="' + (x.v >= 0 ? "pos" : "neg") + '">' + (x.v > 0 ? "+" : "") + x.v + "</span>" + esc(x.text) + "</div>").join("") + "</div>";

        h += '<h3 class="sub">Needs</h3><div class="needs">' +
            '<div><small>Food</small>' + bar(p.needs.food) + "</div>" +
            '<div><small>Rest</small>' + bar(p.needs.rest) + "</div>" +
            '<div><small>Fun</small>' + bar(p.needs.fun) + "</div></div>";

        h += '<h3 class="sub">Jobs</h3><p class="hint">Tap to switch between off, on and top priority.</p><div class="pjobs">';
        for (const j of JOBS) {
            const v = p.jobs[j.id] || 0;
            h += '<div class="pjob"><button class="prio p' + v + '" data-act="job:' + p.id + ":" + j.id + '">' + (v === 2 ? icon("star") : v === 1 ? icon("check") : "") + "</button>" +
                "<span><b>" + j.name + "</b><small>Skill " + Math.floor(p.skills[j.id]) + "</small></span>" + bar(Math.min(1, p.skills[j.id] / 20), "skill") + "</div>";
        }
        h += "</div>";

        const rels = relationsOf(s, p);
        h += '<h3 class="sub">Neighbours</h3>';
        if (!rels.length) {
            h += '<p class="hint">Still getting to know everyone.</p>';
        } else {
            h += '<div class="rels">' + rels.map((r) => '<button class="rel" data-act="person:' + r.other.id + '"><img src="' + R.personThumb(r.other) + '" alt=""><span><b>' + esc(r.other.name) + "</b><small>" + statusLabel(r.s) + "</small></span>" + bar((r.v + 100) / 200, r.v < 0 ? "neg" : "pos") + "</button>").join("") + "</div>";
        }
        return h;
    }

    /* ---------- work */

    workSheet() {
        const s = this.s;
        let h = '<p class="hint">Tap a square to switch a job between off, on ' + icon("check") + " and top " + icon("star") + ". Residents look for top jobs first, then the rest in column order.</p>";
        h += '<div class="jobgrid-wrap"><table class="jobgrid"><thead><tr><th></th>';
        for (const j of JOBS) {
            h += '<th title="' + esc(j.desc) + '">' + icon(JOB_ICON[j.id]) + "<small>" + JOB_SHORT[j.id] + "</small></th>";
        }
        h += "</tr></thead><tbody>";
        for (const p of s.residents) {
            h += '<tr><th><button class="linkish" data-act="person:' + p.id + '">' + esc(p.name) + "</button></th>";
            for (const j of JOBS) {
                const v = p.jobs[j.id] || 0;
                h += '<td><button class="prio p' + v + '" data-act="job:' + p.id + ":" + j.id + '" title="' + esc(p.name + ": " + j.name + " (skill " + Math.floor(p.skills[j.id]) + ")") + '">' + (v === 2 ? icon("star") : v === 1 ? icon("check") : "") + "</button></td>";
            }
            h += "</tr>";
        }
        h += "</tbody></table></div>";
        h += '<h3 class="sub">How the roof is run</h3>';
        for (const k in POLICIES) {
            const pol = POLICIES[k];
            const cur = s.policies[k];
            const opt = pol.options.find((o) => o.id === cur) || pol.options[0];
            h += '<div class="policy"><b>' + pol.name + '</b><div class="seg">' +
                pol.options.map((o) => '<button class="' + (o.id === cur ? "on" : "") + '" data-act="policy:' + k + ":" + o.id + '">' + o.name + "</button>").join("") +
                "</div><small>" + esc(opt.desc) + "</small></div>";
        }
        return h;
    }

    /* ---------- garden */

    gardenSheet() {
        const s = this.s, R = this.g.R;
        let h = '<h3 class="sub">Stores</h3><div class="goods">';
        let any = false;
        for (const k in GOODS) {
            const n = s.inv[k] || 0;
            if (n > 0) {
                any = true;
                h += '<span class="good"><i style="background:' + GOODS[k].color + '"></i>' + GOODS[k].name + "<b>" + n + "</b></span>";
            }
        }
        if (!any) {
            h += '<p class="hint">Nothing in store yet.</p>';
        }
        h += "</div>";
        h += '<p class="hint">' + icon("water") + " " + Math.floor(s.res.water) + " of " + s.d.waterCap + " L of water stored" + (s.d.pump ? ", wind pumps lift " + s.d.pump.toFixed(1) + " L an hour" : "") + ".</p>";

        const plots = s.d.plots.slice();
        let ripe = 0, dry = 0, bugs = 0;
        const rows = [];
        for (const i of plots) {
            const it = s.cells[i].item;
            if (!it) {
                continue;
            }
            const tags = [];
            if (it.crop && it.growth >= 1) {
                ripe++;
                tags.push('<span class="tag good">Ripe</span>');
            }
            if (it.crop && it.moist < 0.3) {
                dry++;
                tags.push('<span class="tag warn">Thirsty</span>');
            }
            if ((it.pest || 0) > 0) {
                bugs++;
                tags.push('<span class="tag warn">Aphids</span>');
            }
            if (it.boost) {
                tags.push('<span class="tag">Compost</span>');
            }
            const crop = it.crop ? CROPS[it.crop] : null;
            const name = crop ? crop.name : it.plan ? "Waiting for " + CROPS[it.plan].name.toLowerCase() : "Empty";
            rows.push({
                key: (crop ? crop.name : "~") + i,
                html: '<button class="row prow" data-act="centre:' + i + '">' +
                    '<img src="' + (it.crop ? R.cropThumb(it.crop) : R.itemThumb(it.id)) + '" alt="">' +
                    '<span class="prow-main"><b>' + name + "</b><small>" + ITEMS[it.id].name + "</small></span>" +
                    '<span class="prow-mood">' + tags.join("") + (crop ? bar(it.growth, "grow") : "") + "</span></button>"
            });
        }
        rows.sort((a, b) => (a.key < b.key ? -1 : 1));
        h += '<h3 class="sub">Plots</h3><p class="hint">' + plural(rows.length, "plot") + (rows.length ? " · " + ripe + " ripe · " + dry + " thirsty" + (bugs ? " · " + bugs + " with aphids" : "") : "") + ". Tap one to find it.</p>";
        h += '<div class="list">' + rows.map((r) => r.html).join("") + "</div>";
        if (!rows.length) {
            h += '<p class="hint">Build a planter box to start growing.</p>';
        }
        return h;
    }

    /* ---------- ideas */

    ideasSheet() {
        const s = this.s, R = this.g.R;
        let h = '<p class="hint big">' + icon("ideas") + " <b>" + Math.floor(s.res.ideas) + " ideas</b>. Residents on the study job earn ideas at reading nooks and benches, and everyone has a few ideas of their own each day.</p>";
        for (const tt of TECH_TIERS) {
            const open = techTierOpen(s, tt.tier);
            h += '<h3 class="sub">' + tt.name + (open ? "" : ' <small class="need">Opens at greenness ' + tt.green + " (best so far " + s.bestGreen + ")</small>") + "</h3>";
            h += '<div class="techs">';
            for (const t of TECH.filter((x) => x.tier === tt.tier)) {
                const done = techDone(s, t.id);
                const av = techAvailable(s, t);
                const unlocks = [];
                for (const id in ITEMS) {
                    if (ITEMS[id].tech === t.id && !ITEMS[id].gift) {
                        unlocks.push('<img src="' + R.itemThumb(id) + '" title="' + esc(ITEMS[id].name) + '" alt="">');
                    }
                }
                for (const id in CROPS) {
                    if (CROPS[id].tech === t.id) {
                        unlocks.push('<img src="' + R.cropThumb(id) + '" title="' + esc(CROPS[id].name) + '" alt="">');
                    }
                }
                for (const id in FLOORS) {
                    if (FLOORS[id].tech === t.id && !FLOORS[id].gift) {
                        unlocks.push('<img src="' + R.floorThumb(id) + '" title="' + esc(FLOORS[id].name) + '" alt="">');
                    }
                }
                h += '<div class="tech' + (done ? " done" : av.ok ? " ready" : "") + '">' +
                    '<div class="tech-top"><b>' + t.name + "</b>" + (done ? '<span class="tag good">' + icon("check") + "Learned</span>" : '<span class="cost' + (s.res.ideas < t.cost ? " short" : "") + '">' + icon("ideas") + t.cost + "</span>") + "</div>" +
                    "<small>" + esc(t.desc) + "</small>" +
                    (unlocks.length ? '<div class="unlocks">' + unlocks.join("") + "</div>" : "") +
                    (done ? "" : av.ok ? '<button class="btn small primary" data-act="learn:' + t.id + '">Learn</button>' : '<small class="need">' + esc(av.reason) + "</small>") +
                    "</div>";
            }
            h += "</div>";
        }
        return h;
    }

    /* ---------- journal */

    spark(values) {
        if (values.length < 2) {
            return "";
        }
        const w = 300, hgt = 64;
        const max = Math.max(10, ...values);
        const pts = values.map((v, i) => [(i / (values.length - 1)) * w, hgt - 4 - (v / max) * (hgt - 10)]);
        const line = pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
        return '<svg class="spark" viewBox="0 0 ' + w + " " + hgt + '" preserveAspectRatio="none"><polygon points="0,' + hgt + " " + line + " " + w + "," + hgt + '" class="area"/><polyline points="' + line + '" class="line"/></svg>';
    }

    journalSheet() {
        const s = this.s;
        const green = s.d.green;
        const next = nextMilestone(s);
        const hist = s.greenHistory.slice(-30).concat([green]);
        let h = '<div class="gsum">' + icon("leaf") + "<div><b>Greenness " + green + "</b><small>Best " + s.bestGreen + (next ? " · next milestone " + next : " · every milestone reached") + "</small></div></div>";
        h += this.spark(hist);
        const st = s.stats;
        h += '<div class="stats">' +
            "<span><b>" + st.harvested + "</b><small>harvested</small></span>" +
            "<span><b>" + st.meals + "</b><small>meals</small></span>" +
            "<span><b>" + st.built + "</b><small>built</small></span>" +
            "<span><b>" + st.cleared + "</b><small>cleared</small></span>" +
            "<span><b>" + st.gifts + "</b><small>gifts</small></span>" +
            "<span><b>" + s.journal.length + "</b><small>days</small></span></div>";

        const log = s.dayLog;
        const today = [];
        if (log) {
            for (const e of log.events) today.push(e);
            const hv = [];
            for (const k in log.harvested) {
                if (log.harvested[k] > 0) {
                    hv.push(log.harvested[k] + " " + (GOODS[k] ? GOODS[k].name.toLowerCase() : k));
                }
            }
            if (hv.length) today.push("Harvested so far: " + hv.join(", ") + ".");
            if (log.cooked) today.push("Meals cooked: " + log.cooked + ".");
            for (const e of log.social) today.push(e);
            for (const e of log.arrivals) today.push(e);
            for (const e of log.notes) today.push(e);
        }
        h += '<div class="entry today"><div class="entry-head"><b>Day ' + (dayOf(s.time) + 1) + ", so far</b><small>" + (WEATHER[s.weather.kind] ? WEATHER[s.weather.kind].name : "") + "</small></div>" +
            (today.length ? today.map((l) => "<p>" + esc(l) + "</p>").join("") : '<p class="hint">A quiet day on the roof so far.</p>') +
            "</div>";
        for (let k = s.journal.length - 1; k >= 0; k--) {
            const e = s.journal[k];
            h += '<div class="entry"><div class="entry-head">' + icon(weatherIcon(e.weather, false)) + "<b>Day " + (e.day + 1) + "</b><small>" + esc(e.title) + "</small>" +
                '<span class="delta ' + (e.delta >= 0 ? "pos" : "neg") + '">' + icon("leaf") + (e.delta >= 0 ? "+" : "") + e.delta + "</span></div>" +
                e.lines.map((l) => "<p>" + esc(l) + "</p>").join("") + "</div>";
        }
        if (!s.journal.length) {
            h += '<p class="hint">The first entry is written at midnight.</p>';
        }
        return h;
    }

    /* ---------- friends */

    hearts(level) {
        let h = '<span class="hearts">';
        for (let k = 1; k < FRIEND_LEVELS.length; k++) {
            h += '<i class="' + (k <= level ? "on" : "") + '">' + icon("heart") + "</i>";
        }
        return h + "</span>";
    }

    friendsSheet() {
        const s = this.s;
        let h = '<p class="hint">Neighbouring cities with gardens of their own. Visit any time, leave one gift a day, and trade. Friendship brings presents back.</p>';
        for (const f of FRIENDS) {
            const fs = s.friends[f.id];
            const lvl = friendLevel(fs.points);
            const nextAt = FRIEND_LEVELS[lvl + 1];
            const prog = nextAt ? (fs.points - FRIEND_LEVELS[lvl]) / (nextAt - FRIEND_LEVELS[lvl]) : 1;
            const reward = f.gifts.find((g) => g.at > lvl);
            const rText = reward ? (reward.decor ? ITEMS[reward.decor].name : reward.floor ? FLOORS[reward.floor].name : reward.crop ? CROPS[reward.crop].name : "") : "";
            const gifted = !canGift(s, f.id);
            const tier = friendTier(s, f);
            h += '<div class="friend" style="--tint:' + f.tint + '">' +
                '<div class="friend-top"><div><b>' + f.name + "</b><small>" + f.host + "'s rooftops · " + TIERS[Math.min(4, tier)].name + "</small></div>" + this.hearts(lvl) + "</div>" +
                "<p>" + esc(f.blurb) + "</p>" +
                '<small class="likes">' + icon("heart") + "Loves " + f.likes.map((g) => (GOODS[g] ? GOODS[g].name.toLowerCase() : g)).join(", ") + "</small>" +
                (nextAt ? '<div class="fprog">' + bar(prog, "fbar") + "<small>" + (rText ? "Next present: " + rText : "Friendship " + lvl) + "</small></div>" : '<small class="likes">Best of friends.</small>') +
                (fs.pending ? '<small class="likes">' + icon("gift") + "A thank-you is on its way.</small>" : "") +
                '<div class="btnrow"><button class="btn" data-act="visit:' + f.id + '">' + icon("visit") + "Visit</button>" +
                '<button class="btn primary" data-act="giftpick:' + f.id + '"' + (gifted ? " disabled" : "") + ">" + icon("gift") + (gifted ? "Gift left today" : "Leave a gift") + "</button></div>" +
                "</div>";
        }
        const market = hasEffect(s, "market");
        const offers = tradesToday(s, market);
        h += '<h3 class="sub">' + icon("trade") + " Today's trades</h3>";
        if (market) {
            h += '<p class="hint">' + icon("sparkle") + " It is market day: the travelling trader has extra offers.</p>";
        }
        h += '<div class="list">';
        for (const o of offers) {
            const fd = friendDef(o.fid);
            const ok = canTrade(s, o);
            h += '<div class="row trade"><div class="row-main"><b>' + esc(sideLabel(o.give)) + " " + icon("trade") + " " + esc(sideLabel(o.get)) + "</b><small>" + (fd ? fd.name : "Travelling trader") + " · " + (o.left > 0 ? o.left + " left today" : "done for today") + "</small></div>" +
                '<button class="btn small primary" data-act="trade:' + o.id + '"' + (ok ? "" : " disabled") + ">Trade</button></div>";
        }
        h += "</div>";
        if (!offers.length) {
            h += '<p class="hint">No offers today.</p>';
        }
        return h;
    }

    giftModal(fid) {
        const s = this.s;
        const f = friendDef(fid);
        const goods = giftable(s);
        let h = "<h2>A gift for " + f.host + "</h2><p>Leave something from your stores at " + f.name + ". Favourites count double.</p>";
        if (!goods.length) {
            h += '<p class="hint">Nothing in store yet. Harvests, meals, jam and honey all make good gifts.</p>';
        } else {
            h += '<div class="grid gifts">';
            goods.sort((a, b) => giftValue(f, b) - giftValue(f, a));
            for (const g of goods) {
                const liked = f.likes.includes(g);
                h += '<button class="tile" data-act="gift:' + fid + ":" + g + '"><i class="dot" style="background:' + GOODS[g].color + '"></i><b>' + GOODS[g].name + "</b><small>" + s.inv[g] + " in store" + (liked ? " · a favourite" : "") + "</small>" + (liked ? '<span class="fav">' + icon("heart") + "</span>" : "") + "</button>";
            }
            h += "</div>";
        }
        h += '<div class="m-actions"><button class="btn" data-act="m:close">Not now</button></div>';
        this.modal(h, { close: () => this.closeModal() });
    }

    /* -------------------------------------------------------- selection card */

    showCard() {
        this.armed = null;
        if (this.g.selection && narrow() && this.tab) {
            this.closeSheet();
        }
        this.renderCard();
    }

    renderCard() {
        const el = $("#card");
        const sel = this.g.selection;
        this.cardAt = performance.now();
        if (!sel || !this.s || this.g.visit) {
            el.classList.add("hide");
            el.dataset.html = "";
            document.body.classList.remove("has-card");
            return;
        }
        let h = "";
        if (sel.kind === "res") {
            h = this.residentCard(sel.id);
        } else if (sel.kind === "vis") {
            h = this.simpleCard(sel.p.name, "Visiting from the next block to see the garden.", this.g.R.personThumb(Object.assign({ id: "v" + sel.p.name }, sel.p)));
        } else if (sel.kind === "pet") {
            h = this.simpleCard(sel.p.name, "A neighbourhood cat. Wanders the roofs, naps in the sun and accepts a scratch now and then.", null);
        } else if (sel.kind === "building") {
            h = this.buildingCard(this.s.buildings[sel.b]);
        } else if (sel.kind === "cell") {
            h = this.cellCard(sel.i);
        }
        if (!h) {
            el.classList.add("hide");
            document.body.classList.remove("has-card");
            return;
        }
        h = '<button class="icon-btn card-x" data-act="deselect" title="Close">' + icon("close") + "</button>" + h;
        if (el.dataset.html !== h) {
            el.innerHTML = h;
            el.dataset.html = h;
        }
        el.classList.remove("hide");
        document.body.classList.add("has-card");
    }

    simpleCard(title, text, img) {
        return '<div class="card-head">' + (img ? '<img src="' + img + '" alt="">' : '<span class="tile-ico">' + icon("heart") + "</span>") + "<div><b>" + esc(title) + "</b><small>" + esc(text) + "</small></div></div>";
    }

    residentCard(id) {
        const s = this.s;
        const p = residentById(s, id);
        if (!p) {
            return "";
        }
        return '<div class="card-head"><img src="' + this.g.R.personThumb(p) + '" alt=""><div><b>' + esc(p.name) + "</b><small>" + p.traits.map((t) => TRAITS[t].name).join(", ") + "</small></div></div>" +
            '<div class="card-line"><small>' + moodWord(p.mood) + "</small>" + bar(p.mood / 100, "mood") + "</div>" +
            '<p class="act">' + esc(activityText(s, p)) + "</p>" +
            '<div class="btnrow"><button class="btn small" data-act="person:' + p.id + '">' + icon("info") + "Details</button>" +
            '<button class="btn small" data-act="follow:' + p.id + '">' + icon("follow") + "Follow</button></div>";
    }

    buildingCard(b) {
        const s = this.s;
        if (!b) {
            return "";
        }
        if (b.owned) {
            return this.cellCard(b.hatch);
        }
        let h = '<div class="card-head"><span class="tile-ico">' + icon("home") + "</span><div><b>" + esc(b.name) + "</b><small>" + plural(b.h, "floor") + " of grey flats · a bare roof with old clutter</small></div></div>";
        const cands = joinCandidates(s);
        if (tooSmall(b)) {
            h += '<p class="hint">Only a stairwell and a water tank up here. Too small for a garden.</p>';
        } else if (cands.includes(b)) {
            const jc = joinCost(s, b);
            const can = canJoin(s, b);
            h += "<p>The people here have been watching your garden grow. Invite them to join and the roof becomes yours to garden.</p>" +
                '<div class="card-line"><small>Needs greenness ' + jc.green + "</small>" + '<span class="costs">' + this.costHtml(jc.cost) + "</span></div>" +
                (can.ok ? "" : '<p class="need">' + esc(can.reason) + "</p>") +
                '<div class="btnrow"><button class="btn small primary" data-act="join:' + b.id + '"' + (can.ok ? "" : " disabled") + ">" + icon("expand") + "Invite to join</button></div>";
        } else {
            h += '<p class="hint">Not next to your roofs yet. Buildings join one neighbour at a time.</p>';
        }
        return h;
    }

    cellCard(i) {
        const s = this.s, R = this.g.R;
        const c = s.cells[i];
        if (!c) {
            return "";
        }
        const b = s.buildings[c.b];
        const x = i % W, y = Math.floor(i / W);
        if (!isOwnedCell(s, x, y)) {
            return this.buildingCard(b);
        }
        const workers = s.residents.filter((p) => p.act && p.act.target === i && !p.inside && p.act.phase === "work");
        const who = workers.length ? '<p class="act">' + workers.map((p) => esc(p.name + ": " + activityText(s, p).toLowerCase())).join(". ") + ".</p>" : "";
        const floor = FLOORS[c.floor] ? FLOORS[c.floor].name : "";
        if (c.junk) {
            const j = JUNK[c.junk];
            return '<div class="card-head"><img src="' + R.junkThumb(c.junk) + '" alt=""><div><b>' + j.name + "</b><small>Old clutter</small></div></div>" +
                "<p>A gatherer will clear this for " + j.supplies + " supplies" + (j.seeds ? " and a packet of seeds" : "") + ".</p>" + who;
        }
        const it = c.item;
        if (!it) {
            return '<div class="card-head"><img src="' + R.floorThumb(c.floor) + '" alt=""><div><b>Empty tile</b><small>' + floor + " · " + esc(b.name) + "</small></div></div>" +
                '<div class="btnrow"><button class="btn small primary" data-act="buildhere">' + icon("build") + "Build something</button></div>";
        }
        const def = ITEMS[it.id];
        let h = '<div class="card-head"><img src="' + R.itemThumb(it.id) + '" alt=""><div><b>' + def.name + "</b><small>" + floor + " · " + esc(b.name) + "</small></div></div>";
        if (it.built < 1) {
            h += '<div class="card-line"><small>Blueprint, ' + pct(it.built) + "% built</small>" + bar(it.built, "grow") + "</div>" +
                '<p class="hint">Residents on the build job will finish it.</p>' + who +
                '<div class="btnrow"><button class="btn small" data-act="cancelbp:' + i + '">' + icon("close") + "Cancel (all supplies back)</button></div>";
            return h;
        }
        if (def.fixed) {
            const living = s.residents.filter((p) => p.home === b.id);
            const tier = TIERS[b.tier || 0];
            h += "<p>Stairs down into " + esc(b.name) + ", " + plural(b.h, "floor") + ". " + (living.length ? living.map((p) => esc(p.name)).join(", ") + " live here." : "Nobody lives here yet.") + "</p>" +
                '<div class="card-line"><small>Roof: ' + tier.name + "</small>" + bar(Math.min(1, (b.cellCount ? b.score / b.cellCount : 0) / TIERS[4].min), "grow") + "</div>";
            return h;
        }
        if (def.plot) {
            const crop = it.crop ? CROPS[it.crop] : null;
            if (crop) {
                h += '<div class="card-line"><small>' + crop.name + (it.growth >= 1 ? ", ripe" : ", " + pct(it.growth) + "% grown") + "</small>" + bar(it.growth, "grow") + "</div>";
                h += '<div class="card-line"><small>Soil moisture</small>' + bar(it.moist, "water") + "</div>";
                const tags = [];
                if ((it.pest || 0) > 0) tags.push('<span class="tag warn">Aphids</span>');
                if (it.boost) tags.push('<span class="tag">Compost</span>');
                if (s.d.bees[i]) tags.push('<span class="tag">Bees nearby</span>');
                if (s.d.shade[i]) tags.push('<span class="tag">Shaded</span>');
                if (s.d.guard[i]) tags.push('<span class="tag">Herb guard</span>');
                if (tags.length) h += '<div class="tags">' + tags.join("") + "</div>";
            } else {
                h += '<p class="hint">' + (it.plan ? "Waiting for " + CROPS[it.plan].name.toLowerCase() + " to be sown." : "Choose a crop to grow here.") + "</p>";
            }
            const opts = Object.keys(CROPS).filter((id) => CROPS[id].plots.includes(def.plot) && cropUnlocked(s, id));
            h += '<small class="label">Grow here</small><div class="crops">' + opts.map((id) => '<button class="crop' + (it.plan === id ? " on" : "") + '" data-act="plan:' + i + ":" + id + '" title="' + esc(CROPS[id].name + ", " + CROPS[id].days + " days") + '"><img src="' + R.cropThumb(id) + '" alt=""><small>' + CROPS[id].name + "</small></button>").join("") + "</div>";
            if (crop && it.plan && it.plan !== it.crop) {
                h += '<p class="hint">' + (crop.regrow !== undefined ? "The " + crop.name.toLowerCase() + " comes out at its next harvest." : "Sown after this harvest.") + "</p>" +
                    '<div class="btnrow"><button class="btn small" data-act="replant:' + i + '">' + icon("seeds") + "Pull up now and replant</button></div>";
            }
        } else {
            h += "<p>" + esc(def.desc) + "</p>";
        }
        if (it.stock !== undefined && (it.id === "coop" || it.id === "beehive" || it.id === "compost")) {
            const what = it.id === "coop" ? "Eggs" : it.id === "beehive" ? "Honey" : "Compost";
            h += '<div class="card-line"><small>' + what + " ready</small><b>" + Math.floor(it.stock || 0) + "</b></div>";
        }
        if (it.leak) {
            h += '<p class="need">' + icon("water") + " Leaking. A resident on the repair job will fix it.</p>";
        } else if (it.cond < 0.35) {
            h += '<div class="card-line"><small>Worn, waiting for a repair</small>' + bar(it.cond, "neg") + "</div>";
        } else if (it.cond < 0.9) {
            h += '<div class="card-line"><small>Condition</small>' + bar(it.cond) + "</div>";
        }
        h += who;
        const armed = this.armed === "remove:" + i;
        h += '<div class="btnrow"><button class="btn small' + (armed ? " danger" : "") + '" data-act="remove:' + i + '">' + icon("trash") + (armed ? "Tap again to remove" : "Remove") + "</button></div>";
        return h;
    }

    /* -------------------------------------------------------- tools and visits */

    showTool(tool) {
        const el = $("#buildbar");
        const R = this.g.R;
        document.body.classList.toggle("tooling", !!tool);
        if (!tool) {
            el.classList.add("hide");
            if (this.tab === "build") {
                this.renderSheet();
            }
            return;
        }
        if (narrow() && this.tab) {
            this.closeSheet();
        }
        let img = "", title = "", sub = "";
        if (tool.kind === "item") {
            const def = ITEMS[tool.id];
            img = '<img src="' + R.itemThumb(tool.id) + '" alt="">';
            title = def.name;
            sub = '<span class="costs">' + this.costHtml(def.cost) + "</span> Tap a glowing tile";
        } else if (tool.kind === "floor") {
            const def = FLOORS[tool.id];
            img = '<img src="' + R.floorThumb(tool.id) + '" alt="">';
            title = def.name;
            sub = '<span class="costs">' + this.costHtml(def.cost) + "</span> per tile";
        } else if (tool.kind === "remove") {
            img = '<span class="tile-ico">' + icon("trash") + "</span>";
            title = "Remove";
            sub = "Tap an item. Built items give half back.";
        } else if (tool.kind === "join") {
            img = '<span class="tile-ico">' + icon("expand") + "</span>";
            title = "Invite a building";
            sub = "Tap a glowing roof next to yours.";
        }
        el.innerHTML = img + '<div class="bb-text"><b>' + title + "</b><small>" + sub + "</small></div>" +
            '<button class="btn small" data-act="toolchange">' + icon("build") + "<span>Change</span></button>" +
            '<button class="btn small primary" data-act="tooldone">' + icon("check") + "<span>Done</span></button>";
        el.classList.remove("hide");
        if (this.tab === "build") {
            this.renderSheet();
        }
    }

    showVisit(visit) {
        const el = $("#visitbar");
        document.body.classList.toggle("visiting", !!visit);
        if (!visit) {
            el.classList.add("hide");
            this.renderCard();
            return;
        }
        this.closeSheet();
        $("#card").classList.add("hide");
        const f = friendDef(visit.visit.fid);
        const gifted = !canGift(this.s, f.id);
        el.innerHTML = '<div class="bb-text"><b>' + icon("visit") + " " + f.name + "</b><small>" + f.host + "'s rooftops. " + esc(f.blurb) + "</small></div>" +
            '<button class="btn small" data-act="giftpick:' + f.id + '"' + (gifted ? " disabled" : "") + ">" + icon("gift") + "<span>" + (gifted ? "Gift left" : "Leave a gift") + "</span></button>" +
            '<button class="btn small primary" data-act="home">' + icon("home") + "<span>Go home</span></button>";
        el.classList.remove("hide");
    }

    /* -------------------------------------------------------- modals */

    modal(html, acts = {}) {
        const m = $("#modal");
        this.modalActs = acts;
        m.innerHTML = '<div class="modal-card">' + html + "</div>";
        m.classList.remove("hide");
        document.body.classList.add("modal-open");
        const inp = $("input[type=text]", m);
        if (inp && !narrow()) {
            setTimeout(() => inp.focus(), 60);
        }
        const g = this.g;
        g.sound.play("open");
    }

    closeModal() {
        const m = $("#modal");
        m.classList.add("hide");
        m.innerHTML = "";
        this.modalActs = {};
        document.body.classList.remove("modal-open");
        if (this.tab === "friends" || this.g.visit) {
            this.renderSheet(true);
            if (this.g.visit) {
                this.showVisit(this.g.visit);
            }
        }
    }

    intro() {
        const html =
            '<div class="m-art">' + icon("leaf") + "</div>" +
            "<h2>Welcome to Roofora</h2>" +
            "<p>The city grew upward: grey block on grey block, as far as you can see. On one flat roof, three neighbours have started a garden.</p>" +
            "<p>You are the quiet planner. Choose who tends what, place planters and benches, learn new ideas, and watch the city turn green. Nothing here is urgent, and the garden keeps growing while you are away.</p>" +
            '<label class="field"><span>Name your city</span><input type="text" id="mName" maxlength="32" value="Roofora" autocomplete="off"></label>' +
            '<div class="m-actions"><button class="btn primary" data-act="m:start">' + icon("leaf") + "Start gardening</button></div>";
        this.modal(html, {
            start: () => {
                const n = $("#mName").value;
                this.g.rename(n || "Roofora");
                this.closeModal();
                this.toast("Tap anything on the roof to see what it is.");
                setTimeout(() => this.toast("Open Work to choose who does which jobs."), 2900);
                this.g.requestSave(true);
            }
        });
    }

    awaySummary(sum, ms, bonus, cb) {
        let h = "";
        let done = false;
        const finish = (take) => {
            if (done) {
                return;
            }
            done = true;
            this.closeModal();
            cb(take);
            this.refreshTop();
        };
        if (sum) {
            h += '<div class="m-art">' + icon("journal") + "</div><h2>While you were away</h2>" +
                "<p>You were gone for " + realSpan(ms) + ". On the roof, " + gameSpan(sum.minutes) + " went by.</p>";
            const cells = [
                [sum.harvested, "harvested"], [sum.meals, "meals cooked"], [sum.built, "things built"],
                [sum.cleared, "clutter cleared"], [sum.ideas, "ideas"], [sum.chats, "chats"]
            ].filter((c) => c[0] > 0);
            h += '<div class="stats">' + cells.map((c) => "<span><b>" + c[0] + "</b><small>" + c[1] + "</small></span>").join("") +
                '<span class="green"><b>' + (sum.greenDelta >= 0 ? "+" : "") + sum.greenDelta + "</b><small>greenness</small></span></div>";
            const notes = sum.notes.slice(-8);
            if (notes.length) {
                h += '<div class="away-notes">' + notes.map((n) => "<p>" + icon(NOTE_ICON[n.kind] || "leaf") + "<span>" + esc(n.text) + "</span></p>").join("") + "</div>";
            }
            if (sum.newEntries.length) {
                h += '<p class="hint">' + plural(sum.newEntries.length, "new journal entry", "new journal entries") + ' in the <button class="linkish" data-act="m:journal">journal</button>.</p>';
            }
        } else {
            h += '<div class="m-art">' + icon("sun") + "</div><h2>Good morning</h2><p>The neighbours left a little something by the hatch.</p>";
        }
        if (bonus) {
            const parts = Object.keys(bonus).map((k) => '<span class="cost">' + icon(k) + "+" + bonus[k] + "</span>");
            h += '<div class="bonus"><small>A small daily gift</small><div class="costs">' + parts.join("") + "</div></div>" +
                '<div class="m-actions"><button class="btn" data-act="m:skip">Skip</button><button class="btn primary" data-act="m:take">' + icon("gift") + "Take it</button></div>";
        } else {
            h += '<div class="m-actions"><button class="btn primary" data-act="m:ok">Back to the garden</button></div>';
        }
        this.modal(h, {
            take: () => finish(true),
            skip: () => finish(false),
            ok: () => finish(false),
            close: () => finish(false),
            journal: () => {
                finish(!!bonus);
                this.openTab("journal");
            }
        });
    }

    settings() {
        const g = this.g, p = g.prefs;
        const where = g.store.mode === "server" ? "Saved to your ArozOS account" : "Saved in this browser";
        const slider = (k, label) => '<label class="field slider"><span>' + label + '</span><input type="range" min="0" max="1" step="0.05" value="' + p[k] + '" data-pref="' + k + '"></label>';
        const html =
            "<h2>Settings</h2>" +
            '<label class="field"><span>City name</span><span class="inline"><input type="text" id="sName" maxlength="32" value="' + esc(this.s.name) + '" autocomplete="off"><button class="btn small primary" data-act="m:rename">Save</button></span></label>' +
            '<h3 class="sub">' + icon("music") + " Sound</h3>" +
            slider("music", "Music") + slider("ambience", "City and birds") + slider("sfx", "Effects") +
            '<h3 class="sub">Display</h3>' +
            '<div class="policy"><b>Detail</b><div class="seg"><button class="' + (p.quality !== "low" ? "on" : "") + '" data-act="m:qhigh">Sharp</button><button class="' + (p.quality === "low" ? "on" : "") + '" data-act="m:qlow">Light (saves battery)</button></div></div>' +
            '<div class="policy"><b>News ticker</b><div class="seg"><button class="' + (p.ticker ? "on" : "") + '" data-act="m:tickon">Show</button><button class="' + (!p.ticker ? "on" : "") + '" data-act="m:tickoff">Hide</button></div></div>' +
            '<details class="help"><summary>' + icon("info") + " How to play</summary>" + HELP.map((t) => "<p>" + t + "</p>").join("") + "</details>" +
            '<p class="hint">' + where + ". The game saves on its own.</p>" +
            '<div class="m-actions spread"><button class="btn danger-outline" data-act="m:reset">' + icon("trash") + 'Start a new city</button><button class="btn primary" data-act="m:close">Done</button></div>';
        const again = () => this.settings();
        this.modal(html, {
            close: () => this.closeModal(),
            rename: () => {
                g.rename($("#sName").value);
                this.toast("Renamed.");
            },
            qhigh: () => {
                g.setPrefs({ quality: "high" });
                again();
            },
            qlow: () => {
                g.setPrefs({ quality: "low" });
                again();
            },
            tickon: () => {
                g.setPrefs({ ticker: true });
                this.applyPrefs();
                again();
            },
            tickoff: () => {
                g.setPrefs({ ticker: false });
                this.applyPrefs();
                again();
            },
            reset: () => this.resetConfirm()
        });
    }

    resetConfirm() {
        const html =
            "<h2>Start a new city?</h2>" +
            "<p>This replaces " + esc(this.s.name) + ", its residents, garden and journal with a fresh roof. It cannot be undone.</p>" +
            '<label class="field"><span>Name the new city</span><input type="text" id="rName" maxlength="32" value="Roofora" autocomplete="off"></label>' +
            '<div class="m-actions"><button class="btn" data-act="m:back">Keep my city</button><button class="btn danger" data-act="m:go">Start over</button></div>';
        this.modal(html, {
            back: () => this.settings(),
            go: async () => {
                const n = $("#rName").value || "Roofora";
                this.closeModal();
                this.closeSheet();
                await this.g.newGame(n);
                this.toast("A fresh roof. Welcome to " + n + ".");
            }
        });
    }
}
