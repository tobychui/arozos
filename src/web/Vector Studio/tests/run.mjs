/*
    Vector Studio - test runner

    Runs every *.test.mjs in this folder under plain Node (20 or newer), a few
    at a time:

        node tests/run.mjs            from the app folder
        node tests/run.mjs boolean    only files whose name contains "boolean"

    Nothing has to be installed: the tests import the app's own modules and
    the libraries in lib/.
*/

import { readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const filter = process.argv[2] || '';
const files = readdirSync(here).filter(function (f) {
    return f.endsWith('.test.mjs') && f.indexOf(filter) >= 0;
}).sort();

let failed = 0, next = 0;

function runOne(file) {
    return new Promise(function (resolve) {
        const run = spawn(process.execPath, [join(here, file)]);
        let text = '';
        run.stdout.on('data', function (d) { text += d; });
        run.stderr.on('data', function (d) { text += d; });
        run.on('close', function (code) {
            const lines = text.split('\n').filter(function (l) { return l.trim(); });
            const ok = code === 0;
            if (!ok) { failed++; }
            console.log((ok ? 'ok     ' : 'FAILED ') + (lines[lines.length - 1] || file) +
                (ok ? '' : '\n       ' + lines.slice(-14).join('\n       ')));
            resolve();
        });
    });
}

async function lane() {
    while (next < files.length) { await runOne(files[next++]); }
}

await Promise.all([lane(), lane(), lane(), lane()]);
console.log(failed ? failed + ' of ' + files.length + ' test files failed' : 'all ' + files.length + ' test files passed');
process.exitCode = failed ? 1 : 0;
