/*
    Picking a shaded sketch area while Extrude (Revolve, Sweep, Loft) is
    open: where areas of two sketches lie over each other, the smallest one
    under the pointer is picked, not the nearest (js/regionpick.js).
    Run with: node tests/run.mjs regionpick
*/
import { pickRegion, trianglesArea } from '../js/regionpick.js';

let failed = 0;
const a = (c, m, x) => { if (!c) { failed++; console.log('FAIL', m, x === undefined ? '' : JSON.stringify(x)); } };
const near = (x, y, t) => Math.abs(x - y) < (t || 1e-9);

// A w x h rectangle at height z as two triangles
const rect = (w, h, z) => new Float32Array([0, 0, z, w, 0, z, w, h, z, 0, 0, z, w, h, z, 0, h, z]);

a(near(trianglesArea(rect(100, 40, 2)), 4000), 'a 100 x 40 rectangle has an area of 4000', trianglesArea(rect(100, 40, 2)));
a(near(trianglesArea(new Float32Array([0, 0, 0, 3, 0, 0, 0, 0, 4])), 6), 'a 3-4-5 triangle standing up has an area of 6');
a(trianglesArea(new Float32Array([])) === 0, 'no triangles: no area');

// The plate's outline (region 0, 4000) and two halves of a window drawn on
// it (regions 1 and 2, 400 each)
const areas = [4000, 400, 400];
a(pickRegion([0, 1], areas) === 1, 'the outline in front: the window half under the pointer is picked');
a(pickRegion([1, 0], areas) === 1, 'the window half in front: still the window half');
a(pickRegion([0, 0, 2], areas) === 2, 'a region hit twice counts once');
a(pickRegion([0], areas) === 0, 'outside the window only the outline is under the pointer');
a(pickRegion([], areas) === -1, 'nothing under the pointer: no pick');
a(pickRegion([1, 2], areas) === 1, 'two areas the same size: the nearest');
a(pickRegion([2, 1], [4000, 400, 400 * (1 + 1e-9)]) === 2, 'a rounding apart counts as the same size: the nearest');
a(pickRegion([0, 1], [4000, undefined, 400]) === 0, 'an area of unknown size loses to one of known size');
a(pickRegion([1], [4000, undefined]) === 1, 'and is still picked when it is the only one');

console.log(failed ? failed + ' check(s) FAILED' : 'regionpick: all checks passed');
process.exitCode = failed ? 1 : 0;
