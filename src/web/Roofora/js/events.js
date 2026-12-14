/*
    Roofora - events.js

    One or two small events a day, chosen at midnight and played out at a
    set hour. Most are good news; the setbacks are soft, always pass on
    their own, and the player's setup (policies, storage, shade, basil
    borders) decides how much they bite. Nothing is ever lost for good.
*/

import { nextRand, pick, weighted } from "./rng.js";
import { ITEMS, CROPS, NAMES, SKIN, HAIR, SHIRTS, PANTS, MAX_RESIDENTS } from "./data.js";
import { W, dayOf, hourOf, markDirty } from "./city.js";
import { note, addThought } from "./social.js";
import { moveIn } from "./residents.js";

const DAY = 1440;

function r01(state) {
    return nextRand(state);
}

function setWeather(state, kind, hours) {
    state.weather = { kind, until: state.time + hours * 60 };
    if (state.dayLog) {
        state.dayLog.weather = kind;
    }
}

function addEffect(state, kind, hours, data) {
    state.effects = state.effects.filter((e) => e.kind !== kind);
    state.effects.push(Object.assign({ kind, until: state.time + hours * 60 }, data || {}));
}

export function hasEffect(state, kind) {
    return state.effects.some((e) => e.kind === kind && e.until > state.time);
}

function cropsGrowing(state) {
    return state.d ? state.d.plots.filter((i) => state.cells[i].item.crop) : [];
}

function waterItems(state) {
    const out = [];
    for (const i of state.d ? state.d.owned : []) {
        const it = state.cells[i].item;
        if (it && it.built >= 1 && ITEMS[it.id].cap) {
            out.push(i);
        }
    }
    return out;
}

function roomForNeighbour(state) {
    if (state.residents.length >= MAX_RESIDENTS || !state.d) {
        return false;
    }
    return state.residents.length < state.d.housing;
}

