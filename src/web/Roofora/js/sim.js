/*
    Roofora - sim.js

    The world clock. step(state, minutes) advances everything: events and
    weather, water, crops, hens, bees and compost, wear and tear, residents,
    visitors and pets, greenness milestones, and the midnight roll-over that
    writes the journal. catchUpSteps() replays the time the tab was closed
    in coarse steps and collects a "while you were away" summary.
*/

import { TIME, ITEMS, CROPS, GREEN_MILESTONES, TECH_TIERS } from "./data.js";
import { W, dayOf, derive, freshDayLog } from "./city.js";
import { updateResident, updateMood, updateWanderer, resetActs } from "./residents.js";
import { updateEvents } from "./events.js";
import { writeJournal, dailySocial, note, addThought } from "./social.js";
import { dailyFriends } from "./friends.js";

export function prepare(state) {
    derive(state);
    resetActs(state);
    if (!state.dayLog) {
        state.dayLog = freshDayLog(dayOf(state.time));
    }
}

function newDay(state, day) {
    derive(state);
    const green = state.d.green;
    writeJournal(state, green);
    state.greenHistory.push(green);
    if (state.greenHistory.length > 120) {
        state.greenHistory.shift();
    }
    state.dayLog = freshDayLog(day);
    state.salvageDay = day;
    state.salvageLeft = 4 + 3 * (state.d.workbenches || 0);
    dailySocial(state);
    dailyFriends(state);
    //Little ideas from everyday life
    state.res.ideas += 0.5 * state.residents.length;
    state.firstDay = false;
}

function world(state, dt) {
    const d = state.d;
    const hrs = dt / 60;
    const w = state.weather.kind;
    const ownedBuildings = state.buildings.reduce((n, b) => n + (b.owned ? 1 : 0), 0);

    //Wear, leaks and producers in one pass over your roofs
    let leaks = 0;
    const wear = (0.04 / TIME.DAY) * dt * (w === "wind" ? 3 : 1);
    for (const i of d.owned) {
        const it = state.cells[i].item;
        if (!it || it.built < 1) {
            continue;
        }
        const def = ITEMS[it.id];
        if (def.fixed) {
            continue;
        }
        it.cond = Math.max(0, it.cond - wear);
        if (it.leak) {
            leaks++;
        }
        if (def.eggs) {
            it.stock = Math.min(4, (it.stock || 0) + (dt * 2) / TIME.DAY);
        } else if (def.bees) {
            it.stock = Math.min(3, (it.stock || 0) + dt / (TIME.DAY * 1.2));
        } else if (it.id === "compost" && (it.stock || 0) < 4 && (state.res.scraps || 0) >= 1) {
            it.prog = (it.prog || 0) + dt / 600;
            if (it.prog >= 1) {
                it.prog -= 1;
                it.stock = (it.stock || 0) + 1;
                state.res.scraps -= 1;
            }
        }
    }

    //Water: a weak tap per building, pumps, rain catchers, leaks
    let inc = (0.6 * ownedBuildings + d.pump) * hrs;
    if (w === "rain") {
        inc += d.catch * hrs;
    }
    inc -= leaks * 2.5 * hrs;
    state.res.water = Math.max(0, Math.min(d.waterCap, state.res.water + inc));

    //Crops
    const generous = state.policies.water === "generous";
    const companion = state.policies.pests === "companion";
    for (const i of d.plots) {
        const it = state.cells[i].item;
        if (!it.crop) {
            continue;
        }
        const crop = CROPS[it.crop];
        const plot = ITEMS[it.id].plot;
        const glass = plot === "glass";
        if (w === "rain" && !glass) {
            it.moist = Math.min(1, it.moist + dt / 40);
        } else {
            let drain = 0.045 / 60;
            if (w === "heat" && !glass) {
                drain *= d.shade[i] ? 1.3 : 2.2;
            }
            if (glass) {
                drain *= 0.7;
            }
            if (plot === "tree") {
                drain *= 0.6;
            }
            if (w === "breezy" || w === "wind") {
                drain *= 1.15;
            }
            it.moist = Math.max(0, it.moist - drain * dt);
        }
        if (it.growth < 1) {
            let f = it.moist > 0.15 ? 1 : 0.3;
            if (generous && it.moist > 0.45) {
                f *= 1.08;
            }
            if (it.boost) {
                f *= 1.25;
            }
            if (d.bees[i]) {
                f *= 1.15;
            }
            if (glass) {
                f *= 1.12;
            }
            if (w === "breezy") {
                f *= 1.1;
            }
            if (!glass) {
                if (w === "heat") {
                    f *= d.shade[i] ? 0.85 : it.moist > 0.4 ? 0.75 : 0.6;
                }
                if (w === "cold") {
                    f *= 0.75;
                }
                if ((it.pest || 0) > 0) {
                    f *= 0.5;
                }
            }
            if (companion) {
                f *= 0.95;
            }
            f *= 1 + ((it.q || 1) - 1) * 0.5;
            it.growth = Math.min(1, it.growth + (dt / (crop.days * TIME.DAY)) * f);
        }
        if ((it.pest || 0) > 0) {
            it.pest = Math.max(0, it.pest - dt / (TIME.DAY * 2));
        }
    }
}

