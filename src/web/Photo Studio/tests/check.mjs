// small helpers for the tests: test("what", fn), eq, ok, near
const all = [];
export function test(name, fn) { all.push([name, fn]); }
export function ok(v, text) { if (!v) { throw new Error(text || "expected something true"); } }
// the order of keys does not matter
const flat = function (v) { return JSON.stringify(v, function (k, q) { return q && typeof q === "object" && !Array.isArray(q) ? Object.keys(q).sort().reduce(function (o, n) { o[n] = q[n]; return o; }, {}) : q; }); };
export function eq(a, b, text) { const x = flat(a), y = flat(b); if (x !== y) { throw new Error((text ? text + ": " : "") + "got " + String(x).slice(0, 300) + ", expected " + String(y).slice(0, 300)); } }
export function near(a, b, d, text) { if (!(Math.abs(a - b) <= d)) { throw new Error((text ? text + ": " : "") + "got " + a + ", expected " + b + " (within " + d + ")"); } }
export async function runAll(file) {
    let bad = 0;
    const list = all.splice(0);
    for (const t of list) { try { await t[1](); } catch (e) { bad++; console.log("FAIL " + file + ": " + t[0] + "\n     " + (e.stack || e).split("\n").slice(0, 4).join("\n     ")); } }
    return { n: list.length, bad: bad };
}
