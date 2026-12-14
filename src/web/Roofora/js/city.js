/*
    Roofora - city.js

    The city state: generation of a new city, cell and building helpers,
    placing and removing roof items, joining neighbouring buildings, and the
    derived tables (water capacity, greenness, roof tiers, shade, bees,
    beauty) that the simulation and UI read. Derived data lives in state.d
    and is never saved.
*/

import { makeRng, hash01, irange, pick, shuffle } from "./rng.js";
import {
    TIME, ITEMS, FLOORS, CROPS, JUNK, TECH, TIERS, TECH_TIERS, BUILDING_WORDS, JOBS, POLICIES, FRIENDS,
    PLOT_YIELD, GREEN_MILESTONES
} from "./data.js";
import { makeResident } from "./residents.js";

export const W = 14;
export const H = 14;

export function idx(x, y) {
    return y * W + x;
}

export function inGrid(x, y) {
    return x >= 0 && y >= 0 && x < W && y < H;
}

export function cellAt(state, x, y) {
    return inGrid(x, y) ? state.cells[idx(x, y)] : null;
}

export function dayOf(t) {
    return Math.floor(t / TIME.DAY);
}

export function minuteOfDay(t) {
    return ((t % TIME.DAY) + TIME.DAY) % TIME.DAY;
}

export function hourOf(t) {
    return minuteOfDay(t) / 60;
}

export function clockLabel(t) {
    const m = Math.floor(minuteOfDay(t));
    const hh = Math.floor(m / 60);
    const mm = m % 60;
    return String(hh).padStart(2, "0") + ":" + String(mm).padStart(2, "0");
}

export function buildingOf(state, cell) {
    return cell && cell.b >= 0 ? state.buildings[cell.b] : null;
}

export function isOwnedCell(state, x, y) {
    const c = cellAt(state, x, y);
    return !!(c && c.b >= 0 && state.buildings[c.b].owned);
}

/* ------------------------------------------------------------ generation */

function buildingName(r, used) {
    for (let i = 0; i < 40; i++) {
        const n = pick(r, BUILDING_WORDS[0]) + " " + pick(r, BUILDING_WORDS[1]);
        if (!used.has(n)) {
            used.add(n);
            return n;
        }
    }
    return "No. " + (used.size + 1);
}

const CLUTTER = ["acunit", "vent", "crates", "pipes", "antenna", "dish", "rubble", "vent", "acunit"];

