import { check, near, done, random } from './check.mjs';
import * as G from '../js/core/geom.js';

// path data in, path data out
const same = [
    ['M0 0H10V10H0Z', 'M0 0H10V10H0Z'],
    ['m5 5 l10 0 0 10 z', 'M5 5H15V15Z'],
    ['M0,0C1,1,2,1,3,0S5-1,6,0', 'M0 0C1 1 2 1 3 0C4 -1 5 -1 6 0'],
    ['M10-5.5.5', null],
    ['M0 0L10 0L10 10M20 20L30 30', 'M0 0H10V10M20 20L30 30']
];
same.forEach(function (c) { if (c[1]) { check('path data ' + c[0], G.toD(G.parseD(c[0])) === c[1], G.toD(G.parseD(c[0]))); } });
check('packed arc flags', G.parseD('M0 0a5 5 0 0110 0').length === 1 && Math.abs(G.subsBox(G.parseD('M0 0a5 5 0 0110 0')).x1 - 10) < 1e-6);
near('half circle by arc', Math.abs(G.subArea(G.parseD('M0 0A10 10 0 0 1 20 0Z')[0])), Math.PI * 50, 0.05);
near('quadratic area', Math.abs(G.subArea(G.parseD('M0 0Q5 10 10 0Z')[0])), 100 / 3, 1e-6);
check('relative move after close', G.toD(G.parseD('M10 10h5v5zm20 0h5')) === 'M10 10H15V15ZM30 10H35', G.toD(G.parseD('M10 10h5v5zm20 0h5')));
check('a lone dot keeps its place', G.parseD('M5 6h0')[0].pts.length === 1);

// matrices
const m = G.mul(G.rotateAt(30, 5, 6), G.scaleAt(2, 3, 1, 1)), b = G.mul(m, G.inv(m));
check('inverse', G.isIdent(b));
const c = G.apply(G.rotateAt(90, 10, 10), 20, 10);
check('rotation turns clockwise on screen', Math.hypot(c.x - 10, c.y - 20) < 1e-9);
const r = G.apply(G.reflectAt(90, 10, 0), 13, 4);
check('reflection across a vertical axis', Math.hypot(r.x - 7, r.y - 4) < 1e-9);

// segments
const rnd = random(7);
for (let i = 0; i < 200; i++) {
    const s = Array.from({ length: 8 }, function () { return rnd() * 100; });
    const t = 0.1 + rnd() * 0.8, h = G.splitSeg(s, t);
    const p = G.segPoint(h[0], 0.5), q = G.segPoint(s, t / 2);
    check('split keeps the curve', Math.hypot(p.x - q.x, p.y - q.y) < 1e-9);
    near('length adds up', G.segLength(h[0]) + G.segLength(h[1]), G.segLength(s), 0.01);
    const e = G.segPoint(s, t), n = G.nearestOnSeg(s, e.x, e.y);
    check('nearest point', n.d < 1e-3, n.d);
    const l = G.segLength(s, 0, t);
    near('length up to a parameter', G.segLength(s, 0, G.tAtLength(s, l)), l, 0.001);
    const bx = G.segBox(s);
    check('box holds the curve', G.inBox(bx, e.x, e.y, 1e-9));
}

// anchors
const sq = G.parseD('M0 0C10 -10 20 -10 30 0C40 10 30 30 0 30Z')[0], a0 = G.subArea(sq);
const cp = G.cloneSubs([sq])[0];
G.insertAnchor(cp, 1, 0.3);
check('adding an anchor', cp.pts.length === 4 && Math.abs(G.subArea(cp) - a0) < 1e-9);
G.removeAnchor(cp, 2);
check('removing it again', cp.pts.length === 3 && Math.abs(G.subArea(cp) - a0) < 4, G.subArea(cp) - a0);

// fitting
const circle = [];
for (let i = 0; i < 90; i++) { circle.push({ x: 50 + 40 * Math.cos(i * Math.PI / 45), y: 50 + 40 * Math.sin(i * Math.PI / 45) }); }
const f = G.fitSub(circle, 0.1, { closed: true });
check('a circle fits few anchors', f.closed && f.pts.length <= 9, f.pts.length);
near('fitted circle area', Math.abs(G.subArea(f)), Math.PI * 1600, 12);
const box = [];
for (let i = 0; i <= 20; i++) { box.push({ x: i, y: 0 }); }
for (let i = 1; i <= 20; i++) { box.push({ x: 20, y: i }); }
for (let i = 19; i >= 0; i--) { box.push({ x: i, y: 20 }); }
for (let i = 19; i > 0; i--) { box.push({ x: 0, y: i }); }
const fb = G.fitSub(box, 0.2, { closed: true });
check('a square keeps four corners', fb.pts.length === 4 && !fb.pts.some(G.hasOut), JSON.stringify(fb.pts.length));

done('geometry');
