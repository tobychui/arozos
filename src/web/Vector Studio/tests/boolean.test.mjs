import { check, near, done, random } from './check.mjs';
import * as G from '../js/core/geom.js';
import * as B from '../js/core/boolean.js';

const rect = function (x, y, w, h) { return { subs: G.parseD('M' + x + ' ' + y + 'h' + w + 'v' + h + 'h' + -w + 'z') }; };
const circle = function (x, y, r) { return { subs: G.parseD('M' + (x - r) + ' ' + y + 'a' + r + ' ' + r + ' 0 1 1 ' + 2 * r + ' 0a' + r + ' ' + r + ' 0 1 1 ' + -2 * r + ' 0z') }; };
const area = function (subs) { return subs.reduce(function (a, s) { return a + G.subArea(s); }, 0); };

// shapes sharing edges, corners and whole outlines
near('side by side', area(B.unite([rect(0, 0, 10, 10), rect(10, 0, 10, 10)])), 200, 1e-6);
check('side by side is one box', B.unite([rect(0, 0, 10, 10), rect(10, 0, 10, 10)])[0].pts.length === 4);
near('partly shared edge', area(B.unite([rect(0, 0, 10, 10), rect(10, 3, 10, 4)])), 140, 1e-6);
check('touching corners stay apart', B.unite([rect(0, 0, 10, 10), rect(10, 10, 10, 10)]).length === 2);
near('same shape twice', area(B.unite([circle(0, 0, 9), circle(0, 0, 9)])), Math.PI * 81, 0.1);
check('a shape minus itself', B.subtract([circle(0, 0, 9), circle(0, 0, 9)]).length === 0);
const ring = B.subtract([rect(0, 0, 30, 30), rect(10, 10, 10, 10)]);
check('a hole', ring.length === 2 && Math.abs(area(ring) - 800) < 1e-6);
near('nothing shared', area(B.intersect([rect(0, 0, 5, 5), rect(9, 9, 5, 5)])), 0, 1e-9);
near('exclude', area(B.exclude([rect(0, 0, 10, 10), rect(5, 0, 10, 10)])), 100, 1e-6);
const star = { subs: G.parseD('M50 0L79 90L2 35L98 35L21 90Z') };
const solid = B.simplifyRegion(star.subs, 'nonzero');
check('a crossing star becomes one outline', solid.length === 1 && solid[0].pts.length === 10, solid.length + '/' + (solid[0] && solid[0].pts.length));
check('even odd leaves its middle out', Math.abs(area(B.simplifyRegion(star.subs, 'evenodd'))) < Math.abs(area(solid)));
const venn = B.faces([circle(0, 0, 10), circle(12, 0, 10), circle(6, 10, 10)]);
check('three circles make seven faces', venn.length === 7, venn.length);
near('faces add up', venn.reduce(function (a, f) { return a + area(f.subs); }, 0), area(B.unite([circle(0, 0, 10), circle(12, 0, 10), circle(6, 10, 10)])), 0.01);
check('curves stay curves', B.unite([circle(0, 0, 10), circle(12, 0, 10)])[0].pts.length <= 8, B.unite([circle(0, 0, 10), circle(12, 0, 10)])[0].pts.length);

// random shapes against counting points on a grid
const rnd = random(20);
function blob(cx, cy, r, n) {
    const p = [];
    for (let i = 0; i < n; i++) {
        const a = i / n * 2 * Math.PI, q = r * (0.45 + rnd() * 0.75);
        p.push([cx + q * Math.cos(a), cy + q * Math.sin(a), (rnd() - 0.5) * r * 0.9, (rnd() - 0.5) * r * 0.9]);
    }
    return { closed: true, pts: p.map(function (v) { return G.pt(v[0], v[1], v[0] - v[2], v[1] - v[3], v[0] + v[2], v[1] + v[3], 1); }) };
}
function snapped() {
    const p = [];
    for (let i = 0; i < 5 + rnd() * 4; i++) { p.push({ x: Math.round(rnd() * 8) * 10 + 10, y: Math.round(rnd() * 8) * 10 + 10 }); }
    return G.polySub(p, true);
}
const N = 46;
let worst = 0;
for (let k = 0; k < 260; k++) {
    const make = k % 2 ? function () { return { subs: [snapped()], rule: k % 4 === 1 ? 'evenodd' : 'nonzero' }; }
        : function () { return { subs: [blob(30 + rnd() * 40, 30 + rnd() * 40, 34, 3 + Math.floor(rnd() * 6))] }; };
    const a = make(), b = make();
    const res = [B.unite([a, b]), B.intersect([a, b]), B.subtract([a, b]), B.exclude([a, b])];
    const bad = [0, 0, 0, 0];
    for (let i = 0; i < N; i++) {
        for (let j = 0; j < N; j++) {
            const x = 100 * (i + 0.503) / N, y = 100 * (j + 0.4813) / N;
            const ia = G.insideSubs(a.subs, a.rule, x, y), ib = G.insideSubs(b.subs, b.rule, x, y);
            const want = [ia || ib, ia && ib, ia && !ib, ia !== ib];
            for (let q = 0; q < 4; q++) { if (G.insideSubs(res[q], 'nonzero', x, y) !== want[q]) { bad[q]++; } }
        }
    }
    const m = Math.max.apply(null, bad);
    worst = Math.max(worst, m);
    check('random pair ' + k, m <= 1, bad.join(','));
}

done('combining shapes');
