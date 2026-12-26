/*
    Vector Studio - what every test file uses: check() counts and reports,
    done() prints the summary line and sets the exit code.
*/

let passed = 0, failed = 0;

export function check(name, ok, detail) {
    if (ok) { passed++; return; }
    failed++;
    console.log('FAIL ' + name + (detail === undefined ? '' : ': ' + detail));
}

export function near(name, a, b, tol) {
    check(name, Math.abs(a - b) <= tol, a + ' is not within ' + tol + ' of ' + b);
}

export function done(title) {
    console.log(title + ': ' + passed + ' passed, ' + failed + ' failed');
    process.exitCode = failed ? 1 : 0;
}

// a small repeatable random number generator
export function random(seed) {
    let s = seed >>> 0;
    return function () {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
