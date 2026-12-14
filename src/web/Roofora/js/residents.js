/*
    Roofora - residents.js

    Residents: how a new one is rolled, their daily rhythm (sleep, meals,
    work hours, evenings), the work givers that hand out jobs, and the
    activity state machine that walks them across the roofs and does the
    work. Everything is time based and handles any step length, so the same
    code runs a smooth 60 fps frame and a two-minute catch-up step.

    An activity (p.act) is { kind, target, path, pi, phase, work, data,
    stand }: walk the path to the stand point, then "arrive" (check the
    target is still valid, take materials), then work until the remaining
    work reaches zero and "finish".
*/

import { ITEMS, CROPS, JUNK, TRAITS, TRAIT_CLASHES, JOBS, NAMES, SKIN, HAIR, SHIRTS, PANTS, GOODS, MAX_RESIDENTS } from "./data.js";
import { nextRand, pick } from "./rng.js";
import { W, H, idx, hourOf, dayOf, minuteOfDay, reserveLevel, plotYield, markDirty, cropUnlocked } from "./city.js";
import { note, addThought, resolveChat, getRel, residentById } from "./social.js";

/* ------------------------------------------------------------ creation */

function rollTraits(r) {
    const keys = Object.keys(TRAITS);
    const out = [];
    const count = r() < 0.6 ? 2 : 1;
    let guard = 0;
    while (out.length < count && guard++ < 30) {
        const t = pick(r, keys);
        if (out.includes(t)) {
            continue;
        }
        const clash = TRAIT_CLASHES.some((g) => g.includes(t) && out.some((o) => g.includes(o)));
        if (!clash) {
            out.push(t);
        }
    }
    return out;
}

export function makeResident(state, homeId) {
    const r = () => nextRand(state);
    const used = new Set(state.residents.map((p) => p.name));
    let name = pick(r, NAMES);
    for (let i = 0; i < 60 && used.has(name); i++) {
        name = pick(r, NAMES);
    }
    const traits = rollTraits(r);
    const skills = {};
    const jobs = {};
    for (const j of JOBS) {
        skills[j.id] = 1 + r() * 3;
        jobs[j.id] = 1;
    }
    const boost = { greenthumb: ["water", "plant", "harvest"], handy: ["build", "repair"], foodie: ["cook"], bookish: ["study"] };
    for (const t of traits) {
        for (const j of boost[t] || []) {
            skills[j] += 2;
        }
    }
    const b = state.buildings[homeId];
    const hx = b.hatch % W, hy = Math.floor(b.hatch / W);
    return {
        id: state.nextId++,
        name,
        traits,
        look: { skin: pick(r, SKIN), hair: pick(r, HAIR), shirt: pick(r, SHIRTS), pants: pick(r, PANTS), style: Math.floor(r() * 4) },
        home: homeId,
        x: hx + 0.5,
        y: hy + 0.5,
        mood: 64,
        needs: { food: 0.8, rest: 0.85, fun: 0.7 },
        jobs,
        skills,
        act: null,
        inside: false,
        thoughts: [],
        ate: { day: -1, bits: 0 },
        partner: null,
        joined: dayOf(state.time),
        fx: 1,
        fy: 0
    };
}

//Add a resident who moves into a building with room; returns them or null
export function moveIn(state, why) {
    if (state.residents.length >= MAX_RESIDENTS) {
        return null;
    }
    const rooms = state.buildings.filter((b) => b.owned).map((b) => {
        const living = state.residents.filter((p) => p.home === b.id).length;
        return { b, free: b.h - living };
    }).filter((x) => x.free > 0);
    if (!rooms.length) {
        return null;
    }
    rooms.sort((a, b) => b.free - a.free);
    const p = makeResident(state, rooms[0].b.id);
    p.inside = true;
    p.act = { kind: "home", target: rooms[0].b.hatch, path: [], pi: 0, phase: "work", work: 20, data: {} };
    addThought(state, p, "newhome", 6, 2880, "A new home with a garden");
    state.residents.push(p);
    const traitNames = p.traits.map((t) => TRAITS[t].name.toLowerCase());
    note(state, p.name + " moved into " + rooms[0].b.name + (why ? " " + why : "") + ". They seem " + traitNames.join(" and ") + ".", "arrival", true);
    return p;
}

/* ------------------------------------------------------------ traits */

function tsum(p, key) {
    let s = 0;
    for (const t of p.traits) {
        s += (TRAITS[t] && TRAITS[t][key]) || 0;
    }
    return s;
}

function tmul(p, key) {
    let s = 1;
    for (const t of p.traits) {
        const v = TRAITS[t] && TRAITS[t][key];
        if (v) {
            s *= v;
        }
    }
    return s;
}

function jobMul(p, job) {
    let s = 1;
    for (const t of p.traits) {
        const j = TRAITS[t] && TRAITS[t].jobs;
        if (j && j[job]) {
            s *= j[job];
        }
    }
    return s;
}

export function hasTrait(p, t) {
    return p.traits.includes(t);
}

/* ------------------------------------------------------------ rhythm */

const WORK_BLOCKS = {
    relaxed: [[9, 12], [13.5, 16]],
    balanced: [[8, 12], [13, 17]],
    busy: [[7, 12], [12.75, 18]]
};

export function wakeHour(p) {
    return 6.5 + tsum(p, "wake");
}

export function sleepHour(p) {
    return 22.5 + tsum(p, "sleep");
}

export function isAwake(p, h) {
    const w = wakeHour(p), s = sleepHour(p);
    if (s <= 24) {
        return h >= w && h < s;
    }
    return h >= w || h < s - 24;
}

export function isWorkTime(state, h) {
    const blocks = WORK_BLOCKS[state.policies.hours] || WORK_BLOCKS.balanced;
    return blocks.some((b) => h >= b[0] && h < b[1]);
}

function mealDue(state, p) {
    const h = hourOf(state.time);
    const day = dayOf(state.time);
    if (p.ate.day !== day) {
        p.ate = { day, bits: 0 };
    }
    const w = wakeHour(p);
    const slots = [
        { bit: 1, from: w, to: w + 1.5 },
        { bit: 2, from: 12, to: 13.5 },
        { bit: 4, from: 18.5, to: 20.5 }
    ];
    for (const s of slots) {
        if (h >= s.from && h < s.to && !(p.ate.bits & s.bit)) {
            return s.bit;
        }
    }
    return 0;
}

function nextWake(state, p) {
    const m = minuteOfDay(state.time);
    const wm = ((wakeHour(p) % 24) + 24) % 24 * 60;
    let d = wm - m;
    if (d <= 0) {
        d += 1440;
    }
    return d;
}

/* ------------------------------------------------------------ paths */