export function newCity(seed, cityName) {
    const r = makeRng(seed);
    const cells = [];
    for (let i = 0; i < W * H; i++) {
        cells.push({ h: 0, b: -1, floor: "concrete", item: null, junk: null });
    }
    const buildings = [];
    const used = new Set();

    const add = (x0, y0, w, d, h, owned) => {
        const id = buildings.length;
        const b = {
            id, x: x0, y: y0, w, d, h, owned: !!owned,
            name: buildingName(r, used),
            tint: Math.floor(r() * 1000),
            hatch: idx(x0, y0),
            joined: owned ? 0 : -1,
            folk: Math.max(1, Math.min(3, Math.floor(h / 2)))
        };
        buildings.push(b);
        for (let y = y0; y < y0 + d; y++) {
            for (let x = x0; x < x0 + w; x++) {
                const c = cells[idx(x, y)];
                c.b = id;
                c.h = h;
            }
        }
        return b;
    };

    //Your building: 3 x 3, six floors, in the middle of the block. It is
    //the tallest one around so its roof is never hidden behind another.
    const home = add(5, 5, 3, 3, 6, true);

    const cx = W / 2, cy = H / 2;
    const maxD = Math.hypot(cx, cy);
    for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
            if (cells[idx(x, y)].b >= 0) {
                continue;
            }
            //Widest free run, then the depth that run allows
            let maxW = 0;
            while (x + maxW < W && cells[idx(x + maxW, y)].b < 0 && maxW < 4) {
                maxW++;
            }
            let w = Math.min(maxW, irange(r, 2, 4));
            if (maxW >= 2 && w < 2) {
                w = 2;
            }
            let d = irange(r, 2, 4);
            let ok = 1;
            for (; ok < d; ok++) {
                let free = y + ok < H;
                for (let k = 0; free && k < w; k++) {
                    if (cells[idx(x + k, y + ok)].b >= 0) {
                        free = false;
                    }
                }
                if (!free) {
                    break;
                }
            }
            d = ok;
            const dist = Math.hypot(x + w / 2 - cx, y + d / 2 - cy) / maxD;
            let h = Math.round(2 + 4.5 * (1 - dist) + (r() * 3 - 1));
            //Keep neighbours from matching heights so the skyline reads
            const left = x > 0 ? cells[idx(x - 1, y)].h : -1;
            const up = y > 0 ? cells[idx(x, y - 1)].h : -1;
            if (h === left || h === up) {
                h += r() < 0.5 ? -1 : 1;
            }
            if (h === left || h === up) {
                h += r() < 0.5 ? -1 : 2;
            }
            const near = x + w > home.x - 3 && x < home.x + home.w + 3 && y + d > home.y - 3 && y < home.y + home.d + 3;
            h = Math.max(1, Math.min(near ? home.h - 1 : 8, h));
            add(x, y, w, d, h, false);
        }
    }

    //Clutter on every roof but yours
    for (const b of buildings) {
        if (b.owned) {
            continue;
        }
        const area = b.w * b.d;
        const list = [];
        for (let y = b.y; y < b.y + b.d; y++) {
            for (let x = b.x; x < b.x + b.w; x++) {
                if (idx(x, y) !== b.hatch) {
                    list.push(idx(x, y));
                }
            }
        }
        shuffle(r, list);
        if (area >= 4 && r() < 0.45 && list.length) {
            cells[list.pop()].junk = "tower";
        }
        for (const i of list) {
            if (r() < 0.42) {
                cells[i].junk = pick(r, CLUTTER);
            }
        }
        cells[b.hatch].item = { id: "hatch", built: 1, cond: 1 };
    }

    //Your roof: a hatch, a little garden already started, old clutter
    const put = (x, y, item) => {
        cells[idx(x, y)].item = Object.assign({ built: 1, cond: 1 }, item);
    };
    put(5, 5, { id: "hatch" });
    put(6, 5, { id: "planter", plan: "lettuce", crop: "lettuce", growth: 0.62, moist: 0.8, quality: 1 });
    put(7, 6, { id: "planter", plan: "radish", crop: "radish", growth: 0.15, moist: 0.5, quality: 1 });
    put(5, 6, { id: "barrel" });
    put(6, 7, { id: "stove" });
    cells[idx(7, 5)].junk = "crates";
    cells[idx(5, 7)].junk = "acunit";
    cells[idx(7, 7)].junk = "rubble";

    const policies = {};
    for (const k in POLICIES) {
        policies[k] = POLICIES[k].def;
    }

    const state = {
        version: 1,
        seed: seed >>> 0,
        rng: (seed * 2654435761) >>> 0,
        name: cityName || "Roofora",
        created: Date.now(),
        savedAt: Date.now(),
        time: TIME.START,
        speed: 1,
        cells,
        buildings,
        res: { water: 24, supplies: 14, seeds: 8, compost: 0, ideas: 4, scraps: 2 },
        inv: { lettuce: 4, radish: 2, meal: 5 },
        residents: [],
        rel: {},
        nextId: 1,
        tech: { basics: true },
        extra: { items: {}, crops: {}, floors: {} },
        policies,
        joins: 0,
        today: null,
        weather: { kind: "clear", until: 0 },
        effects: [],
        journal: [],
        dayLog: null,
        stats: { harvested: 0, meals: 0, built: 0, ideas: 0, chats: 0, cleared: 0, gifts: 0, trades: 0 },
        greenHistory: [],
        bestGreen: 0,
        milestones: 0,
        friends: {},
        trades: {},
        salvageDay: -1,
        salvageLeft: 0,
        bonusDate: "",
        pets: [],
        visitors: [],
        firstDay: true
    };
    for (const f of FRIENDS) {
        state.friends[f.id] = { points: 0, giftDay: -1, pending: null, level: 0 };
    }

    for (let i = 0; i < 3; i++) {
        const res = makeResident(state, home.id);
        res.x = 5.5 + (i === 0 ? 1 : 0);
        res.y = 5.5 + (i === 1 ? 1 : i === 2 ? 0.5 : 0);
        state.residents.push(res);
    }
    //At least one green thumb in the starting crew
    if (!state.residents.some((p) => p.traits.includes("greenthumb"))) {
        const p = state.residents[0];
        p.traits = ["greenthumb"].concat(p.traits.filter((t) => t !== "greenthumb")).slice(0, 2);
    }
    state.dayLog = freshDayLog(dayOf(state.time));
    return state;
}

export function freshDayLog(day) {
    return { day, harvested: {}, cooked: 0, built: [], cleared: 0, ideas: 0, events: [], social: [], notes: [], arrivals: [], water: 0 };
}

