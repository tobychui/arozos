/*
    Hovering a feature in the model browser outlines what it made in the
    model (js/featuremark.js, drawn by viewport.js setFeatureMark): the
    edges of the faces whose names say that feature made them.
    Run with: node tests/run.mjs featuremark
*/
import init from '../lib/occt/replicad_single.js';
import { createRebuilder } from '../js/kernel/rebuild.js';
import { featureFaces, featureEdgePoints } from '../js/featuremark.js';

const oc = await init();
let failed = 0;
const a = (c, m, x) => { if (!c) { failed++; console.log('FAIL', m, x === undefined ? '' : JSON.stringify(x)); } };
const near = (x, y, t) => Math.abs(x - y) < (t || 1e-3);

function rect(id, x0, y0, x1, y1, plane) {
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const g = [];
    pts.forEach((p, i) => g.push({ id: id + 'p' + i, type: 'point', x: p[0], y: p[1] }));
    pts.forEach((p, i) => g.push({ id: id + 'l' + i, type: 'line', p1: id + 'p' + i, p2: id + 'p' + ((i + 1) % 4) }));
    return { id: id, type: 'sketch', name: id, plane: plane || { ref: 'origin:xy' }, geometry: g, constraints: [] };
}
function extrude(id, sketch, at, height) {
    return { id: id, type: 'extrude', name: id, sketch: sketch, regions: [at], operation: 'join', extent: { type: 'distance', value: height, direction: 'positive' } };
}

// A 40 x 30 x 10 block ("e"), a 10 x 10 boss 5 tall on its top ("e2", an
// id that starts with the block's), and a chamfer on a bottom edge ("c")
const doc = { features: [
    rect('s', 0, 0, 40, 30), extrude('e', 's', [20, 15], 10),
    rect('s2', 15, 10, 25, 20, { ref: 'face', frame: { o: [0, 0, 10], x: [1, 0, 0], y: [0, 1, 0], n: [0, 0, 1] }, face: { normal: [0, 0, 1], point: [20, 15, 10] } }),
    extrude('e2', 's2', [20, 15], 5)
] };
let body = createRebuilder(oc).rebuild(doc).bodies[0];
const bottomFront = body.edges.find(e => near(e.mid[1], 0) && near(e.mid[2], 0) && near(e.length, 40));
a(!!bottomFront, 'found the bottom front edge');
doc.features.push({ id: 'c', type: 'chamfer', name: 'Chamfer1', edges: [{ body: 0, mid: bottomFront.mid, length: bottomFront.length }], distance: 2 });
const result = createRebuilder(oc).rebuild(doc);
a(result.features.c.status === 'ok', 'the chamfer builds', result.features.c);
body = result.bodies[0];
a(body.faces.every(f => typeof f.name === 'string'), 'every face has a name', body.faces.map(f => f.name));

const block = featureFaces(body, 'e');
const boss = featureFaces(body, 'e2');
const bevel = featureFaces(body, 'c');
a(block.length === 6, 'the block made six faces, still there though trimmed (top with a hole, front and bottom cut back)', block.map(i => body.faces[i].name));
a(boss.length === 5, 'the boss made its four sides and its top', boss.map(i => body.faces[i].name));
a(!boss.some(i => block.indexOf(i) >= 0), 'an id that starts with another id is not mixed up with it');
a(bevel.length === 1 && body.faces[bevel[0]].type === 'plane' && near(body.faces[bevel[0]].normal[1], -Math.SQRT1_2) && near(body.faces[bevel[0]].normal[2], -Math.SQRT1_2), 'the chamfer made the bevel', bevel.map(i => body.faces[i]));
a(featureFaces(body, 's').length === 0 && featureFaces(body, 'nothing').length === 0, 'a sketch or an unknown id made no face');
a(block.length + boss.length + bevel.length === body.faces.length, 'every face belongs to one of the three features', body.faces.length);

// The outline of the bevel: its four edges, each once, as point pairs
const points = featureEdgePoints(body, 'c');
a(points.length > 0 && points.length % 6 === 0, 'whole segments: two points of three numbers each', points.length);
let length = 0;
for (let i = 0; i < points.length; i += 6) {
    length += Math.hypot(points[i + 3] - points[i], points[i + 4] - points[i + 1], points[i + 5] - points[i + 2]);
}
a(near(length, 2 * 40 + 2 * 2 * Math.SQRT2, 1e-2), 'the outline runs round the bevel: 40 + 40 + two short ends', length);
const onBevel = points.every((v, i) => i % 3 !== 1 || v <= 2 + 1e-6);
a(onBevel, 'and stays on the bevel (y within 2 of the front)');

// The boss: its top and sides share edges; each is drawn once
const bossPoints = featureEdgePoints(body, 'e2');
let bossLength = 0;
for (let i = 0; i < bossPoints.length; i += 6) {
    bossLength += Math.hypot(bossPoints[i + 3] - bossPoints[i], bossPoints[i + 4] - bossPoints[i + 1], bossPoints[i + 5] - bossPoints[i + 2]);
}
a(near(bossLength, 4 * 10 + 4 * 10 + 4 * 5, 1e-2), 'the boss outline: top square, foot square and four upright edges, once each', bossLength);

a(featureEdgePoints(body, null).length === 0 && featureEdgePoints(null, 'c').length === 0, 'no feature or no body: nothing to draw');

console.log(failed ? failed + ' check(s) FAILED' : 'featuremark: all checks passed');
process.exitCode = failed ? 1 : 0;