function owned(state, i) {
    const c = state.cells[i];
    return c.b >= 0 && state.buildings[c.b].owned;
}

function stepCost(state, a, b) {
    const ca = state.cells[a], cb = state.cells[b];
    let c = 1 + Math.abs(ca.h - cb.h) * 0.5;
    const it = cb.item;
    if (it && it.built >= 1 && ITEMS[it.id].solid) {
        c += 2.5;
    }
    return c;
}

//Dijkstra over owned roof cells from one start cell, cached per layout
export function distMap(state, start) {
    const ver = state.d ? state.d.ver : 0;
    if (!state._dist || state._dist.ver !== ver) {
        state._dist = { ver, maps: new Map() };
    }
    const hit = state._dist.maps.get(start);
    if (hit) {
        return hit;
    }
    const N = W * H;
    const dist = new Float32Array(N).fill(Infinity);
    const prev = new Int16Array(N).fill(-1);
    const heap = [];
    const push = (d, i) => {
        heap.push([d, i]);
        let k = heap.length - 1;
        while (k > 0) {
            const pk = (k - 1) >> 1;
            if (heap[pk][0] <= heap[k][0]) {
                break;
            }
            [heap[pk], heap[k]] = [heap[k], heap[pk]];
            k = pk;
        }
    };
    const pop = () => {
        const top = heap[0];
        const last = heap.pop();
        if (heap.length) {
            heap[0] = last;
            let k = 0;
            for (;;) {
                const l = k * 2 + 1, r = l + 1;
                let m = k;
                if (l < heap.length && heap[l][0] < heap[m][0]) {
                    m = l;
                }
                if (r < heap.length && heap[r][0] < heap[m][0]) {
                    m = r;
                }
                if (m === k) {
                    break;
                }
                [heap[m], heap[k]] = [heap[k], heap[m]];
                k = m;
            }
        }
        return top;
    };
    dist[start] = 0;
    push(0, start);
    while (heap.length) {
        const [d, u] = pop();
        if (d > dist[u]) {
            continue;
        }
        const ux = u % W, uy = (u / W) | 0;
        const nb = [];
        if (ux > 0) nb.push(u - 1);
        if (ux < W - 1) nb.push(u + 1);
        if (uy > 0) nb.push(u - W);
        if (uy < H - 1) nb.push(u + W);
        for (const v of nb) {
            if (!owned(state, v)) {
                continue;
            }
            const nd = d + stepCost(state, u, v);
            if (nd < dist[v]) {
                dist[v] = nd;
                prev[v] = u;
                push(nd, v);
            }
        }
    }
    const map = { dist, prev, start };
    state._dist.maps.set(start, map);
    return map;
}

function pathFrom(dm, target) {
    if (target === dm.start) {
        return [target];
    }
    if (!isFinite(dm.dist[target])) {
        return null;
    }
    const out = [];
    let k = target;
    let guard = 0;
    while (k !== dm.start && k >= 0 && guard++ < 400) {
        out.push(k);
        k = dm.prev[k];
    }
    out.reverse();
    return out;
}

export function cellOf(p) {
    const x = Math.max(0, Math.min(W - 1, Math.floor(p.x)));
    const y = Math.max(0, Math.min(H - 1, Math.floor(p.y)));
    return idx(x, y);
}

function startCell(state, p) {
    let c = cellOf(p);
    if (!owned(state, c)) {
        c = state.buildings[p.home].hatch;
        p.x = (c % W) + 0.5;
        p.y = Math.floor(c / W) + 0.5;
    }
    return c;
}

/* ------------------------------------------------------------ claims */

function claims(state) {
    if (!state._claims) {
        state._claims = new Map();
    }
    return state._claims;
}

function claimed(state, key, byId) {
    const c = claims(state).get(key);
    return c !== undefined && c !== byId;
}

/* ------------------------------------------------------------ activities */

//Where to stand for a target: beside items, on seats, anywhere on floors
function standPoint(state, target, path, p, mode) {
    const tx = (target % W) + 0.5, ty = Math.floor(target / W) + 0.5;
    if (mode === "on") {
        return { x: tx, y: ty };
    }
    if (mode === "free") {
        const r = () => nextRand(state);
        return { x: tx - 0.28 + r() * 0.56, y: ty - 0.28 + r() * 0.56 };
    }
    let fromX, fromY;
    if (path.length >= 2) {
        const pc = path[path.length - 2];
        fromX = (pc % W) + 0.5;
        fromY = Math.floor(pc / W) + 0.5;
    } else {
        fromX = p.x;
        fromY = p.y;
    }
    let dx = fromX - tx, dy = fromY - ty;
    const len = Math.hypot(dx, dy);
    if (len < 0.05) {
        dx = 0.7;
        dy = 0.7;
    } else {
        dx /= len;
        dy /= len;
    }
    return { x: tx + dx * 0.36, y: ty + dy * 0.36 };
}

function setAct(state, p, kind, target, work, data, opts = {}) {
    const start = startCell(state, p);
    const dm = distMap(state, start);
    const path = pathFrom(dm, target);
    if (!path) {
        return false;
    }
    const claim = opts.claim ? opts.claim : null;
    if (claim) {
        claims(state).set(claim, p.id);
    }
    p.act = {
        kind, target, path, pi: 0, phase: "walk", work, total: work,
        data: data || {}, claim, job: opts.job || null,
        stand: standPoint(state, target, path, p, opts.stand || "beside")
    };
    return true;
}

export function endAct(state, p) {
    if (p.act && p.act.claim) {
        const c = claims(state);
        if (c.get(p.act.claim) === p.id) {
            c.delete(p.act.claim);
        }
    }
    p.act = null;
}

//Residents re-think after a load or a big change of layout
export function resetActs(state) {
    state._claims = new Map();
    for (const p of state.residents) {
        if (p.act && p.inside) {
            //Keep sleepers inside; they come out at their wake time
            const keep = p.act.kind === "sleep" || p.act.kind === "home" || p.act.kind === "eatin";
            if (keep) {
                p.act = { kind: p.act.kind, target: p.act.target, path: [], pi: 0, phase: "work", work: p.act.work, data: {} };
                continue;
            }
        }
        p.act = null;
        p.inside = false;
    }
}

/* ------------------------------------------------------------ work rates */

export function workRate(state, p, job) {
    const skill = (p.skills && p.skills[job]) || 1;
    let r = (0.75 + (p.mood / 100) * 0.45) * (1 + skill * 0.05) * jobMul(p, job) * tmul(p, "work");
    if (hasTrait(p, "earlybird") && hourOf(state.time) < 12) {
        r *= 1.1;
    }
    return r;
}

function gainSkill(p, job, minutes) {
    if (p.skills[job] !== undefined) {
        p.skills[job] = Math.min(10, p.skills[job] + minutes * 0.0009);
    }
}

