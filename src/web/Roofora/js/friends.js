/*
    Roofora - friends.js

    The asynchronous social side: friend cities (NPCs for now) you can visit,
    leave a daily gift for, and trade produce and crafted goods with. Gifts
    raise friendship, and friendship unlocks cosmetic decor. No competition:
    friends only ever send things back.
*/

import { FRIENDS, FRIEND_LEVELS, GOODS, ITEMS, CROPS, FLOORS } from "./data.js";
import { makeRng, pick, hash } from "./rng.js";
import { newCity, W, H, idx, dayOf, derive, markDirty } from "./city.js";
import { note } from "./social.js";

export function friendLevel(points) {
    let l = 0;
    FRIEND_LEVELS.forEach((v, i) => {
        if (points >= v) {
            l = i;
        }
    });
    return l;
}

export function friendDef(id) {
    return FRIENDS.find((f) => f.id === id);
}

const VALUE = { meal: 2, hearty: 3.5, jam: 4, honey: 3, egg: 1.5 };

export function giftValue(f, good) {
    let v = VALUE[good] || (GOODS[good] && GOODS[good].fruit ? 1.4 : 1);
    if (f.likes.includes(good)) {
        v *= 2;
    }
    return v;
}

export function giftable(state) {
    const out = [];
    for (const k in state.inv) {
        if (state.inv[k] > 0 && GOODS[k]) {
            out.push(k);
        }
    }
    return out;
}

function rewardText(rw) {
    if (rw.decor) {
        return "the " + ITEMS[rw.decor].name.toLowerCase() + " (new decor)";
    }
    if (rw.floor) {
        return "a " + FLOORS[rw.floor].name.toLowerCase() + " (new floor)";
    }
    if (rw.crop) {
        return CROPS[rw.crop].name.toLowerCase() + " cuttings (new crop)";
    }
    return "a present";
}

function grantRewards(state, f, fs) {
    const lvl = friendLevel(fs.points);
    for (const rw of f.gifts) {
        if (lvl >= rw.at && !(fs.got || []).includes(rw.at)) {
            fs.got = (fs.got || []).concat([rw.at]);
            if (rw.decor) {
                state.extra.items[rw.decor] = true;
            }
            if (rw.floor) {
                state.extra.floors[rw.floor] = true;
            }
            if (rw.crop) {
                state.extra.crops[rw.crop] = true;
            }
            note(state, f.host + " from " + f.name + " sent " + rewardText(rw) + " as a token of friendship.", "event", true);
        }
    }
    fs.level = lvl;
}

export function canGift(state, fid) {
    const fs = state.friends[fid];
    return fs && fs.giftDay !== dayOf(state.time);
}

export function giveGift(state, fid, good) {
    const f = friendDef(fid);
    const fs = state.friends[fid];
    if (!f || !fs || !canGift(state, fid) || !(state.inv[good] > 0)) {
        return false;
    }
    state.inv[good]--;
    const v = giftValue(f, good);
    fs.points += v * 2.5;
    fs.giftDay = dayOf(state.time);
    fs.pending = { day: dayOf(state.time) + 1 };
    state.stats.gifts++;
    const liked = f.likes.includes(good);
    note(state, "Left " + (GOODS[good] ? GOODS[good].name.toLowerCase() : good) + " for " + f.host + " at " + f.name + "." + (liked ? " A favourite of theirs!" : ""), "friend", true);
    grantRewards(state, f, fs);
    markDirty(state);
    return true;
}

//Midnight: friends answer yesterday's gifts
export function dailyFriends(state) {
    const day = dayOf(state.time);
    for (const f of FRIENDS) {
        const fs = state.friends[f.id];
        if (!fs || !fs.pending || fs.pending.day > day) {
            continue;
        }
        fs.pending = null;
        const r = makeRng(hash(state.seed, day, f.seed));
        const kind = pick(r, ["supplies", "seeds", "ideas", "produce"]);
        let text;
        if (kind === "produce") {
            const good = f.likes.find((g) => CROPS[g]) || "lettuce";
            const n = 3 + Math.floor(r() * 3);
            state.inv[good] = (state.inv[good] || 0) + n;
            text = n + " " + GOODS[good].name.toLowerCase();
        } else {
            const n = 3 + Math.floor(r() * 4) + friendLevel(fs.points);
            state.res[kind] += n;
            text = n + " " + kind;
        }
        note(state, f.host + " from " + f.name + " sent a thank-you parcel: " + text + ".", "friend", true);
    }
}