/* ------------------------------------------------------------ unlocks */

export function techDone(state, id) {
    return !!state.tech[id];
}

export function itemUnlocked(state, id) {
    const def = ITEMS[id];
    if (!def || def.fixed) {
        return false;
    }
    if (def.gift) {
        return !!state.extra.items[id];
    }
    return techDone(state, def.tech);
}

export function cropUnlocked(state, id) {
    const def = CROPS[id];
    if (!def) {
        return false;
    }
    if (state.extra.crops[id]) {
        return true;
    }
    return def.tech !== "gift" && techDone(state, def.tech);
}

export function floorUnlocked(state, id) {
    const def = FLOORS[id];
    if (!def) {
        return false;
    }
    if (def.gift) {
        return !!state.extra.floors[id];
    }
    return techDone(state, def.tech);
}

export function techTierOpen(state, tier) {
    const t = TECH_TIERS.find((x) => x.tier === tier);
    return !t || state.bestGreen >= t.green;
}

export function techAvailable(state, tech) {
    if (techDone(state, tech.id)) {
        return { ok: false, reason: "Learned" };
    }
    if (!techTierOpen(state, tech.tier)) {
        const t = TECH_TIERS.find((x) => x.tier === tech.tier);
        return { ok: false, reason: "Needs greenness " + t.green };
    }
    for (const q of tech.req) {
        if (!techDone(state, q)) {
            return { ok: false, reason: "Needs " + TECH.find((x) => x.id === q).name };
        }
    }
    if (state.res.ideas < tech.cost) {
        return { ok: false, reason: "Needs " + tech.cost + " ideas", afford: false, open: true };
    }
    return { ok: true };
}

export function learnTech(state, id) {
    const tech = TECH.find((t) => t.id === id);
    if (!tech || !techAvailable(state, tech).ok) {
        return false;
    }
    state.res.ideas -= tech.cost;
    state.tech[id] = true;
    markDirty(state);
    return true;
}

/* ------------------------------------------------------------ costs */

export function canAfford(state, cost) {
    for (const k in cost) {
        if ((state.res[k] || 0) < cost[k]) {
            return false;
        }
    }
    return true;
}

export function pay(state, cost) {
    for (const k in cost) {
        state.res[k] = (state.res[k] || 0) - cost[k];
    }
}

export function refund(state, cost, part) {
    for (const k in cost) {
        state.res[k] = (state.res[k] || 0) + Math.floor(cost[k] * part);
    }
}

/* ------------------------------------------------------------ placing */

export function canPlace(state, x, y, id) {
    const def = ITEMS[id];
    const c = cellAt(state, x, y);
    if (!def || !c) {
        return { ok: false, reason: "Nothing to place" };
    }
    if (!isOwnedCell(state, x, y)) {
        return { ok: false, reason: "Not your roof yet" };
    }
    if (c.item) {
        return { ok: false, reason: "Tile is taken" };
    }
    if (c.junk) {
        return { ok: false, reason: "Clear the clutter first" };
    }
    if (!itemUnlocked(state, id)) {
        return { ok: false, reason: "Not unlocked" };
    }
    if (!canAfford(state, def.cost)) {
        return { ok: false, reason: "Not enough supplies" };
    }
    return { ok: true };
}

export function placeItem(state, x, y, id) {
    if (!canPlace(state, x, y, id).ok) {
        return false;
    }
    const def = ITEMS[id];
    pay(state, def.cost);
    const item = { id, built: 0, cond: 1 };
    if (def.plot) {
        item.plan = defaultPlan(state, def.plot);
        item.crop = null;
        item.growth = 0;
        item.moist = 0.6;
    }
    cellAt(state, x, y).item = item;
    markDirty(state);
    return true;
}

export function defaultPlan(state, plot) {
    const order = plot === "tree" ? ["apple", "lemon", "fig"] : ["tomato", "beans", "strawberry", "lettuce", "basil", "radish"];
    for (const id of order) {
        if (cropUnlocked(state, id) && CROPS[id].plots.includes(plot)) {
            return id;
        }
    }
    for (const id in CROPS) {
        if (cropUnlocked(state, id) && CROPS[id].plots.includes(plot)) {
            return id;
        }
    }
    return null;
}

//Remove an item: a blueprint refunds fully, a built item half
export function removeItem(state, x, y) {
    const c = cellAt(state, x, y);
    if (!c || !c.item || ITEMS[c.item.id].fixed || !isOwnedCell(state, x, y)) {
        return false;
    }
    const def = ITEMS[c.item.id];
    refund(state, def.cost, c.item.built >= 1 ? 0.5 : 1);
    c.item = null;
    markDirty(state);
    return true;
}

