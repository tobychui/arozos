/*
    Roofora - social.js

    Friendships, rivalries and small romances between residents, the
    activity log, and the daily journal entry written at midnight.
    Rivalries always fade: nobody stays cross for long on a garden roof.
*/

import { nextRand, pick } from "./rng.js";
import { GOODS, ITEMS, WEATHER, CROPS } from "./data.js";

export function relKey(a, b) {
    return a < b ? a + "|" + b : b + "|" + a;
}

export function getRel(state, a, b) {
    const k = relKey(a, b);
    return state.rel[k] || { v: 0, s: "" };
}

function setRel(state, a, b, rel) {
    state.rel[relKey(a, b)] = rel;
}

export function residentById(state, id) {
    return state.residents.find((p) => p.id === id) || null;
}

//Everyone this resident knows with a status, best first
export function relationsOf(state, p) {
    const out = [];
    for (const q of state.residents) {
        if (q.id === p.id) {
            continue;
        }
        const r = getRel(state, p.id, q.id);
        if (r.s || Math.abs(r.v) >= 12) {
            out.push({ other: q, v: r.v, s: r.s });
        }
    }
    out.sort((a, b) => b.v - a.v);
    return out;
}

export function statusLabel(s) {
    return { friend: "Friends", close: "Close friends", partner: "Sweethearts", rival: "Bickering" }[s] || "Acquainted";
}

/* ------------------------------------------------------------ log */

//Short lines for the ticker; important ones also go to the journal and,
//during catch-up, to the away summary
export function note(state, text, kind = "note", important = false) {
    if (!state._log) {
        state._log = [];
    }
    state._log.push({ text, kind, t: state.time });
    if (state._log.length > 60) {
        state._log.shift();
    }
    if (important && state.dayLog) {
        const list = kind === "social" ? state.dayLog.social : kind === "event" ? state.dayLog.events : kind === "arrival" ? state.dayLog.arrivals : state.dayLog.notes;
        if (list.length < 12) {
            list.push(text);
        }
    }
    if (important && state._away) {
        state._away.push({ text, kind });
    }
    if (state._onNote) {
        state._onNote(text, kind, important);
    }
}

/* ------------------------------------------------------------ thoughts */

export function addThought(state, p, key, value, minutes, text) {
    p.thoughts = (p.thoughts || []).filter((t) => t.k !== key);
    p.thoughts.push({ k: key, v: value, until: state.time + minutes, text });
}

/* ------------------------------------------------------------ chats */

const CHAT_TOPICS = [
    "the best way to stake tomatoes", "whose turn it is to water", "the pigeons", "an old film",
    "the view at sunset", "compost", "a book about clouds", "the new neighbours", "the rain barrel",
    "a recipe from home", "which cloud looks like a teapot", "music from the flat below"
];

const QUARREL_TOPICS = [
    "how much water the basil needs", "who left the hose out", "the right way to fold a deckchair",
    "whether radishes count as a snack", "the bench by the hatch", "a borrowed trowel"
];

function sharedTraits(p, q) {
    let n = 0;
    for (const t of p.traits) {
        if (q.traits.includes(t)) {
            n++;
        }
    }
    return n;
}