/* ------------------------------------------------------------ trades */

const PRODUCE = ["lettuce", "radish", "basil", "mint", "tomato", "beans", "strawberry", "pepper", "pumpkin", "apple", "lemon"];

function makeOffers(state, day) {
    const offers = [];
    let n = 0;
    FRIENDS.forEach((f, fi) => {
        const r = makeRng(hash(state.seed, day, fi, 7));
        const theirs = f.likes.filter((g) => CROPS[g]);
        const have = Object.keys(state.inv).filter((k) => PRODUCE.includes(k));
        for (let k = 0; k < 2; k++) {
            const t = Math.floor(r() * 5);
            let give, get;
            if (t === 0) {
                const good = have.length && r() < 0.6 ? pick(r, have) : pick(r, ["lettuce", "radish"]);
                give = { inv: good, n: 3 + Math.floor(r() * 3) };
                get = { res: "supplies", n: 4 + Math.floor(r() * 4) };
            } else if (t === 1) {
                give = { inv: r() < 0.5 ? "meal" : "hearty", n: 2 };
                get = { res: "seeds", n: 5 + Math.floor(r() * 3) };
            } else if (t === 2) {
                give = { inv: pick(r, ["jam", "honey", "egg"]), n: 1 + Math.floor(r() * 2) };
                get = { res: "ideas", n: 6 + Math.floor(r() * 5) };
            } else if (t === 3) {
                give = { res: "supplies", n: 5 + Math.floor(r() * 3) };
                get = { inv: theirs.length ? pick(r, theirs) : "lettuce", n: 4 + Math.floor(r() * 3) };
            } else {
                give = { res: "seeds", n: 4 };
                get = { res: "compost", n: 3 };
            }
            offers.push({ id: "o" + day + "-" + n++, fid: f.id, give, get, left: 1 + (r() < 0.3 ? 1 : 0) });
        }
    });
    return offers;
}

function traderOffers(state, day) {
    const r = makeRng(hash(state.seed, day, 991));
    const out = [];
    const goods = ["tomato", "strawberry", "apple", "pepper", "beans", "lemon"];
    out.push({ id: "t" + day + "-0", fid: "trader", give: { res: "supplies", n: 6 }, get: { inv: pick(r, goods), n: 6 }, left: 2 });
    out.push({ id: "t" + day + "-1", fid: "trader", give: { inv: pick(r, ["lettuce", "radish", "basil", "mint"]), n: 4 }, get: { res: "supplies", n: 7 }, left: 2 });
    out.push({ id: "t" + day + "-2", fid: "trader", give: { inv: "jam", n: 1 }, get: { res: "supplies", n: 9 }, left: 2 });
    out.push({ id: "t" + day + "-3", fid: "trader", give: { res: "supplies", n: 4 }, get: { res: "seeds", n: 6 }, left: 2 });
    return out;
}

export function tradesToday(state, withTrader) {
    const day = dayOf(state.time);
    if (!state.trades || state.trades.day !== day) {
        state.trades = { day, offers: makeOffers(state, day), trader: false };
    }
    if (withTrader && !state.trades.trader) {
        state.trades.trader = true;
        state.trades.offers = state.trades.offers.concat(traderOffers(state, day));
    }
    return state.trades.offers;
}

function have(state, side) {
    return side.inv ? (state.inv[side.inv] || 0) >= side.n : (state.res[side.res] || 0) >= side.n;
}

export function canTrade(state, offer) {
    return offer.left > 0 && have(state, offer.give);
}

export function doTrade(state, offerId) {
    const offer = (state.trades ? state.trades.offers : []).find((o) => o.id === offerId);
    if (!offer || !canTrade(state, offer)) {
        return false;
    }
    const g = offer.give, t = offer.get;
    if (g.inv) {
        state.inv[g.inv] -= g.n;
    } else {
        state.res[g.res] -= g.n;
    }
    if (t.inv) {
        state.inv[t.inv] = (state.inv[t.inv] || 0) + t.n;
    } else {
        state.res[t.res] += t.n;
    }
    offer.left--;
    state.stats.trades++;
    const fs = state.friends[offer.fid];
    if (fs) {
        fs.points += 1;
        grantRewards(state, friendDef(offer.fid), fs);
    }
    return true;
}