function walkSpeed(p) {
    return 1.3 * tmul(p, "walk");
}

/* ------------------------------------------------------------ food */

function edibleList(state, allowFruit) {
    const out = [];
    for (const k in state.inv) {
        const g = GOODS[k];
        if (!g || g.inedible || g.cooked || g.crafted || k === "egg" || state.inv[k] <= 0) {
            continue;
        }
        if (g.fruit && !allowFruit) {
            continue;
        }
        out.push([k, state.inv[k]]);
    }
    out.sort((a, b) => b[1] - a[1]);
    return out;
}

function takeUnits(list, n, spread) {
    const take = {};
    let left = n;
    const pool = list.map((x) => [x[0], x[1]]);
    let guard = 0;
    while (left > 0 && guard++ < 40) {
        let progressed = false;
        for (const e of pool) {
            if (left <= 0) {
                break;
            }
            if (e[1] > 0) {
                const k = Math.min(e[1], spread ? 1 : left);
                take[e[0]] = (take[e[0]] || 0) + k;
                e[1] -= k;
                left -= k;
                progressed = true;
            }
        }
        if (!progressed) {
            break;
        }
    }
    return left > 0 ? null : take;
}

function hasAll(state, take) {
    for (const k in take) {
        if ((state.inv[k] || 0) < take[k]) {
            return false;
        }
    }
    return true;
}

function spend(state, take) {
    for (const k in take) {
        state.inv[k] -= take[k];
    }
}

function giveBack(state, take) {
    for (const k in take) {
        state.inv[k] = (state.inv[k] || 0) + take[k];
    }
}

export function mealsInStock(state) {
    return (state.inv.meal || 0) + (state.inv.hearty || 0);
}

function chooseRecipe(state, kitchen) {
    const target = state.residents.length * 2 + 2;
    const jam = state.policies.preserves === "jam";
    if (mealsInStock(state) < target) {
        if (state.policies.meals === "hearty" && ITEMS[kitchen.id].hearty) {
            const list = edibleList(state, !jam);
            if (list.length >= 2) {
                const take = takeUnits(list, 4, true);
                if (take) {
                    return { out: "hearty", n: 2, take };
                }
            }
        }
        let take = takeUnits(edibleList(state, !jam), 3, false);
        if (!take && jam) {
            take = takeUnits(edibleList(state, true), 3, false);
        }
        if (take) {
            return { out: "meal", n: 2, take };
        }
    }
    if (jam && (state.inv.jam || 0) < 8) {
        const fruit = [];
        for (const k in state.inv) {
            if (GOODS[k] && GOODS[k].fruit && state.inv[k] > 0) {
                fruit.push([k, state.inv[k]]);
            }
        }
        fruit.sort((a, b) => b[1] - a[1]);
        const take = takeUnits(fruit, 4, false);
        if (take) {
            return { out: "jam", n: 1, take };
        }
    }
    return null;
}

//Eat from the stores; returns the thought it leaves
function eatSomething(state, p, atTable) {
    const foodie = hasTrait(p, "foodie") ? 2 : 1;
    p.needs.food = 1;
    if ((state.inv.hearty || 0) > 0) {
        state.inv.hearty--;
        addThought(state, p, "meal", 7 * foodie, 480, "A hearty meal");
    } else if ((state.inv.meal || 0) > 0) {
        state.inv.meal--;
        addThought(state, p, "meal", 3 * foodie, 480, "A simple meal");
    } else {
        const take = takeUnits(edibleList(state, true), 2, false);
        if (take) {
            spend(state, take);
            addThought(state, p, "meal", -2 * foodie, 480, "Raw vegetables again");
        } else {
            addThought(state, p, "meal", -3, 480, "Only bread from downstairs");
        }
    }
    if (atTable) {
        addThought(state, p, "table", 2, 480, "Ate outside together");
    }
}

/* ------------------------------------------------------------ work givers */

function ownedCells(state) {
    return state.d ? state.d.owned : [];
}

function nearest(state, dm, cells, kind, p) {
    let best = -1, bd = Infinity;
    for (const i of cells) {
        if (claimed(state, kind + ":" + i, p.id)) {
            continue;
        }
        const d = dm.dist[i];
        if (d < bd) {
            bd = d;
            best = i;
        }
    }
    return best;
}

const WATER_AT = { sparing: 0.2, normal: 0.38, generous: 0.6 };
const WATER_USE = { small: 2, bed: 3, glass: 2.5, tree: 4 };

export function waterNeed(state, item) {
    const plot = ITEMS[item.id].plot;
    return (WATER_USE[plot] || 2) * (state.policies.water === "generous" ? 1.25 : 1);
}

