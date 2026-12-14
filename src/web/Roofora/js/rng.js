/*
    Roofora - rng.js

    Deterministic random numbers. The simulation keeps its generator state
    in the save (state.rng), so a city that is reloaded carries on with the
    same sequence; the renderer uses hash() for per-cell details that must
    never change between frames (window lights, roof clutter, tints).
*/

//One step of mulberry32 over a 32 bit state held in obj[key]
export function nextRand(obj, key = "rng") {
    let t = (obj[key] = (obj[key] + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

//A standalone generator function seeded with a number
export function makeRng(seed) {
    const box = { rng: seed >>> 0 };
    return () => nextRand(box);
}

//Integer hash of any number of integers (stable, fast)
export function hash(...nums) {
    let h = 0x811c9dc5;
    for (let i = 0; i < nums.length; i++) {
        h ^= nums[i] | 0;
        h = Math.imul(h, 0x01000193);
        h ^= h >>> 13;
        h = Math.imul(h, 0x5bd1e995);
        h ^= h >>> 15;
    }
    return h >>> 0;
}

//Float in [0, 1) from a hash of the arguments
export function hash01(...nums) {
    return hash(...nums) / 4294967296;
}

export function pick(r, arr) {
    return arr[Math.floor(r() * arr.length) % arr.length];
}

export function range(r, a, b) {
    return a + r() * (b - a);
}

export function irange(r, a, b) {
    return a + Math.floor(r() * (b - a + 1));
}

//Pick a key from {key: weight}; zero or negative weights are skipped
export function weighted(r, table) {
    let total = 0;
    for (const k in table) {
        if (table[k] > 0) {
            total += table[k];
        }
    }
    if (total <= 0) {
        return null;
    }
    let x = r() * total;
    for (const k in table) {
        if (table[k] > 0) {
            x -= table[k];
            if (x <= 0) {
                return k;
            }
        }
    }
    return Object.keys(table).find((k) => table[k] > 0);
}

export function shuffle(r, arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(r() * (i + 1));
        const t = arr[i];
        arr[i] = arr[j];
        arr[j] = t;
    }
    return arr;
}
