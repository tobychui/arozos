import { check, near, done, random } from './check.mjs';
import * as G from '../js/core/geom.js';
import * as O from '../js/core/offset.js';

const area = function (subs) { return subs.reduce(function (a, s) { return a + G.subArea(s); }, 0); };
const line = G.parseD('M0 0H100');

near('butt line', area(O.strokeOutline(line, { w: 10, cap: 'butt' })), 1000, 1e-3);
near('square caps', area(O.strokeOutline(line, { w: 10, cap: 'square' })), 1100, 1e-3);
near('round caps', area(O.strokeOutline(line, { w: 10, cap: 'round' })), 1000 + Math.PI * 25, 0.1);
near('mitre corners', area(O.strokeOutline(G.parseD('M0 0H100V100H0Z'), { w: 10, join: 'miter', miter: 4 })), 110 * 110 - 90 * 90, 1e-3);
near('bevel corners', area(O.strokeOutline(G.parseD('M0 0H100V100H0Z'), { w: 10, join: 'bevel' })), 110 * 110 - 90 * 90 - 4 * 12.5, 1e-3);
near('round dot', area(O.strokeOutline(G.parseD('M5 5h0'), { w: 10, cap: 'round' })), Math.PI * 25, 0.05);
check('a mitre limit cuts sharp corners', G.subsBox(O.strokeOutline(G.parseD('M0 0L100 5L0 10'), { w: 4, join: 'miter', miter: 4 })).x1 < 103);
check('a ring has a hole', O.strokeOutline(G.parseD('M-50 0A50 50 0 1 1 50 0A50 50 0 1 1 -50 0Z'), { w: 10 }).length === 2);

// dashes
const d = O.dashSubs(line, [10, 5], 0);
check('dash count', d.length === 7, d.length);
near('dash length', d.reduce(function (a, s) { return a + G.subLength(s); }, 0), 70, 1e-3);
const dc = O.dashSubs(G.parseD('M0 0H30V30H0Z'), [20, 10], 10);
near('dashes around a corner', dc.reduce(function (a, s) { return a + G.subLength(s); }, 0), 80, 1e-3);
check('the first and last dash of a closed path join', dc.length === 4, dc.length);
check('dots', O.dashSubs(line, [0, 20], 0).length >= 5);

// a round stroke covers exactly the points closer than half its width
const rnd = random(3);
for (let k = 0; k < 60; k++) {
    let dd = 'M' + rnd() * 100 + ' ' + rnd() * 100;
    for (let i = 0; i < 1 + rnd() * 4; i++) {
        dd += k % 3 === 0 ? 'L' + rnd() * 100 + ' ' + rnd() * 100 : 'C' + Array.from({ length: 6 }, function () { return (rnd() * 100).toFixed(2); }).join(' ');
    }
    const subs = G.parseD(dd + (k % 4 === 1 ? 'Z' : '')), w = 3 + rnd() * 14;
    const out = O.strokeOutline(subs, { w: w, cap: 'round', join: 'round' });
    let bad = 0;
    for (let i = 0; i < 600; i++) {
        const x = rnd() * 130 - 15, y = rnd() * 130 - 15, n = G.nearestOnSubs(subs, x, y).d;
        if (Math.abs(n - w / 2) < 0.12) { continue; }
        if (G.insideSubs(out, 'nonzero', x, y) !== n < w / 2) { bad++; }
    }
    check('round stroke ' + k, bad === 0, bad + ' of ' + dd);
}

// offset paths
near('grown square', area(O.offsetPath(G.parseD('M0 0H100V100H0Z'), 'nonzero', 10, 'miter', 4)), 14400, 1e-3);
near('shrunk square', area(O.offsetPath(G.parseD('M0 0H100V100H0Z'), 'nonzero', -10, 'miter', 4)), 6400, 1e-3);
check('shrunk away', O.offsetPath(G.parseD('M0 0H10V10H0Z'), 'nonzero', -6, 'miter', 4).length === 0);

// widths that change, nibs, arrowheads
const lens = O.strokeOutline(line, { w: 20, cap: 'butt', profile: 'lens' });
near('lens profile area', area(lens), 2 / Math.PI * 2000, 12);
const nib = O.strokeOutline(line, { w: 20, nib: { angle: 0, round: 10 } });
near('a flat nib draws thin along itself', area(nib), 200 + Math.PI * 10, 12);
const own = O.strokeOutline(line, { w: 10, cap: 'butt', profile: [{ u: 0, w: 1 }, { u: 1, w: 1 }] });
near('even custom widths', area(own), 1000, 5);
const ar = O.arrowed(line, 5, 'none', 'triangle', 100);
check('an arrow shortens the line', Math.abs(G.subLength(ar.line[0]) - 82.5) < 1e-6 && ar.heads.length === 1);
near('its tip stays put', G.subsBox(ar.heads).x1, 100, 1e-9);

done('strokes and offsets');