const FIND = {
    repair(state, p, dm) {
        const lim = state.policies.upkeep === "tidy" ? 0.7 : 0.35;
        const leaks = [], worn = [];
        for (const i of ownedCells(state)) {
            const it = state.cells[i].item;
            if (!it || it.built < 1 || ITEMS[it.id].fixed) {
                continue;
            }
            if (it.leak) {
                leaks.push(i);
            } else if (it.cond < lim) {
                worn.push(i);
            }
        }
        let t = nearest(state, dm, leaks, "repair", p);
        if (t < 0) {
            t = nearest(state, dm, worn, "repair", p);
        }
        return t < 0 ? null : { target: t, work: state.cells[t].item.leak ? 30 : 40 };
    },
    water(state, p, dm) {
        const lim = WATER_AT[state.policies.water] || 0.38;
        const free = state.res.water - reserveLevel(state);
        const cands = [];
        for (const i of state.d.plots) {
            const it = state.cells[i].item;
            if (!it.crop || it.growth >= 1 || it.moist >= lim) {
                continue;
            }
            const need = waterNeed(state, it);
            const avail = it.moist < 0.12 ? state.res.water : free;
            if (avail >= need) {
                cands.push(i);
            }
        }
        const t = nearest(state, dm, cands, "water", p);
        return t < 0 ? null : { target: t, work: 8 };
    },
    harvest(state, p, dm) {
        const cands = [];
        for (const i of state.d.plots) {
            const it = state.cells[i].item;
            if (it.crop && it.growth >= 1) {
                cands.push(i);
            }
        }
        for (const i of state.d.coops.concat(state.d.hives)) {
            if ((state.cells[i].item.stock || 0) >= 1) {
                cands.push(i);
            }
        }
        const t = nearest(state, dm, cands, "harvest", p);
        if (t < 0) {
            return null;
        }
        const it = state.cells[t].item;
        return { target: t, work: ITEMS[it.id].plot === "tree" ? 20 : it.id === "coop" ? 8 : 12 };
    },
    plant(state, p, dm) {
        const cands = [];
        for (const i of state.d.plots) {
            const it = state.cells[i].item;
            if (it.crop || !it.plan || !cropUnlocked(state, it.plan) || !CROPS[it.plan].plots.includes(ITEMS[it.id].plot)) {
                continue;
            }
            if (ITEMS[it.id].plot !== "tree" && state.res.seeds < 1) {
                continue;
            }
            cands.push(i);
        }
        const t = nearest(state, dm, cands, "plant", p);
        return t < 0 ? null : { target: t, work: ITEMS[state.cells[t].item.id].plot === "tree" ? 40 : 15 };
    },
    build(state, p, dm) {
        const open = state.d.blueprints.filter((i) => state.cells[i].item && state.cells[i].item.built < 1);
        const t = nearest(state, dm, open, "build", p);
        if (t < 0) {
            return null;
        }
        const it = state.cells[t].item;
        return { target: t, work: ITEMS[it.id].work * (1 - it.built) };
    },
    cook(state, p, dm) {
        const cands = state.d.kitchens.filter((i) => state.cells[i].item.cond > 0.15);
        const t = nearest(state, dm, cands, "cook", p);
        if (t < 0) {
            return null;
        }
        const recipe = chooseRecipe(state, state.cells[t].item);
        if (!recipe) {
            return null;
        }
        const def = ITEMS[state.cells[t].item.id];
        return { target: t, work: (recipe.out === "jam" ? 60 : 45) / (def.cook || 1), data: { recipe } };
    },
    gather(state, p, dm) {
        if (state.policies.pests === "pick") {
            const pests = state.d.plots.filter((i) => (state.cells[i].item.pest || 0) > 0 && state.cells[i].item.crop);
            const t = nearest(state, dm, pests, "gather", p);
            if (t >= 0) {
                return { target: t, work: 18, data: { what: "pests" } };
            }
        }
        //The derived list lags behind piles cleared earlier in this step
        let t = nearest(state, dm, state.d.junk.filter((i) => state.cells[i].junk), "gather", p);
        if (t >= 0) {
            return { target: t, work: JUNK[state.cells[t].junk].work, data: { what: "junk" } };
        }
        const bins = state.d.compost.filter((i) => (state.cells[i].item.stock || 0) >= 1);
        t = nearest(state, dm, bins, "gather", p);
        if (t >= 0) {
            return { target: t, work: 15, data: { what: "compost" } };
        }
        if (state.salvageLeft > 0 && !claimed(state, "salvage", p.id)) {
            return { target: state.buildings[p.home].hatch, work: 60, data: { what: "salvage" }, claim: "salvage" };
        }
        return null;
    },
    study(state, p, dm) {
        const night = hourOf(state.time) >= 20 || hourOf(state.time) < 5;
        const spots = state.d.study.filter((i) => !ITEMS[state.cells[i].item.id].nightStudy || night);
        const t = nearest(state, dm, spots, "study", p);
        if (t >= 0) {
            return { target: t, work: 90, data: { rate: ITEMS[state.cells[t].item.id].study * 2 } };
        }
        if (state.d.study.length && !hasTrait(p, "bookish")) {
            return null;
        }
        return { target: state.buildings[p.home].hatch, work: 60, data: { rate: 0.8 }, claim: "noclaim" };
    }
};

function findWork(state, p) {
    const start = startCell(state, p);
    const dm = distMap(state, start);
    for (const pri of [2, 1]) {
        for (const j of JOBS) {
            if ((p.jobs[j.id] || 0) !== pri) {
                continue;
            }
            const found = FIND[j.id](state, p, dm);
            if (found) {
                const claim = found.claim === "noclaim" ? null : found.claim || (j.id + ":" + found.target);
                const stand = j.id === "study" && state.cells[found.target].item && ITEMS[state.cells[found.target].item.id].seat ? "on" : "beside";
                if (setAct(state, p, j.id, found.target, found.work, found.data, { claim, job: j.id, stand })) {
                    return true;
                }
            }
        }
    }
    return false;
}

/* ------------------------------------------------------------ leisure */

const LEISURE = ["sit", "admire", "wander", "chat", "idle", "pet", "gaze"];

function isLeisure(p) {
    return !p.act || LEISURE.includes(p.act.kind);
}

function leisure(state, p, short) {
    const r = () => nextRand(state);
    const start = startCell(state, p);
    const dm = distMap(state, start);
    const h = hourOf(state.time);
    const night = h >= 20 || h < 5;
    const social = state.policies.evenings === "social";
    const chatMul = tmul(p, "chat");
    const table = {};
    //Someone to talk to
    const others = state.residents.filter((q) => q !== p && !q.inside && isLeisure(q) && isAwake(q, h) && isFinite(dm.dist[cellOf(q)]) && dm.dist[cellOf(q)] < 12);
    const notRival = others.filter((q) => getRel(state, p.id, q.id).s !== "rival");
    if (notRival.length && !short) {
        table.chat = (social ? 4 : 1.4) * chatMul * (state.effects.some((e) => e.kind === "festival") ? 2 : 1);
    }
    const seats = state.d.seats.filter((i) => !claimed(state, "seat:" + i, p.id));
    if (seats.length) {
        table.sit = 3;
    }
    if (state.d.study.some((i) => ITEMS[state.cells[i].item.id].nightStudy) && night) {
        table.gaze = 1.5;
    }
    if (state.pets.length) {
        table.pet = 0.8;
    }
    table.admire = 2;
    table.wander = 1;
    const choice = weightedPick(r, table);
    if (choice === "chat") {
        //Partners and friends first
        notRival.sort((a, b) => getRel(state, p.id, b.id).v - getRel(state, p.id, a.id).v);
        const q = r() < 0.7 ? notRival[0] : pick(r, notRival);
        if (setAct(state, p, "chat", cellOf(q), 30, { with: q.id }, { stand: "free" })) {
            //Stand next to them
            p.act.stand = { x: q.x + (p.x < q.x ? -0.4 : 0.4), y: q.y + (p.y < q.y ? -0.2 : 0.2) };
            return;
        }
    }
    if (choice === "sit") {
        let best = -1, bd = Infinity;
        for (const i of seats) {
            const d = dm.dist[i] + r() * 4;
            if (d < bd) {
                bd = d;
                best = i;
            }
        }
        if (best >= 0 && setAct(state, p, "sit", best, short ? 25 : 40 + r() * 50, {}, { claim: "seat:" + best, stand: "on" })) {
            return;
        }
    }
    if (choice === "gaze") {
        const t = state.d.study.find((i) => ITEMS[state.cells[i].item.id].nightStudy);
        if (t !== undefined && setAct(state, p, "gaze", t, 50, {}, { stand: "beside" })) {
            return;
        }
    }
    if (choice === "pet" && state.pets.length) {
        const pet = state.pets[0];
        const c = idx(Math.floor(pet.x), Math.floor(pet.y));
        if (setAct(state, p, "pet", c, 15, {}, { stand: "free" })) {
            return;
        }
    }
    const cells = ownedCells(state);
    if (choice === "admire" && cells.length) {
        //Somewhere pretty, nearer is likelier
        let best = -1, bs = -Infinity;
        for (let k = 0; k < 8; k++) {
            const i = cells[Math.floor(r() * cells.length)];
            const s = state.d.beauty[i] - dm.dist[i] * 0.15 + r();
            if (s > bs) {
                bs = s;
                best = i;
            }
        }
        if (best >= 0 && setAct(state, p, "admire", best, short ? 15 : 20 + r() * 25, {}, { stand: "free" })) {
            return;
        }
    }
    if (cells.length) {
        const i = cells[Math.floor(r() * cells.length)];
        if (setAct(state, p, "wander", i, 8 + r() * 15, {}, { stand: "free" })) {
            return;
        }
    }
    p.act = { kind: "idle", target: start, path: [], pi: 0, phase: "work", work: 10, data: {} };
}