const EVENTS = {
    rain: {
        good: true,
        weight: (s) => (s.weather.kind === "heat" ? 2 : 16),
        start(state) {
            const hours = 3 + Math.floor(r01(state) * 5);
            setWeather(state, "rain", hours);
            const cap = state.d ? state.d.catch : 0;
            note(state, "A rain shower rolled in" + (cap > 0 ? "; the barrels caught every drop." : ". Time for more rain barrels?"), "event", true);
        }
    },
    neighbour: {
        good: true,
        weight: (s) => (roomForNeighbour(s) && dayOf(s.time) - (s.lastArrival || 0) >= 2 ? 9 + Math.min(10, (s.d ? s.d.green : 0) / 30) : 0),
        start(state) {
            const p = moveIn(state, "after seeing the gardens from across the street");
            if (p) {
                state.lastArrival = dayOf(state.time);
            }
        }
    },
    seeds: {
        good: true,
        weight: () => 10,
        start(state) {
            const n = 4 + Math.floor(r01(state) * 5);
            state.res.seeds += n;
            let extra = "";
            if (!state.extra.crops.sunflower && dayOf(state.time) >= 2 && r01(state) < 0.5) {
                state.extra.crops.sunflower = true;
                extra = " Among them: sunflower seeds! Sunflowers can now be planted.";
            }
            note(state, "A visitor from down the street left a paper bag of " + n + " seeds by the hatch." + extra, "event", true);
        }
    },
    festival: {
        good: true,
        weight: (s) => (dayOf(s.time) >= 3 ? 5 + (s.d ? s.d.stages * 8 : 0) : 0),
        start(state) {
            addEffect(state, "festival", Math.max(4, 24 - hourOf(state.time)));
            for (const p of state.residents) {
                addThought(state, p, "festival", 8 + (state.d && state.d.stages ? 4 : 0), 900, "Rooftop festival");
            }
            note(state, "A rooftop festival! Lanterns went up, someone brought a guitar, and everyone stayed out late.", "event", true);
        }
    },
    visitor: {
        good: true,
        weight: () => 8,
        start(state) {
            const r = () => r01(state);
            const name = pick(r, NAMES);
            state.visitors.push({
                name, x: 0, y: 0, act: null, until: state.time + 180 + r() * 120,
                look: { skin: pick(r, SKIN), hair: pick(r, HAIR), shirt: pick(r, SHIRTS), pants: pick(r, PANTS), style: Math.floor(r() * 4) },
                spawn: true
            });
            const gift = pick(r, ["supplies", "seeds", "ideas"]);
            const n = gift === "ideas" ? 4 : 3 + Math.floor(r() * 3);
            state.res[gift] += n;
            const what = gift === "supplies" ? n + " planks and nails" : gift === "seeds" ? n + " seeds" : "a book of garden tricks (+" + n + " ideas)";
            note(state, name + " from the next block came up to look around, and left " + what + ".", "event", true);
        }
    },
    birds: {
        good: true,
        weight: (s) => 4 + (s.d ? s.d.birds * 3 + s.d.green / 80 : 0),
        start(state) {
            addEffect(state, "birds", 3);
            state.res.ideas += 2;
            note(state, "A flock of finches stopped on the planters. Everybody stopped to watch.", "event", true);
        }
    },
    breeze: {
        good: true,
        weight: (s) => (s.weather.kind === "clear" || s.weather.kind === "cloudy" ? 6 : 0),
        start(state) {
            setWeather(state, "breezy", Math.max(4, 22 - hourOf(state.time)));
            note(state, "A soft breeze came through. The plants seemed to stretch.", "event", true);
        }
    },
    market: {
        good: true,
        weight: (s) => (dayOf(s.time) >= 2 ? 6 : 0),
        start(state) {
            addEffect(state, "market", Math.max(4, 21 - hourOf(state.time)));
            state._tradesDirty = true;
            note(state, "A travelling trader set up a cart on the roof for the day. See the Friends tab.", "event", true);
        }
    },
    cat: {
        good: true,
        weight: (s) => (!s.pets.length && dayOf(s.time) >= 3 ? 7 : 0),
        start(state) {
            const r = () => r01(state);
            const name = pick(r, ["Biscuit", "Pepper", "Mochi", "Toffee", "Juniper", "Olive", "Smudge"]);
            state.pets.push({ kind: "cat", name, x: 0, y: 0, act: null, spawn: true, coat: pick(r, ["#f0a35c", "#5b5b63", "#e8e1d5", "#3b3b40"]) });
            note(state, "A cat wandered up the stairs and decided to stay. The residents call them " + name + ".", "event", true);
        }
    },
    donation: {
        good: true,
        weight: () => 6,
        start(state) {
            const n = 5 + Math.floor(r01(state) * 6);
            state.res.supplies += n;
            note(state, "The family on the second floor dropped off spare boards and bricks (+" + n + " supplies).", "event", true);
        }
    },
    library: {
        good: true,
        weight: () => 4,
        start(state) {
            const n = 5 + Math.floor(r01(state) * 5);
            state.res.ideas += n;
            note(state, "The corner library had a book sale. Gardening books all round (+" + n + " ideas).", "event", true);
        }
    },

    //Soft setbacks
    pests: {
        weight: (s) => (cropsGrowing(s).length >= 3 ? 7 * (s.policies.pests === "companion" ? 0.4 : 1) : 0),
        start(state) {
            const r = () => r01(state);
            const crops = cropsGrowing(state).filter((i) => state.cells[i].item.id !== "greenhouse");
            const want = 2 + Math.floor(r() * 3);
            let hit = 0, guarded = 0;
            for (let k = 0; k < want * 2 && hit < want && crops.length; k++) {
                const i = crops.splice(Math.floor(r() * crops.length), 1)[0];
                if (state.d.guard[i] && r() < 0.65) {
                    guarded++;
                    continue;
                }
                state.cells[i].item.pest = 1;
                hit++;
            }
            if (!hit) {
                note(state, "Aphids came looking for lunch, but the basil and lavender borders turned them away.", "event", true);
                return;
            }
            const how = state.policies.pests === "pick" ? " The gatherers will pick them off." : " They should move on in a day or two.";
            note(state, "Aphids found " + hit + " plant" + (hit === 1 ? "" : "s") + (guarded ? " (the herb borders saved " + guarded + ")" : "") + "." + how, "event", true);
        }
    },
    heat: {
        weight: (s) => (s.weather.kind !== "rain" && dayOf(s.time) >= 3 ? 5 : 0),
        start(state) {
            const hours = 10 + Math.floor(r01(state) * 8);
            setWeather(state, "heat", hours);
            const shade = state.d ? state.d.shade.reduce((a, b) => a + b, 0) : 0;
            const res = state.policies.reserve;
            let line = "A heatwave settled over the city.";
            if (res !== "none" || shade > 0) {
                line += " " + (res !== "none" ? "The water reserve will keep the crops going" : "") + (res !== "none" && shade > 0 ? ", and " : "") + (shade > 0 ? "the shade helps" : "") + ".";
            } else {
                line += " Soil dries fast; a water reserve or some shade would soften the next one.";
            }
            note(state, line, "event", true);
        }
    },
    leak: {
        weight: (s) => (waterItems(s).length ? 5 * (s.policies.upkeep === "tidy" ? 0.5 : 1) : 0),
        start(state) {
            const list = waterItems(state);
            const i = list[Math.floor(r01(state) * list.length)];
            const it = state.cells[i].item;
            it.leak = true;
            it.cond = Math.min(it.cond, 0.55);
            note(state, "The " + ITEMS[it.id].name.toLowerCase() + " sprang a leak. Someone on repair duty will patch it.", "event", true);
        }
    },
    wind: {
        weight: (s) => (dayOf(s.time) >= 2 ? 4 : 0),
        start(state) {
            setWeather(state, "wind", 5 + Math.floor(r01(state) * 4));
            const decor = [];
            for (const i of state.d ? state.d.owned : []) {
                const it = state.cells[i].item;
                if (it && it.built >= 1 && ["decor", "comfort"].includes(ITEMS[it.id].cat) && it.cond > 0.4) {
                    decor.push(i);
                }
            }
            const n = Math.min(decor.length, state.policies.upkeep === "tidy" ? 1 : 2 + Math.floor(r01(state) * 2));
            for (let k = 0; k < n; k++) {
                const i = decor.splice(Math.floor(r01(state) * decor.length), 1)[0];
                state.cells[i].item.cond = 0.3;
            }
            note(state, "A gusty day." + (n ? " " + n + " thing" + (n === 1 ? " was" : "s were") + " knocked about and need" + (n === 1 ? "s" : "") + " fixing." : " Everything was tied down well."), "event", true);
            markDirty(state);
        }
    },
    cold: {
        weight: (s) => (dayOf(s.time) >= 4 ? 3 : 0),
        start(state) {
            setWeather(state, "cold", Math.max(6, 22 - hourOf(state.time)));
            note(state, "A chilly snap. Growing slowed down, except under glass.", "event", true);
        }
    }
};