export function setFloor(state, x, y, id) {
    const c = cellAt(state, x, y);
    const def = FLOORS[id];
    if (!c || !def || !isOwnedCell(state, x, y) || c.floor === id || !floorUnlocked(state, id)) {
        return false;
    }
    if (!canAfford(state, def.cost)) {
        return false;
    }
    pay(state, def.cost);
    c.floor = id;
    markDirty(state);
    return true;
}

/* ------------------------------------------------------------ joining */

//A one-tile roof is only a stairwell: nothing to garden on
export function tooSmall(b) {
    return b.w * b.d < 2;
}

export function joinCandidates(state) {
    const out = [];
    for (const b of state.buildings) {
        if (b.owned || tooSmall(b)) {
            continue;
        }
        let touches = false;
        for (let y = b.y; y < b.y + b.d && !touches; y++) {
            for (let x = b.x; x < b.x + b.w && !touches; x++) {
                for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                    if (isOwnedCell(state, x + dx, y + dy)) {
                        touches = true;
                        break;
                    }
                }
            }
        }
        if (touches) {
            out.push(b);
        }
    }
    return out;
}

//The neighbours join once the roofs you already have look green enough:
//one greenness per roof tile you own (hatches not counted), which leaves
//room for water, kitchen and work items, so greening what you have always
//opens the next building
export function joinCost(state, b) {
    const k = state.joins + 1;
    let tiles = 0;
    for (const o of state.buildings) {
        if (o.owned) {
            tiles += o.w * o.d - 1;
        }
    }
    return {
        cost: { supplies: 12 + 6 * k + 2 * b.h + b.w * b.d },
        green: Math.max(10, tiles)
    };
}

export function canJoin(state, b) {
    if (!b || b.owned) {
        return { ok: false, reason: "Already part of your garden" };
    }
    if (tooSmall(b)) {
        return { ok: false, reason: "Too small for a garden: just a stairwell" };
    }
    if (!joinCandidates(state).includes(b)) {
        return { ok: false, reason: "Only buildings next to yours can join" };
    }
    const jc = joinCost(state, b);
    if (state.bestGreen < jc.green) {
        return { ok: false, reason: "The neighbours want to see greenness " + jc.green + " first" };
    }
    if (!canAfford(state, jc.cost)) {
        return { ok: false, reason: "Needs " + jc.cost.supplies + " supplies" };
    }
    return { ok: true };
}

export function joinBuilding(state, b) {
    if (!canJoin(state, b).ok) {
        return false;
    }
    pay(state, joinCost(state, b).cost);
    b.owned = true;
    b.joined = dayOf(state.time);
    state.joins++;
    markDirty(state);
    return true;
}

/* ------------------------------------------------------------ derived */

export function markDirty(state) {
    if (state.d) {
        state.d.dirty = true;
    }
}

function forArea(x, y, rad, fn) {
    for (let dy = -rad; dy <= rad; dy++) {
        for (let dx = -rad; dx <= rad; dx++) {
            if (inGrid(x + dx, y + dy)) {
                fn(idx(x + dx, y + dy));
            }
        }
    }
}

//Greenness one cell gives (crops count by how grown they are)
export function cellGreen(c) {
    let g = FLOORS[c.floor] ? FLOORS[c.floor].green : 0;
    const it = c.item;
    if (it && it.built >= 1) {
        const def = ITEMS[it.id];
        g += def.green || 0;
        if (it.crop) {
            const crop = CROPS[it.crop];
            g += crop.green * Math.min(1, 0.25 + it.growth) * (PLOT_YIELD[def.plot] > 1 ? 1.2 : 1);
        }
    }
    return g;
}

export function cellBeauty(c) {
    let b = FLOORS[c.floor] ? FLOORS[c.floor].beauty : 0;
    if (c.junk) {
        b -= 1.5;
    }
    const it = c.item;
    if (it && it.built >= 1) {
        const def = ITEMS[it.id];
        b += (def.beauty || 0) * (it.cond < 0.35 ? 0.3 : 1);
        if (it.crop) {
            b += 0.6 + (CROPS[it.crop].pollen ? 0.8 : 0);
        }
    }
    return b;
}

export function tierFor(score) {
    let t = TIERS[0];
    for (const x of TIERS) {
        if (score >= x.min) {
            t = x;
        }
    }
    return t;
}

