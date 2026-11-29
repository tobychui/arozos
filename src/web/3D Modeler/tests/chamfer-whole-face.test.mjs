/*
    A chamfer exactly as wide as a face next to its edge takes that face away
    (10 mm on the end of a 10 mm plate). OpenCascade's chamfer builder refuses
    it while 9.99 builds, so the kernel cuts it as a wedge instead (cutChamfer
    in kernel/occt.js). Run with: node tests/run.mjs chamfer-whole
*/
import init from '../lib/occt/replicad_single.js';
import { createRebuilder } from '../js/kernel/rebuild.js';
import * as kernel from '../js/kernel/occt.js';

const oc = await init();
let failed = 0;
const a = (c, m, x) => { if (!c) { failed++; console.log('FAIL', m, x === undefined ? '' : JSON.stringify(x)); } };
const near = (x, y, t) => Math.abs(x - y) < (t || 1e-3);
const ref = e => ({ body: 0, mid: e.mid, length: e.length });

function rect(id, x0, y0, x1, y1) {
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const g = [];
    pts.forEach((p, i) => g.push({ id: id + 'p' + i, type: 'point', x: p[0], y: p[1] }));
    pts.forEach((p, i) => g.push({ id: id + 'l' + i, type: 'line', p1: id + 'p' + i, p2: id + 'p' + ((i + 1) % 4) }));
    return { id: id, type: 'sketch', name: id, plane: { ref: 'origin:xy' }, geometry: g, constraints: [] };
}
function extrude(id, sketch, at, height) {
    return { id: id, type: 'extrude', name: id, sketch: sketch, regions: [at], operation: 'join', extent: { type: 'distance', value: height, direction: 'positive' } };
}
// Rebuild `doc` with a chamfer on the edges `pick` chooses: { status, message, body }
function chamfered(doc, pick, extra) {
    const body = createRebuilder(oc).rebuild(doc).bodies[0];
    const edges = body.edges.filter(pick);
    const withChamfer = JSON.parse(JSON.stringify(doc));
    withChamfer.features.push(Object.assign({ id: 'c', type: 'chamfer', name: 'Chamfer1', edges: edges.map(ref) }, extra));
    const out = createRebuilder(oc).rebuild(withChamfer);
    return { edges: edges.length, status: out.features.c.status, message: out.features.c.message, body: out.bodies[0], before: body };
}

// A plate 10 wide, 40 deep and 40 tall: its top face is 10 wide
const plate = { features: [rect('s', 0, 0, 10, 40), extrude('e', 's', [5, 20], 40)] };
const topRight = e => e.curve && e.curve.type === 'line' && near(e.mid[0], 10) && near(e.mid[2], 40) && near(e.length, 40);

let r = chamfered(plate, topRight, { distance: 9.99 });
a(r.edges === 1 && r.status === 'ok' && near(r.body.volume, 16000 - 0.5 * 9.99 * 9.99 * 40), 'a chamfer a hair narrower than the face builds as before', r);
a(r.body && r.body.faces.length === 7, 'and leaves a sliver of the top face', r.body && r.body.faces.length);

r = chamfered(plate, topRight, { distance: 10 });
a(r.status === 'ok', 'a 10 chamfer on the edge of a 10 wide face builds', r.message);
a(r.body && near(r.body.volume, 16000 - 0.5 * 10 * 10 * 40), 'it takes off half of 10 x 10 x 40', r.body && r.body.volume);
a(r.body && r.body.faces.length === 6, 'the top face is gone: four sides, bottom and the bevel', r.body && r.body.faces.length);
const bevel = r.body && r.body.faces.find(f => f.type === 'plane' && near(f.normal[0], Math.SQRT1_2) && near(f.normal[2], Math.SQRT1_2));
a(bevel && near(bevel.area, 40 * 10 * Math.SQRT2, 1e-6), 'the bevel runs from the far edge of the top to 10 down the side', bevel && bevel.area);

r = chamfered(plate, topRight, { distance: 12 });
a(r.status !== 'ok', 'a chamfer wider than the face is still refused', r.status);
a(r.body && near(r.body.volume, 16000), 'and the body is left alone', r.body && r.body.volume);