//Pick today's weather and events. Called at midnight (and on a new city).
export function planDay(state) {
    const day = dayOf(state.time);
    const r = () => r01(state);
    const base = weighted(r, { clear: 60, cloudy: 26, breezy: 14 });
    state.weather = { kind: base, until: day * DAY + DAY };
    const gentle = day < 2;
    const count = r() < 0.38 ? 2 : 1;
    const plan = [];
    const used = new Set();
    for (let k = 0; k < count; k++) {
        const table = {};
        for (const id in EVENTS) {
            const ev = EVENTS[id];
            if (used.has(id) || (gentle && !ev.good)) {
                continue;
            }
            let w = ev.weight(state);
            //Mostly good news: setbacks are a quarter of the mix at most
            if (!ev.good) {
                w *= 0.55;
            }
            table[id] = w;
        }
        const id = weighted(r, table);
        if (!id) {
            break;
        }
        used.add(id);
        const at = day * DAY + (k === 0 ? 8 + r() * 7 : 13 + r() * 6) * 60;
        plan.push({ id, at, done: false });
    }
    state.today = { day, plan };
    if (state.dayLog) {
        state.dayLog.weather = base;
    }
}

//Fire due events, end expired weather and effects
export function updateEvents(state) {
    if (!state.today || state.today.day !== dayOf(state.time)) {
        planDay(state);
    }
    for (const ev of state.today.plan) {
        if (!ev.done && state.time >= ev.at) {
            ev.done = true;
            const def = EVENTS[ev.id];
            if (def && (def.weight(state) > 0 || ev.id === "rain")) {
                def.start(state);
            }
        }
    }
    if (state.weather.until <= state.time && ["rain", "heat", "wind", "breezy", "cold"].includes(state.weather.kind)) {
        state.weather = { kind: r01(state) < 0.5 ? "cloudy" : "clear", until: dayOf(state.time) * DAY + DAY };
    }
    if (state.effects.length) {
        state.effects = state.effects.filter((e) => e.until > state.time);
    }
}

export function eventName(id) {
    return {
        rain: "Rain shower", neighbour: "New neighbour", seeds: "Seed gift", festival: "Rooftop festival",
        visitor: "Visitor", birds: "Birds", breeze: "Breezy day", market: "Market day", cat: "A cat",
        donation: "Donation", library: "Book sale", pests: "Aphids", heat: "Heatwave", leak: "Leaky pipe",
        wind: "Windy day", cold: "Chilly snap"
    }[id] || id;
}