function weightedPick(r, table) {
    let total = 0;
    for (const k in table) {
        total += table[k];
    }
    let x = r() * total;
    for (const k in table) {
        x -= table[k];
        if (x <= 0) {
            return k;
        }
    }
    return Object.keys(table)[0];
}

/* ------------------------------------------------------------ deciding */

function think(state, p) {
    const h = hourOf(state.time);
    const hatch = state.buildings[p.home].hatch;
    if (!isAwake(p, h)) {
        if (setAct(state, p, "sleep", hatch, nextWake(state, p), {}, { stand: "on" })) {
            return;
        }
    }
    const due = mealDue(state, p);
    if (due) {
        const start = startCell(state, p);
        const dm = distMap(state, start);
        const tables = state.d.seats.filter((i) => ITEMS[state.cells[i].item.id].table);
        const anySeat = state.d.seats;
        let t = nearest(state, dm, tables, "seat", p);
        if (t < 0 && due !== 1) {
            t = nearest(state, dm, anySeat, "seat", p);
        }
        if (t >= 0 && setAct(state, p, "eat", t, 25, { bit: due, table: !!ITEMS[state.cells[t].item.id].table }, { claim: "seat:" + t, stand: "on" })) {
            return;
        }
        if (setAct(state, p, "eatin", hatch, 30, { bit: due }, { stand: "on" })) {
            return;
        }
    }
    if (p.mood < 22 && !(p.quietUntil > state.time)) {
        p.quietUntil = state.time + 240;
        note(state, p.name + " is taking a quiet afternoon to themselves.", "note", false);
    }
    const quiet = p.quietUntil > state.time;
    if (!quiet && isWorkTime(state, h)) {
        if (findWork(state, p)) {
            return;
        }
        leisure(state, p, true);
        return;
    }
    leisure(state, p, false);
}

function interrupted(state, p) {
    const a = p.act;
    const h = hourOf(state.time);
    if (!isAwake(p, h)) {
        return true;
    }
    if (mealDue(state, p)) {
        return true;
    }
    if (a.job && !isWorkTime(state, h)) {
        return true;
    }
    return false;
}

/* ------------------------------------------------------------ tasks */

function sameItem(state, a) {
    return a.data.item && state.cells[a.target].item === a.data.item;
}

function itemAt(state, a) {
    return state.cells[a.target].item;
}