// Two distances and distance + angle measure `distance` on the top face
// (the first of the two faces by position) and also take it away
r = chamfered(plate, topRight, { distance: 10, mode: 'two', distance2: 5 });
a(r.status === 'ok' && near(r.body.volume, 16000 - 0.5 * 10 * 5 * 40), 'two distances: 10 across the top, 5 down the side', r);
r = chamfered(plate, topRight, { distance: 10, mode: 'angle', angle: 30 });
a(r.status === 'ok' && near(r.body.volume, 16000 - 0.5 * 10 * 10 * Math.tan(Math.PI / 6) * 40), 'distance and angle: 10 across the top at 30 degrees', r);

// Both top edges at 5 meet in a ridge
r = chamfered(plate, e => e.curve && e.curve.type === 'line' && near(e.mid[2], 40) && near(e.length, 40), { distance: 5 });
a(r.edges === 2 && r.status === 'ok' && near(r.body.volume, 16000 - 2 * 0.5 * 5 * 5 * 40), 'two chamfers of half the width meet in a ridge', r);
a(r.body && r.body.faces.length === 7, 'the ridge: four sides, bottom and two bevels', r.body && r.body.faces.length);

// The end of a 10 thick plate, as reported: a 40 x 40 base 10 thick with a
// 40 tall wall on one side; the end face of the base is 10 tall
const L = { features: [rect('s', 0, 0, 40, 40), extrude('e', 's', [20, 20], 10), rect('t', 0, 0, 40, 10), extrude('f', 't', [20, 5], 40)] };
const baseEnd = e => e.curve && e.curve.type === 'line' && near(e.mid[1], 40) && near(e.mid[2], 10) && near(e.length, 40);
r = chamfered(L, baseEnd, { distance: 10 });
a(r.status === 'ok' && near(r.body.volume, r.before.volume - 0.5 * 10 * 10 * 40), 'a 10 chamfer takes the 10 tall end of the base away', r);
a(r.body && r.body.faces.length === r.before.faces.length, 'as many faces: the end face became the bevel, no sliver is left', [r.before.faces.length, r.body && r.body.faces.length]);

// A rib 10 wide standing on a plate: its vertical end edge runs into the
// plate, so the wedge must stop at the plate rather than bite into it. Here
// the builder says done but leaves a broken sliver of the rib's end face.
const rib = { features: [rect('s', 0, 0, 40, 40), extrude('e', 's', [20, 20], 10), rect('t', 15, 0, 25, 40), extrude('f', 't', [20, 20], 40)] };
const ribEnd = e => e.curve && e.curve.type === 'line' && near(e.mid[0], 25) && near(e.mid[1], 40) && near(e.length, 30);
r = chamfered(rib, ribEnd, { distance: 10 });
a(r.status === 'ok', 'a 10 chamfer on the end edge of a 10 wide rib builds', r.message);
a(r.body && near(r.body.volume, r.before.volume - 0.5 * 10 * 10 * 30), 'only the rib loses material, the plate is untouched', r.body && [r.before.volume, r.body.volume]);

// All four top edges of a 10 x 10 column at 5: the bevels meet in a point
const column = { features: [rect('s', 0, 0, 10, 10), extrude('e', 's', [5, 5], 30)] };
r = chamfered(column, e => near(e.mid[2], 30), { distance: 5 });
a(r.edges === 4 && r.status === 'ok', 'four chamfers of half the width build', r.message);
a(r.body && near(r.body.volume, 3000 - (500 - 100 * 5 / 3)), 'the column ends in a pyramid 5 tall', r.body && r.body.volume);
a(r.body && r.body.faces.length === 9, 'four sides, bottom and four bevels', r.body && r.body.faces.length);

// The live preview marks the bevel as the new face
const rb = createRebuilder(oc);
const state = rb.shapesBefore(plate, null);
const block = rb.rebuild(plate).bodies[0];
const report = { fresh: [] };
const made = kernel.chamfer(oc, state.bodies, { edges: block.edges.filter(topRight).map(ref), distance: 10 }, report);
const described = kernel.describe(oc, made[0]);
const flags = report.fresh[0] || [];
a(flags.length === described.faces.length, 'one preview flag per face', [flags.length, described.faces.length]);
const fresh = described.faces.filter((f, i) => flags[i]);
a(fresh.length === 1 && near(fresh[0].normal[0], Math.SQRT1_2) && near(fresh[0].normal[2], Math.SQRT1_2), 'the preview marks only the bevel as new', fresh.map(f => f.normal));
made[0].delete();

console.log(failed ? failed + ' check(s) FAILED' : 'chamfer-whole-face: all checks passed');
process.exitCode = failed ? 1 : 0;