//Resolve a chat between p and q; returns the affinity change
export function resolveChat(state, p, q) {
    const r = () => nextRand(state);
    const rel = Object.assign({ v: 0, s: "" }, getRel(state, p.id, q.id));
    const chatty = (p.traits.includes("chatty") ? 1 : 0) + (q.traits.includes("chatty") ? 1 : 0);
    const shy = (p.traits.includes("shy") ? 1 : 0) + (q.traits.includes("shy") ? 1 : 0);
    let delta = 2 + r() * 6 + sharedTraits(p, q) * 2 - shy * 1.2;
    if (state.weather.kind === "rain" && p.traits.includes("rainlover") && q.traits.includes("rainlover")) {
        delta += 3;
    }
    if (state.effects.some((e) => e.kind === "festival")) {
        delta += 2;
    }
    let quarrel = false;
    if (r() < 0.08 + chatty * 0.05 + (rel.s === "rival" ? 0.2 : 0) - (rel.v > 50 ? 0.06 : 0)) {
        quarrel = true;
        delta = -(5 + r() * 6);
    }
    delta *= 1 + chatty * 0.3;
    rel.v = Math.max(-100, Math.min(100, rel.v + delta));
    state.stats.chats++;

    const a = p.name, b = q.name;
    const before = rel.s;
    if (quarrel) {
        addThought(state, p, "quarrel", -3, 360, "Had a little argument");
        addThought(state, q, "quarrel", -3, 360, "Had a little argument");
        if (rel.v <= -30 && before !== "rival" && before !== "partner") {
            rel.s = "rival";
            note(state, a + " and " + b + " keep disagreeing about " + pick(r, QUARREL_TOPICS) + ".", "social", true);
        } else if (r() < 0.25) {
            note(state, a + " and " + b + " had words about " + pick(r, QUARREL_TOPICS) + ".", "social", false);
        }
    } else {
        addThought(state, p, "chat", 2, 240, "Nice chat with " + b);
        addThought(state, q, "chat", 2, 240, "Nice chat with " + a);
        if (before === "rival" && rel.v > -10) {
            rel.s = "";
            note(state, a + " and " + b + " made up over a cup of tea.", "social", true);
        } else if (before === "" && rel.v >= 30) {
            rel.s = "friend";
            addThought(state, p, "newfriend", 4, 1440, "New friend: " + b);
            addThought(state, q, "newfriend", 4, 1440, "New friend: " + a);
            note(state, a + " and " + b + " have become friends, after a long talk about " + pick(r, CHAT_TOPICS) + ".", "social", true);
        } else if (before === "friend" && rel.v >= 62) {
            rel.s = "close";
            note(state, a + " and " + b + " are close friends now. They save each other the good bench.", "social", true);
        }
        if ((rel.s === "close" || rel.s === "friend") && rel.v >= 70 && !p.partner && !q.partner && r() < 0.18) {
            rel.s = "partner";
            p.partner = q.id;
            q.partner = p.id;
            addThought(state, p, "romance", 10, 2880, "Sweet on " + b);
            addThought(state, q, "romance", 10, 2880, "Sweet on " + a);
            note(state, a + " and " + b + " have been watching the sunset together. Something sweet is growing.", "social", true);
        }
    }
    setRel(state, p.id, q.id, rel);
    return { delta, quarrel, romance: rel.s === "partner" };
}

//Once a day: grudges soften, untended acquaintances drift a little
export function dailySocial(state) {
    for (const k in state.rel) {
        const rel = state.rel[k];
        if (rel.s === "rival") {
            rel.v = Math.min(0, rel.v + 6);
            if (rel.v > -10) {
                rel.s = "";
                const [a, b] = k.split("|").map((x) => residentById(state, parseInt(x, 10)));
                if (a && b) {
                    note(state, a.name + " and " + b.name + " seem to have let it go.", "social", true);
                }
            }
        } else if (rel.v > 0 && !rel.s) {
            rel.v = Math.max(0, rel.v - 1);
        }
    }
}

/* ------------------------------------------------------------ journal */

function listWords(arr) {
    if (arr.length <= 1) {
        return arr.join("");
    }
    return arr.slice(0, -1).join(", ") + " and " + arr[arr.length - 1];
}

function countWord(n, one, many) {
    if (n === 1) {
        return "a " + one;
    }
    return (n === 2 ? "two" : n === 3 ? "three" : n === 4 ? "four" : String(n)) + " " + many;
}

const WEATHER_LINES = {
    clear: ["A clear, bright day.", "Blue sky from end to end.", "Sunshine on every roof."],
    cloudy: ["Soft grey clouds all day.", "An overcast, gentle day.", "Clouds drifted over slowly."],
    breezy: ["A light breeze kept the leaves moving.", "Breezy and fresh; the plants seemed to like it."],
    rain: ["Rain on and off; the barrels drank it all up.", "A long soft rain. Everything smelled green."],
    heat: ["Hot, hot, hot. Everyone looked for shade.", "A heatwave pressed down on the city."],
    wind: ["Gusty all day; loose things went flying.", "The wind had opinions today."],
    cold: ["A chilly day. Jumpers came out.", "Cold air from the north; growing was slow."]
};

