// node tests/run.mjs [part of a file name]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runAll } from "./check.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url)), only = process.argv[2] || "";
let n = 0, bad = 0;
for (const f of fs.readdirSync(dir).filter(function (q) { return q.endsWith(".test.mjs") && q.includes(only); })) {
    const t = Date.now();
    await import(pathToFileURL(path.join(dir, f)).href);
    const r = await runAll(f);
    n += r.n;
    bad += r.bad;
    console.log((r.bad ? "BAD  " : "ok   ") + f + "  " + (r.n - r.bad) + "/" + r.n + "  " + (Date.now() - t) + " ms");
}
console.log(bad ? bad + " of " + n + " tests failed" : "all " + n + " tests passed");
process.exit(bad ? 1 : 0);