export function derive(state) {
    const d = state.d || (state.d = {});
    d.dirty = false;
    d.ver = (d.ver || 0) + 1;
    const N = W * H;
    d.shade = new Uint8Array(N);
    d.bees = new Uint8Array(N);
    d.guard = new Uint8Array(N);
    d.beauty = new Float32Array(N);
    d.waterCap = 20;
    d.catch = 0;
    d.pump = 0;
    d.plots = [];
    d.seats = [];
    d.study = [];
    d.kitchens = [];
    d.compost = [];
    d.hives = [];
    d.coops = [];
    d.blueprints = [];
    d.junk = [];
    d.lights = [];
    d.stages = 0;
    d.birds = 0;
    d.workbenches = 0;
    d.hearty = false;
    d.owned = [];
    d.housing = 0;
    d.cafes = 0;

    const rawBeauty = new Float32Array(N);
    let green = 0;
    for (const b of state.buildings) {
        b.score = 0;
        b.cellCount = 0;
        if (b.owned) {
            d.housing += b.h;
        }
    }
    for (let i = 0; i < N; i++) {
        const c = state.cells[i];
        const b = c.b >= 0 ? state.buildings[c.b] : null;
        if (!b || !b.owned) {
            continue;
        }
        const x = i % W, y = Math.floor(i / W);
        d.owned.push(i);
        const g = cellGreen(c);
        green += g;
        b.score += g;
        b.cellCount++;
        rawBeauty[i] = cellBeauty(c);
        if (c.junk) {
            d.junk.push(i);
        }
        const it = c.item;
        if (!it) {
            continue;
        }
        const def = ITEMS[it.id];
        if (it.built < 1) {
            d.blueprints.push(i);
            continue;
        }
        if (def.cap) {
            d.waterCap += def.cap;
        }
        if (def.catch && it.cond > 0.2) {
            d.catch += def.catch;
        }
        if (def.pump && it.cond > 0.2) {
            d.pump += def.pump;
        }
        if (def.plot) {
            d.plots.push(i);
        }
        if (def.seat) {
            d.seats.push(i);
        }
        if (def.study) {
            d.study.push(i);
        }
        if (def.cook) {
            d.kitchens.push(i);
            if (def.hearty) {
                d.hearty = true;
            }
        }
        if (it.id === "compost") {
            d.compost.push(i);
        }
        if (def.bees) {
            d.hives.push(i);
            forArea(x, y, 2, (j) => { d.bees[j] = 1; });
        }
        if (def.eggs) {
            d.coops.push(i);
        }
        if (def.shade) {
            forArea(x, y, 1, (j) => { d.shade[j] = 1; });
        }
        if (def.light) {
            d.lights.push(i);
        }
        if (it.id === "stage") {
            d.stages++;
        }
        if (it.id === "cafe") {
            d.cafes++;
        }
        if (def.birds) {
            d.birds++;
        }
        if (def.salvage) {
            d.workbenches++;
        }
        if (it.crop && CROPS[it.crop].guard) {
            forArea(x, y, 1, (j) => { d.guard[j] = 1; });
        }
        if (def.plot === "glass") {
            d.shade[i] = 1;
        }
    }
    //Beauty around a cell: its own plus a share of its neighbours'
    for (const i of d.owned) {
        const x = i % W, y = Math.floor(i / W);
        let s = rawBeauty[i];
        forArea(x, y, 1, (j) => {
            if (j !== i) {
                s += rawBeauty[j] * 0.35;
            }
        });
        d.beauty[i] = s;
    }
    for (const b of state.buildings) {
        b.tier = b.owned ? tierFor(b.cellCount ? b.score / b.cellCount : 0).id : 0;
    }
    d.green = Math.round(green * 2);
    return d;
}

export function greenness(state) {
    if (!state.d || state.d.dirty) {
        derive(state);
    }
    return state.d.green;
}

export function nextMilestone(state) {
    return GREEN_MILESTONES.find((m) => m > state.bestGreen) || null;
}

export function homeCapacity(state) {
    return state.d ? state.d.housing : 0;
}

//Water a resident may use for normal watering (keeps the reserve)
export function reserveLevel(state) {
    const cap = state.d ? state.d.waterCap : 20;
    const p = state.policies.reserve;
    return p === "half" ? cap * 0.5 : p === "quarter" ? cap * 0.25 : 0;
}

export function plotYield(state, item) {
    const crop = CROPS[item.crop];
    const plot = ITEMS[item.id].plot;
    return crop.yield * (PLOT_YIELD[plot] || 1);
}

export function jobById(id) {
    return JOBS.find((j) => j.id === id);
}