export function sideLabel(side) {
    if (side.inv) {
        return side.n + " " + (GOODS[side.inv] ? GOODS[side.inv].name.toLowerCase() : side.inv);
    }
    return side.n + " " + side.res;
}

/* ------------------------------------------------------------ visits */

const cache = new Map();

//How grown a friend's city is: they keep gardening too
export function friendTier(state, f) {
    const day = dayOf(state.time);
    return Math.max(1, Math.min(4, 1 + Math.floor((day + (f.seed % 5) + 2) / 4)));
}

export function friendCity(state, fid) {
    const f = friendDef(fid);
    const tier = friendTier(state, f);
    const key = fid + ":" + tier;
    if (cache.has(key)) {
        return cache.get(key);
    }
    const s = newCity(f.seed * 7919 + 13, f.name);
    s.time = state.time;
    const r = makeRng(hash(f.seed, tier, 3));
    //Grow the garden outward from the centre building
    const want = 2 + tier * 2;
    const ownedB = new Set([0]);
    for (let k = 0; k < want; k++) {
        const cands = s.buildings.filter((b) => !ownedB.has(b.id) && touches(s, b, ownedB));
        if (!cands.length) {
            break;
        }
        ownedB.add(pick(r, cands).id);
    }
    for (const id of ownedB) {
        s.buildings[id].owned = true;
    }
    const table = [
        ["planter", 3, 1], ["pottedplant", 2, 1], ["bench", 1, 1], ["barrel", 1, 1], ["lantern", 1, 1],
        ["bed", 2.5, 2], ["flowerbed", 2, 2], ["stringlights", 1, 2], ["beehive", 0.5, 2], ["table", 0.8, 2],
        ["treeplot", 1.5, 3], ["parasol", 0.8, 3], ["pergola", 0.6, 3], ["coop", 0.4, 3],
        ["shadetree", 1.2, 4], ["pond", 0.6, 4], ["cafe", 0.3, 4], ["stage", 0.2, 4], ["flags", 0.6, 4], [null, 2.5, 1]
    ].filter((e) => e[2] <= tier);
    const crops = { small: ["lettuce", "basil", "radish", "mint", "strawberry", "lavender"], bed: ["tomato", "beans", "pepper", "pumpkin"], tree: ["apple", "lemon", "fig"] };
    for (let i = 0; i < W * H; i++) {
        const c = s.cells[i];
        const b = c.b >= 0 ? s.buildings[c.b] : null;
        if (!b || !b.owned || i === b.hatch) {
            if (b && b.owned && i === b.hatch) {
                c.item = { id: "hatch", built: 1, cond: 1 };
            }
            continue;
        }
        c.junk = null;
        c.item = null;
        const fr = r();
        c.floor = tier >= 2 && fr < 0.35 ? "grass" : fr < 0.55 ? "deck" : fr < 0.62 ? "stone" : "concrete";
        let total = 0;
        for (const e of table) {
            total += e[1];
        }
        let x = r() * total;
        let id = null;
        for (const e of table) {
            x -= e[1];
            if (x <= 0) {
                id = e[0];
                break;
            }
        }
        if (!id) {
            continue;
        }
        const it = { id, built: 1, cond: 1 };
        const plot = ITEMS[id].plot;
        if (plot) {
            const list = crops[plot === "tree" ? "tree" : plot === "small" ? "small" : "bed"];
            it.crop = pick(r, list);
            it.plan = it.crop;
            it.growth = 0.35 + r() * 0.75;
            it.moist = 0.8;
        }
        if (id === "beehive" || id === "coop") {
            it.stock = 1;
        }
        c.item = it;
    }
    derive(s);
    //Their residents stroll about
    for (const p of s.residents) {
        p.act = null;
    }
    s.visit = { fid, tier };
    cache.set(key, s);
    return s;
}

function touches(s, b, ownedB) {
    for (let y = b.y; y < b.y + b.d; y++) {
        for (let x = b.x; x < b.x + b.w; x++) {
            for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const nx = x + dx, ny = y + dy;
                if (nx < 0 || ny < 0 || nx >= W || ny >= H) {
                    continue;
                }
                const nb = s.cells[idx(nx, ny)].b;
                if (nb >= 0 && ownedB.has(nb)) {
                    return true;
                }
            }
        }
    }
    return false;
}