const VIGNETTES = {
    greenthumb: ["{n} talked to the seedlings again. It seems to help.", "{n} found the first flower of the season and told everyone."],
    earlybird: ["{n} watched the sunrise with a cup of tea, as always.", "{n} was out on the roof before the pigeons."],
    nightowl: ["{n} was still on the roof long after midnight, counting lit windows.", "{n} slept until the sun was high."],
    sleepyhead: ["{n} dozed off in the afternoon sun.", "{n} claims the hammock is a workspace."],
    shy: ["{n} spent a quiet hour alone by the planters.", "{n} left a little note on the hatch: 'the radishes are ready'."],
    chatty: ["{n} learned everyone's favourite vegetable today.", "{n} told the story about the runaway kite again."],
    restless: ["{n} rearranged the watering cans twice.", "{n} walked the roof edge three times, just because."],
    cheerful: ["{n} hummed all day. It was catching.", "{n} waved at the neighbours across the street."],
    foodie: ["{n} declared today's meal 'nearly perfect'.", "{n} dreamt up a new recipe for radishes."],
    handy: ["{n} oiled every hinge on the roof.", "{n} built a little shelf nobody asked for. It is lovely."],
    bookish: ["{n} read aloud from a book about clouds.", "{n} took notes on the sparrows."],
    rainlover: ["{n} stood in the drizzle, smiling.", "{n} kept checking the sky for rain clouds."]
};

export function writeJournal(state, green) {
    const log = state.dayLog;
    if (!log) {
        return null;
    }
    const r = () => nextRand(state);
    const lines = [];
    const wk = log.weather || state.weather.kind;
    lines.push(pick(r, WEATHER_LINES[wk] || WEATHER_LINES.clear));
    for (const e of log.events) {
        lines.push(e);
    }
    const harvestParts = [];
    for (const k in log.harvested) {
        const n = log.harvested[k];
        if (n > 0) {
            harvestParts.push(n + " " + (GOODS[k] ? GOODS[k].name.toLowerCase() : k));
        }
    }
    if (harvestParts.length) {
        lines.push("Harvested " + listWords(harvestParts) + ".");
    }
    if (log.cooked > 0) {
        lines.push("The cooks turned out " + log.cooked + " meal" + (log.cooked === 1 ? "" : "s") + ".");
    }
    if (log.built.length) {
        const counts = {};
        for (const id of log.built) {
            counts[id] = (counts[id] || 0) + 1;
        }
        const parts = Object.keys(counts).map((id) => countWord(counts[id], ITEMS[id].name.toLowerCase(), ITEMS[id].name.toLowerCase() + (ITEMS[id].name.endsWith("s") ? "" : "s")));
        lines.push("New on the roof: " + listWords(parts) + ".");
    }
    if (log.cleared > 0) {
        lines.push("Cleared " + countWord(log.cleared, "pile of old clutter", "piles of old clutter") + ".");
    }
    for (const s of log.social) {
        lines.push(s);
    }
    for (const s of log.arrivals) {
        lines.push(s);
    }
    for (const s of log.notes) {
        lines.push(s);
    }
    if (state.residents.length) {
        const p = state.residents[Math.floor(r() * state.residents.length)];
        const t = p.traits[Math.floor(r() * p.traits.length)];
        if (VIGNETTES[t]) {
            lines.push(pick(r, VIGNETTES[t]).replace("{n}", p.name));
        }
    }
    const prev = state.greenHistory.length ? state.greenHistory[state.greenHistory.length - 1] : green;
    const entry = {
        day: log.day,
        weather: wk,
        title: (WEATHER[wk] ? WEATHER[wk].name : "A day") + (log.events.length ? ", with news" : ""),
        green,
        delta: green - prev,
        lines
    };
    state.journal.push(entry);
    if (state.journal.length > 120) {
        state.journal.splice(0, state.journal.length - 120);
    }
    return entry;
}

export function cropName(id) {
    return CROPS[id] ? CROPS[id].name : id;
}