function spawnAtHatch(state, n) {
    const owned = state.buildings.filter((b) => b.owned);
    const b = owned[Math.floor(Math.random() * owned.length)] || state.buildings[0];
    n.x = (b.hatch % W) + 0.5;
    n.y = Math.floor(b.hatch / W) + 0.5;
    n.spawn = false;
}

function milestones(state) {
    const g = state.d.green;
    if (g > state.bestGreen) {
        const before = state.bestGreen;
        state.bestGreen = g;
        for (const t of TECH_TIERS) {
            if (t.green > 0 && before < t.green && g >= t.green) {
                note(state, "Greenness " + t.green + ": the " + t.name.toLowerCase() + " tier of the tech tree is open.", "milestone", true);
            }
        }
    }
    while (state.milestones < GREEN_MILESTONES.length && state.bestGreen >= GREEN_MILESTONES[state.milestones]) {
        const m = GREEN_MILESTONES[state.milestones];
        state.milestones++;
        const ideas = 3 + state.milestones * 2;
        state.res.ideas += ideas;
        for (const p of state.residents) {
            addThought(state, p, "milestone", 5, TIME.DAY, "The city is getting greener");
        }
        note(state, "The city reached greenness " + m + ". The neighbours noticed (+" + ideas + " ideas).", "milestone", true);
    }
}

export function step(state, dt) {
    if (!state.d || state.d.dirty) {
        derive(state);
    }
    const prevDay = dayOf(state.time);
    state.time += dt;
    const day = dayOf(state.time);
    if (day !== prevDay) {
        newDay(state, day);
    }
    if (state.salvageDay !== day) {
        state.salvageDay = day;
        state.salvageLeft = 4 + 3 * (state.d.workbenches || 0);
    }
    updateEvents(state);
    world(state, dt);
    for (const p of state.residents) {
        updateResident(state, p, dt);
        updateMood(state, p, dt);
    }
    for (const v of state.visitors) {
        if (v.spawn) {
            spawnAtHatch(state, v);
        }
        updateWanderer(state, v, dt, 1.1, [10, 40]);
    }
    if (state.visitors.length) {
        state.visitors = state.visitors.filter((v) => v.until > state.time);
    }
    for (const pet of state.pets) {
        if (pet.spawn) {
            spawnAtHatch(state, pet);
        }
        updateWanderer(state, pet, dt, 0.7, [30, 140]);
    }
    if (!state._greenAt || state.time - state._greenAt >= 20 || state.d.dirty) {
        state._greenAt = state.time;
        derive(state);
        milestones(state);
    }
}

//Visit cities only stroll: no jobs, no clock of their own
export function stepVisit(vs, dt) {
    for (const p of vs.residents) {
        updateWanderer(vs, p, dt, 1.0, [15, 60]);
    }
}

export function snapshot(state) {
    return {
        stats: Object.assign({}, state.stats),
        res: Object.assign({}, state.res),
        inv: Object.assign({}, state.inv),
        green: state.d ? state.d.green : 0,
        journal: state.journal.length,
        residents: state.residents.length,
        time: state.time
    };
}

//Catch up `minutes` of game time in coarse steps; yields progress 0..1
export function* catchUpSteps(state, minutes) {
    const total = Math.min(minutes, TIME.CATCHUP_CAP);
    let left = total;
    let n = 0;
    const fx = state._fx;
    state._fx = null;
    while (left > 1e-6) {
        const dt = Math.min(TIME.STEP, left);
        step(state, dt);
        left -= dt;
        if (++n % 240 === 0) {
            yield 1 - left / total;
        }
    }
    state._fx = fx;
    yield 1;
}

export function summarize(state, before, notes) {
    const s = state.stats, b = before.stats;
    const harvested = s.harvested - b.harvested;
    const meals = s.meals - b.meals;
    const built = s.built - b.built;
    const ideas = Math.floor(s.ideas - b.ideas);
    const cleared = s.cleared - b.cleared;
    const chats = s.chats - b.chats;
    const minutes = state.time - before.time;
    return {
        minutes,
        harvested, meals, built, ideas, cleared, chats,
        green: state.d.green,
        greenDelta: state.d.green - before.green,
        newEntries: state.journal.slice(before.journal),
        arrivals: state.residents.length - before.residents,
        notes: notes || []
    };
}