const TASKS = {
    sleep: {
        arrive(state, p) {
            p.inside = true;
            return true;
        },
        tick(state, p, a, dt) {
            p.needs.rest = Math.min(1, p.needs.rest + dt / 400);
        },
        finish(state, p) {
            p.inside = false;
            if (p.needs.rest > 0.9) {
                addThought(state, p, "slept", 2, 600, "Slept well");
            }
        }
    },
    home: {
        arrive(state, p) {
            p.inside = true;
            return true;
        },
        finish(state, p) {
            p.inside = false;
        }
    },
    eatin: {
        arrive(state, p, a) {
            p.inside = true;
            eatSomething(state, p, false);
            p.ate.bits |= a.data.bit;
            return true;
        },
        finish(state, p) {
            p.inside = false;
        }
    },
    eat: {
        arrive(state, p, a) {
            eatSomething(state, p, a.data.table);
            p.ate.bits |= a.data.bit;
            return true;
        }
    },
    water: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            if (!it || !it.crop || !ITEMS[it.id].plot) {
                return false;
            }
            const need = waterNeed(state, it);
            if (state.res.water < need) {
                return false;
            }
            state.res.water -= need;
            state.dayLog.water += need;
            a.data.item = it;
            return true;
        },
        finish(state, p, a) {
            if (sameItem(state, a)) {
                a.data.item.moist = 1;
                fx(state, a.target, "water");
            }
        }
    },
    harvest: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            if (!it) {
                return false;
            }
            const ok = (it.crop && it.growth >= 1) || ((it.id === "coop" || it.id === "beehive") && (it.stock || 0) >= 1);
            a.data.item = it;
            return ok;
        },
        finish(state, p, a) {
            if (!sameItem(state, a)) {
                return;
            }
            const it = a.data.item;
            const r = () => nextRand(state);
            if (it.id === "coop" || it.id === "beehive") {
                const key = it.id === "coop" ? "egg" : "honey";
                const n = Math.floor(it.stock);
                it.stock -= n;
                state.inv[key] = (state.inv[key] || 0) + n;
                state.dayLog.harvested[key] = (state.dayLog.harvested[key] || 0) + n;
                state.stats.harvested += n;
                fx(state, a.target, "harvest");
                return;
            }
            const crop = CROPS[it.crop];
            const key = crop.produce || it.crop;
            let n = 0;
            if (crop.yield > 0) {
                n = Math.max(1, Math.round(plotYield(state, it) * (it.q || 1) * tmul(p, "yield") * (0.88 + r() * 0.3)));
                state.inv[key] = (state.inv[key] || 0) + n;
                state.dayLog.harvested[key] = (state.dayLog.harvested[key] || 0) + n;
                state.stats.harvested += n;
            }
            const seeds = crop.seedBack + (r() < 0.45 ? 1 : 0);
            state.res.seeds += seeds;
            state.res.scraps = (state.res.scraps || 0) + 1;
            //Keeps fruiting unless the plot was planned for something else
            if (crop.regrow !== undefined && (!it.plan || it.plan === it.crop)) {
                it.growth = crop.regrow;
            } else {
                it.crop = null;
                it.growth = 0;
                it.boost = false;
                it.pest = 0;
            }
            if (hasTrait(p, "greenthumb")) {
                addThought(state, p, "harvest", 2, 360, "Proud of the harvest");
            }
            fx(state, a.target, "harvest");
            markDirty(state);
            gainSkill(p, "harvest", 10);
        }
    },
    plant: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            if (!it || it.crop || !it.plan || !ITEMS[it.id].plot) {
                return false;
            }
            const tree = ITEMS[it.id].plot === "tree";
            if (!tree) {
                if (state.res.seeds < 1) {
                    return false;
                }
                state.res.seeds -= 1;
            }
            a.data.item = it;
            return true;
        },
        finish(state, p, a) {
            if (!sameItem(state, a)) {
                return;
            }
            const it = a.data.item;
            it.crop = it.plan;
            it.growth = 0;
            it.pest = 0;
            it.q = 1 + (p.skills.plant || 1) * 0.012 + (hasTrait(p, "greenthumb") ? 0.1 : 0);
            it.boost = false;
            if (state.res.compost >= 1) {
                state.res.compost -= 1;
                it.boost = true;
            }
            fx(state, a.target, "plant");
            markDirty(state);
        }
    },
    build: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            if (!it || it.built >= 1) {
                return false;
            }
            a.data.item = it;
            return true;
        },
        tick(state, p, a, dt, rate) {
            if (!sameItem(state, a)) {
                a.work = 0;
                return;
            }
            const it = a.data.item;
            it.built = Math.min(1, it.built + (dt * rate) / ITEMS[it.id].work);
            if (Math.random() < dt * 0.4) {
                fx(state, a.target, "build");
            }
        },
        finish(state, p, a) {
            if (!sameItem(state, a)) {
                return;
            }
            const it = a.data.item;
            it.built = 1;
            it.cond = 1;
            state.stats.built++;
            state.dayLog.built.push(it.id);
            if (hasTrait(p, "handy")) {
                addThought(state, p, "built", 2, 360, "Built something nice");
            }
            note(state, p.name + " finished the " + ITEMS[it.id].name.toLowerCase() + ".", "build", false);
            fx(state, a.target, "done");
            markDirty(state);
        },
        interruptible: true
    },
    cook: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            const rec = a.data.recipe;
            if (!it || !ITEMS[it.id].cook || !rec || !hasAll(state, rec.take)) {
                return false;
            }
            spend(state, rec.take);
            a.data.item = it;
            a.data.paid = true;
            return true;
        },
        tick(state, p, a, dt) {
            if (Math.random() < dt * 0.5) {
                fx(state, a.target, "steam");
            }
        },
        finish(state, p, a) {
            const rec = a.data.recipe;
            if (!sameItem(state, a)) {
                giveBack(state, rec.take);
                return;
            }
            let n = rec.n;
            if (rec.out === "hearty") {
                if ((state.inv.egg || 0) > 0) {
                    state.inv.egg--;
                    n++;
                } else if ((state.inv.honey || 0) > 0) {
                    state.inv.honey--;
                    n++;
                }
            }
            if (hasTrait(p, "foodie") && nextRand(state) < 0.3) {
                n++;
            }
            state.inv[rec.out] = (state.inv[rec.out] || 0) + n;
            if (rec.out !== "jam") {
                state.stats.meals += n;
                state.dayLog.cooked += n;
            } else {
                state.dayLog.harvested.jam = (state.dayLog.harvested.jam || 0) + n;
            }
            state.res.scraps = (state.res.scraps || 0) + 1;
        }
    },
    repair: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            if (!it || it.built < 1) {
                return false;
            }
            if (it.cond < 0.35 && !it.leak) {
                if (state.res.supplies < 1) {
                    return false;
                }
                state.res.supplies -= 1;
            }
            a.data.item = it;
            return true;
        },
        finish(state, p, a) {
            if (!sameItem(state, a)) {
                return;
            }
            const it = a.data.item;
            if (it.leak) {
                note(state, p.name + " fixed the leak in the " + ITEMS[it.id].name.toLowerCase() + ".", "repair", true);
            }
            it.cond = 1;
            it.leak = false;
            fx(state, a.target, "done");
            markDirty(state);
        }
    },
    gather: {
        arrive(state, p, a) {
            const c = state.cells[a.target];
            const what = a.data.what;
            if (what === "junk") {
                return !!c.junk;
            }
            if (what === "compost") {
                a.data.item = c.item;
                return !!(c.item && c.item.id === "compost" && c.item.stock >= 1);
            }
            if (what === "pests") {
                a.data.item = c.item;
                return !!(c.item && c.item.pest > 0);
            }
            if (what === "salvage") {
                if (state.salvageLeft <= 0) {
                    return false;
                }
                state.salvageLeft--;
                return true;
            }
            return false;
        },
        finish(state, p, a) {
            const c = state.cells[a.target];
            const what = a.data.what;
            if (what === "junk" && c.junk) {
                const j = JUNK[c.junk];
                state.res.supplies += j.supplies;
                state.res.seeds += j.seeds || 0;
                c.junk = null;
                state.dayLog.cleared++;
                state.stats.cleared++;
                fx(state, a.target, "done");
                markDirty(state);
            } else if (what === "compost" && sameItem(state, a)) {
                const n = Math.floor(a.data.item.stock);
                a.data.item.stock -= n;
                state.res.compost += n;
            } else if (what === "pests" && sameItem(state, a)) {
                a.data.item.pest = 0;
                fx(state, a.target, "plant");
            } else if (what === "salvage") {
                state.res.supplies += 2 + (hasTrait(p, "handy") && nextRand(state) < 0.4 ? 1 : 0);
            }
        }
    },
    study: {
        arrive(state, p, a) {
            const it = itemAt(state, a);
            if (a.data.rate > 1 && (!it || !ITEMS[it.id].study)) {
                return false;
            }
            return true;
        },
        tick(state, p, a, dt, rate) {
            const gain = (a.data.rate * dt * rate) / 60;
            state.res.ideas += gain;
            state.stats.ideas += gain;
            state.dayLog.ideas += gain;
        },
        interruptible: true
    },
    chat: {
        arrive(state, p, a) {
            const q = residentById(state, a.data.with);
            if (!q || q.inside || !isLeisure(q) || Math.hypot(q.x - p.x, q.y - p.y) > 1.6) {
                return false;
            }
            if (q.act && q.act.kind === "chat") {
                return false;
            }
            if (q.act) {
                endAct(state, q);
            }
            q.act = { kind: "chat", target: cellOf(q), path: [], pi: 0, phase: "work", work: a.work, data: { with: p.id, follower: true } };
            face(p, q);
            face(q, p);
            return true;
        },
        tick(state, p, a, dt) {
            if (!a.data.follower) {
                const q = residentById(state, a.data.with);
                if (q && Math.random() < dt * 0.25) {
                    const rel = getRel(state, p.id, q.id);
                    fxAt(state, (p.x + q.x) / 2, (p.y + q.y) / 2, rel.s === "partner" ? "heart" : "chat");
                }
            }
        },
        finish(state, p, a) {
            if (a.data.follower) {
                return;
            }
            const q = residentById(state, a.data.with);
            if (q) {
                resolveChat(state, p, q);
                p.needs.fun = Math.min(1, p.needs.fun + 0.15);
                q.needs.fun = Math.min(1, q.needs.fun + 0.15);
            }
        }
    },
    sit: {
        tick(state, p, a, dt) {
            const it = itemAt(state, a);
            const f = it && ITEMS[it.id] ? ITEMS[it.id].fun || 1 : 1;
            p.needs.fun = Math.min(1, p.needs.fun + (dt / 160) * f);
        }
    },
    admire: {
        tick(state, p, a, dt) {
            p.needs.fun = Math.min(1, p.needs.fun + dt / 220);
        }
    },
    gaze: {
        tick(state, p, a, dt) {
            p.needs.fun = Math.min(1, p.needs.fun + dt / 120);
            state.res.ideas += dt / 120;
        }
    },
    pet: {
        finish(state, p) {
            addThought(state, p, "pet", 3, 360, "Petted the cat");
            p.needs.fun = Math.min(1, p.needs.fun + 0.15);
        }
    },
    wander: {
        tick(state, p, a, dt) {
            p.needs.fun = Math.min(1, p.needs.fun + dt / 300);
        }
    },
    idle: {}
};

function face(p, q) {
    const dx = q.x - p.x, dy = q.y - p.y;
    if (Math.abs(dx) > Math.abs(dy)) {
        p.fx = Math.sign(dx);
        p.fy = 0;
    } else {
        p.fx = 0;
        p.fy = Math.sign(dy) || 1;
    }
}

/* ------------------------------------------------------------ effects hook */

//Visual effects are only collected while someone is watching
function fx(state, cell, kind) {
    if (state._fx) {
        state._fx.push({ x: (cell % W) + 0.5, y: Math.floor(cell / W) + 0.5, kind, t: performance.now() });
    }
}

function fxAt(state, x, y, kind) {
    if (state._fx) {
        state._fx.push({ x, y, kind, t: performance.now(), onTop: true });
    }
}

/* ------------------------------------------------------------ running */

//Walk along the path; returns the minutes used
function walk(state, p, a, dt) {
    const speed = walkSpeed(p);
    let budget = dt * speed;
    while (budget > 1e-6 && a.pi < a.path.length) {
        const cell = a.path[a.pi];
        const last = a.pi === a.path.length - 1;
        const tx = last ? a.stand.x : (cell % W) + 0.5;
        const ty = last ? a.stand.y : Math.floor(cell / W) + 0.5;
        const dx = tx - p.x, dy = ty - p.y;
        const dist = Math.hypot(dx, dy);
        const from = state.cells[cellOf(p)], to = state.cells[cell];
        const eff = dist * (1 + Math.abs(from.h - to.h) * 0.5);
        if (dist > 1e-4) {
            if (Math.abs(dx) > Math.abs(dy)) {
                p.fx = Math.sign(dx);
                p.fy = 0;
            } else {
                p.fx = 0;
                p.fy = Math.sign(dy);
            }
        }
        if (budget >= eff) {
            p.x = tx;
            p.y = ty;
            budget -= eff;
            a.pi++;
        } else {
            const f = budget / eff;
            p.x += dx * f;
            p.y += dy * f;
            budget = 0;
        }
    }
    if (a.pi >= a.path.length) {
        a.phase = "arrive";
    }
    return dt - budget / speed;
}

function runAct(state, p, dt) {
    const a = p.act;
    const T = TASKS[a.kind] || {};
    if (a.phase === "walk") {
        dt -= walk(state, p, a, dt);
        if (a.phase === "walk") {
            return 0;
        }
    }
    if (a.phase === "arrive") {
        const ok = T.arrive ? T.arrive(state, p, a) : true;
        if (!ok) {
            //Target changed on the way: pause a moment before re-thinking
            endAct(state, p);
            p.act = { kind: "idle", target: cellOf(p), path: [], pi: 0, phase: "work", work: 2, data: {} };
            return dt;
        }
        a.phase = "work";
    }
    const rate = a.job ? workRate(state, p, a.job) : 1;
    const need = a.work / rate;
    const use = Math.min(dt, need);
    a.work -= use * rate;
    if (T.tick && use > 0) {
        T.tick(state, p, a, use, rate);
    }
    if (a.job && use > 0) {
        gainSkill(p, a.job, use);
    }
    dt -= use;
    if (a.work <= 1e-6) {
        if (T.finish) {
            T.finish(state, p, a);
        }
        if (p.act === a) {
            endAct(state, p);
        }
        return dt;
    }
    if (T.interruptible && interrupted(state, p)) {
        endAct(state, p);
        return dt;
    }
    return dt;
}

export function updateResident(state, p, dt) {
    //Needs drift while awake
    if (!p.inside || (p.act && p.act.kind !== "sleep")) {
        p.needs.food = Math.max(0, p.needs.food - dt / 560);
        p.needs.rest = Math.max(0, p.needs.rest - (dt / 1100) * (hasTrait(p, "sleepyhead") ? 1.2 : 1));
        p.needs.fun = Math.max(0, p.needs.fun - (dt / 900) * tmul(p, "funDecay"));
    }
    let t = dt;
    let guard = 0;
    while (t > 1e-6 && guard++ < 16) {
        if (!p.act) {
            think(state, p);
            if (!p.act) {
                p.act = { kind: "idle", target: cellOf(p), path: [], pi: 0, phase: "work", work: 5, data: {} };
            }
        }
        const before = t;
        t = runAct(state, p, t);
        if (t >= before && p.act) {
            break;
        }
    }
}

/* ------------------------------------------------------------ mood */

export function moodParts(state, p) {
    const parts = [];
    const add = (v, text) => {
        if (Math.abs(v) >= 0.5) {
            parts.push({ v: Math.round(v), text });
        }
    };
    const traitMood = tsum(p, "mood");
    add(traitMood, "Cheerful by nature");
    for (const th of p.thoughts) {
        if (th.until > state.time) {
            add(th.v, th.text);
        }
    }
    const home = state.buildings[p.home];
    if (home && home.cellCount) {
        add(Math.min(10, (home.score / home.cellCount) * 3), "Green roof at home");
    }
    const c = cellOf(p);
    if (state.d && state.d.beauty && !p.inside) {
        add(Math.max(-4, Math.min(8, state.d.beauty[c])) * 0.8, "Pretty surroundings");
    }
    if (state.d) {
        add(Math.min(8, state.d.green / 60), "The city is turning green");
    }
    if (p.needs.food < 0.2) {
        add(-6, "Hungry");
    }
    if (p.needs.rest < 0.2) {
        add(-6, "Tired");
    }
    if (p.needs.fun < 0.25) {
        add(-5, "Bored");
    } else if (p.needs.fun > 0.7) {
        add(3, "Rested and content");
    }
    const wk = state.weather.kind;
    if (wk === "rain" && hasTrait(p, "rainlover")) {
        add(TRAITS.rainlover.rainMood, "Lovely rain");
    }
    if (wk === "heat" && !(state.d && state.d.shade[c])) {
        add(-3, "Too hot");
    }
    const hp = state.policies.hours;
    add(hp === "relaxed" ? 3 : hp === "busy" ? -4 : 0, hp === "relaxed" ? "Easy hours" : "Long hours");
    if (p.partner && residentById(state, p.partner)) {
        add(4, "Sweetheart nearby");
    }
    let friends = 0, rivals = 0;
    for (const q of state.residents) {
        if (q === p) {
            continue;
        }
        const s = getRel(state, p.id, q.id).s;
        if (s === "friend" || s === "close") {
            friends++;
        } else if (s === "rival") {
            rivals++;
        }
    }
    add(Math.min(4.5, friends * 1.5), "Good friends");
    add(-rivals * 2, "Someone gets on their nerves");
    if (hasTrait(p, "shy") && !p.inside) {
        let near = 0;
        for (const q of state.residents) {
            if (q !== p && !q.inside && Math.hypot(q.x - p.x, q.y - p.y) < 2) {
                near++;
            }
        }
        if (near >= 3) {
            add(-3, "A bit crowded");
        }
    }
    return parts;
}

export function moodTarget(state, p) {
    let m = 52;
    for (const x of moodParts(state, p)) {
        m += x.v;
    }
    return Math.max(0, Math.min(100, m));
}

export function updateMood(state, p, dt) {
    p.thoughts = p.thoughts.filter((t) => t.until > state.time);
    const target = moodTarget(state, p);
    p.mood += (target - p.mood) * Math.min(1, dt * 0.012);
}

export function moodWord(m) {
    if (m >= 85) return "Delighted";
    if (m >= 70) return "Happy";
    if (m >= 55) return "Content";
    if (m >= 40) return "Okay";
    if (m >= 25) return "Glum";
    return "Needs a break";
}

export function activityText(state, p) {
    const a = p.act;
    if (!a) {
        return "Thinking";
    }
    const it = state.cells[a.target] && state.cells[a.target].item;
    const iname = it ? ITEMS[it.id].name.toLowerCase() : "roof";
    const walking = a.phase === "walk";
    const crop = it && it.crop ? CROPS[it.crop].name.toLowerCase() : "";
    switch (a.kind) {
        case "sleep": return p.inside ? "Asleep" : "Heading to bed";
        case "home": return "Settling in";
        case "eatin": return p.inside ? "Eating indoors" : "Going in to eat";
        case "eat": return walking ? "Going to eat" : "Eating outdoors";
        case "water": return walking ? "Fetching water" : "Watering the " + (crop || iname);
        case "harvest": return walking ? "Going to harvest" : "Harvesting " + (crop || iname);
        case "plant": return walking ? "Going to plant" : "Planting " + (it && it.plan ? CROPS[it.plan].name.toLowerCase() : "seeds");
        case "build": return walking ? "Off to build" : "Building a " + iname;
        case "cook": return walking ? "Going to cook" : (a.data.recipe && a.data.recipe.out === "jam" ? "Making jam" : "Cooking");
        case "repair": return walking ? "Fetching tools" : "Fixing the " + iname;
        case "gather": {
            const w = a.data.what;
            if (w === "junk") return walking ? "Going to clear clutter" : "Clearing clutter";
            if (w === "compost") return "Collecting compost";
            if (w === "pests") return "Picking off pests";
            return "Salvaging scrap";
        }
        case "study": return walking ? "Going to study" : "Studying";
        case "chat": {
            const q = residentById(state, a.data.with);
            return "Chatting" + (q ? " with " + q.name : "");
        }
        case "sit": return walking ? "Looking for a seat" : "Relaxing on the " + iname;
        case "admire": return "Admiring the garden";
        case "gaze": return "Stargazing";
        case "pet": return "Petting the cat";
        case "wander": return "Strolling";
        default: return "Taking a breather";
    }
}

/* ------------------------------------------------------------ wanderers */

//Visitors and pets: wander between owned cells, pause, repeat
export function updateWanderer(state, n, dt, speed, pause) {
    let t = dt;
    let guard = 0;
    while (t > 1e-6 && guard++ < 8) {
        if (!n.act) {
            const cells = ownedCells(state);
            if (!cells.length) {
                return;
            }
            const r = () => nextRand(state, "rng");
            const target = cells[Math.floor(r() * cells.length)];
            const start = cellOf(n);
            const dm = distMap(state, owned(state, start) ? start : cells[0]);
            if (!owned(state, start)) {
                n.x = (cells[0] % W) + 0.5;
                n.y = Math.floor(cells[0] / W) + 0.5;
            }
            const path = pathFrom(dm, target) || [target];
            n.act = { path, pi: 0, phase: "walk", work: pause[0] + r() * (pause[1] - pause[0]), stand: { x: (target % W) + 0.2 + r() * 0.6, y: Math.floor(target / W) + 0.2 + r() * 0.6 } };
        }
        const a = n.act;
        if (a.phase === "walk") {
            let budget = t * speed;
            while (budget > 1e-6 && a.pi < a.path.length) {
                const cell = a.path[a.pi];
                const last = a.pi === a.path.length - 1;
                const tx = last ? a.stand.x : (cell % W) + 0.5;
                const ty = last ? a.stand.y : Math.floor(cell / W) + 0.5;
                const dx = tx - n.x, dy = ty - n.y;
                const dist = Math.hypot(dx, dy);
                if (dist > 1e-4) {
                    n.fx = Math.abs(dx) > Math.abs(dy) ? Math.sign(dx) : 0;
                    n.fy = Math.abs(dx) > Math.abs(dy) ? 0 : Math.sign(dy);
                }
                if (budget >= dist) {
                    n.x = tx;
                    n.y = ty;
                    budget -= dist;
                    a.pi++;
                } else {
                    n.x += (dx * budget) / dist;
                    n.y += (dy * budget) / dist;
                    budget = 0;
                }
            }
            t = budget / speed;
            if (a.pi >= a.path.length) {
                a.phase = "work";
            } else {
                return;
            }
        }
        const use = Math.min(t, a.work);
        a.work -= use;
        t -= use;
        if (a.work <= 1e-6) {
            n.act = null;
        }
    }
}
