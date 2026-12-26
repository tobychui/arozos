import { check, near, done } from './check.mjs';
import * as G from '../js/core/geom.js';
import * as M from '../js/core/model.js';
import * as S from '../js/core/shapes.js';
import { readSvg, cleanMarkup } from '../js/io/svgin.js';
import { writeSvg } from '../js/io/svgout.js';
import { solid } from '../js/core/color.js';
import { newEffect } from '../js/core/fx.js';

const wrap = function (body, attrs) { return '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ' + (attrs || 'width="100" height="100"') + '>' + body + '</svg>'; };
const first = function (r) { return r.doc.root.children[0].children[0]; };
const sorted = function (v) {
    if (Array.isArray(v)) { return v.map(sorted); }
    if (v && typeof v === 'object') { const o = {}; Object.keys(v).sort().forEach(function (k) { o[k] = sorted(v[k]); }); return o; }
    return v;
};
const strip = function (n) {
    return JSON.parse(JSON.stringify(M.snapshot(n), function (k, v) { return k === 'id' ? undefined : typeof v === 'number' ? Math.round(v * 100) / 100 : v; }));
};

/* ----- reading files of other programs ----- */

let r = readSvg(wrap('<rect x="10" y="20" width="30" height="40" fill="red" stroke="#00f" stroke-width="2"/>'));
let n = first(r);
check('a rectangle', n.type === 'path' && G.subsBox(n.subs).x1 === 40 && n.fill.c === '#ff0000' && n.sw === 2);
r = readSvg(wrap('<g transform="translate(10 0) scale(2)"><circle cx="5" cy="5" r="5" fill="none" stroke="black"/></g>'));
n = first(r);
check('transforms are applied', Math.abs(G.subsBox(n.subs).x1 - 30) < 1e-6 && n.sw === 2 && n.fill === null, JSON.stringify(G.subsBox(n.subs)));
r = readSvg(wrap('<style>.a{fill:#0f0} g .b{stroke:rgb(10,20,30)} #c{fill:blue !important}</style><g><path class="a b" d="M0 0h5v5z"/></g><path id="c" class="a" style="fill:red" d="M0 0h5v5z"/>'));
const l0 = r.doc.root.children[0].children;
check('style sheets', l0[0].fill.c === '#00ff00' && l0[0].stroke.c === '#0a141e' && l0[1].fill.c === '#0000ff');
r = readSvg(wrap('<defs><linearGradient id="a"><stop offset="0" stop-color="red"/><stop offset="100%" stop-color="blue" stop-opacity=".5"/></linearGradient><linearGradient id="b" xlink:href="#a" x1="0" y1="0" x2="0" y2="1"/></defs><rect width="50" height="80" fill="url(#b)"/>'));
n = first(r);
check('gradients follow links', n.fill.t === 'lin' && n.fill.stops.length === 2 && n.fill.stops[1].a === 0.5);
const e = G.apply(n.fill.m, 1, 0);
check('gradient geometry', Math.abs(e.x) < 1e-6 && Math.abs(e.y - 80) < 1e-6, JSON.stringify(e));
r = readSvg(wrap('<defs><path id="p" d="M0 0h10v10z"/></defs><use xlink:href="#p" x="20" y="5" fill="lime"/>'));
check('use', G.subsBox(first(r).subs).x0 === 20 && first(r).fill.c === '#00ff00');
r = readSvg(wrap('<symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10"/></symbol><use href="#s" width="50" height="50"/>'));
check('symbols scale', Math.abs(G.subsBox(first(r).subs).x1 - 50) < 1e-6);
r = readSvg(wrap('<use id="u" href="#u"/><g id="q"><use href="#q"/></g>'));
check('references to themselves end', r.doc.root.children.length === 1);
r = readSvg(wrap('<defs><clipPath id="c"><circle cx="10" cy="10" r="8"/></clipPath></defs><g clip-path="url(#c)" opacity=".5"><rect width="50" height="50"/><rect width="5" height="5"/></g>'));
n = r.doc.root.children[0].children[0];
check('clip paths', n && n.type === 'group' && n.clip === 1 && n.children.length === 3 && n.opacity === 0.5, n && n.type + n.children.length);
near('a clip group is as big as its clip', M.bounds(n).x1, 18, 1e-6);

// sizes
r = readSvg(wrap('<rect width="210" height="297"/>', 'width="210mm" height="297mm" viewBox="0 0 210 297"'));
near('millimetres keep their size', r.doc.artboards[0].w, 595.28, 0.01);
near('and so does the content', M.bounds(r.doc.root).x1, 595.28, 0.01);
check('units', r.doc.units === 'mm');
r = readSvg(wrap('<path d="M0 0h24v24z"/>', 'viewBox="0 0 24 24"'));
check('only a viewBox', r.doc.artboards[0].w === 24);
r = readSvg(wrap('<path d="M0 0h30v40z"/>', ' '));
check('no size at all', r.doc.artboards[0].w === 30 && r.doc.artboards[0].h === 40);

// layers
r = readSvg('<svg xmlns="http://www.w3.org/2000/svg" xmlns:k="urn:x" width="9" height="9"><g k:groupmode="layer" k:label="Back"><rect width="1" height="1"/></g><g k:groupmode="layer" k:label="Front" style="display:none"><rect width="1" height="1"/></g></svg>');
check('marked layers', r.doc.root.children.map(function (l) { return l.name + (l.hidden || ''); }).join() === 'Back,Front1');
r = readSvg(wrap('<g id="Layer_1"><rect width="1" height="1"/></g><g id="My_x20_Layer_2_"><rect width="1" height="1"/></g>'));
check('named groups are layers', r.doc.root.children.length === 2 && r.doc.root.children[1].name === 'My Layer', r.doc.root.children.map(function (l) { return l.name; }).join());

// text
r = readSvg(wrap('<text x="10" y="20" font-family="Arial, sans-serif" font-size="12" font-weight="bold" text-anchor="middle" fill="#123456">Hello <tspan fill="red">world</tspan></text>'));
n = first(r);
check('text', n.type === 'text' && n.runs.map(function (q) { return q.t; }).join('') === 'Hello world' && n.style.weight === 700 && n.align === 'center' && n.runs[1].s.fill.c === '#ff0000', JSON.stringify(n.runs));
r = readSvg(wrap('<text font-size="10"><tspan x="0" y="10">one</tspan><tspan x="0" dy="12">two</tspan><tspan x="0" dy="12">three</tspan></text>'));
n = first(r);
check('lines become one text', n.type === 'text' && n.runs.map(function (q) { return q.t; }).join('') === 'one\ntwo\nthree' && n.style.lead === 12, JSON.stringify(n.runs));
r = readSvg(wrap('<path id="w" d="M0 50h100"/><text><textPath href="#w" startOffset="50%">on a path</textPath></text>'));
n = r.doc.root.children[0].children[1];
check('text on a path', n.kind === 'path' && n.off === 50);

// markers become shapes
r = readSvg(wrap('<marker id="m" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z"/></marker><path d="M0 50H80" stroke="black" stroke-width="2" marker-end="url(#m)"/>'));
n = r.doc.root.children[0].children;
const mk = M.bounds(r.doc.root, false);
check('markers', Math.abs(mk.x1 - 80) < 1e-6 && Math.abs(mk.y1 - 56) < 1e-6, JSON.stringify(mk));

/* ----- files that mean harm ----- */

const evil = readSvg(wrap('<script>alert(1)</script><rect width="9" height="9" onclick="alert(1)" fill="url(javascript:x)"/>' +
    '<mask id="k"><rect width="9" height="9" fill="white" onload="x()"/></mask><g mask="url(#k)" onmouseover="x()"><rect width="5" height="5" style="fill:red;background:url(http://a/b)"/>' +
    '<foreignObject><body onload="x()"/></foreignObject><image href="http://evil/x.png" width="4" height="4"/><a href="javascript:x()"><rect width="1" height="1"/></a><animate attributeName="href" to="javascript:x"/></g>'));
const out = writeSvg(evil.doc);
check('nothing active survives', !/script|onclick|onload|onmouseover|javascript|http:\/\/(a|evil)\/|foreignObject|animate/i.test(out), (out.match(/.{30}(script|onclick|onload|onmouseover|javascript|foreignObject|animate).{30}/i) || [''])[0]);
check('the masked group was kept', evil.doc.root.children[0].children.some(function (q) { return q.type === 'raw'; }));
check('raw markup is rebuilt', cleanMarkup('<g onclick="1"><iframe src="x"/><path d="M0 0" href="javascript:1" fill="url(http://x)"/></g>').replace(/\s*\n\s*/g, '') === '<g><path d="M0 0"/></g>', cleanMarkup('<g onclick="1"><iframe src="x"/><path d="M0 0" href="javascript:1" fill="url(http://x)"/></g>'));
let threw = false;
try { readSvg('<!DOCTYPE svg [<!ENTITY a "' + 'x'.repeat(1000) + '"><!ENTITY b "' + '&a;'.repeat(50) + '"><!ENTITY c "' + '&b;'.repeat(50) + '">]><svg xmlns="http://www.w3.org/2000/svg"><text>&c;</text></svg>'); } catch (x) { threw = true; }
check('entity bombs are refused', threw);
const q = readSvg('<!DOCTYPE svg [<!ENTITY ns_svg "http://www.w3.org/2000/svg">]><svg xmlns="&ns_svg;" width="5" height="5"><rect width="5" height="5"/></svg>');
check('entities work', q.doc.root.children[0].children.length === 1);

/* ----- our own files come back the same ----- */

const doc = M.newDoc({ width: 400, height: 300, count: 2, units: 'mm' });
const lay = doc.root.children[0];
lay.name = 'Art & "work"';
const add = function (type, props, to) { return M.insert(to || lay, M.make(doc, type, props)); };
add('path', { subs: S.rect(10, 10, 50, 30), fill: solid('#336699'), stroke: solid('#000000', 0.5), sw: 3, dash: [4, 2], cap: 'round', name: 'Box one' });
add('path', { subs: S.ellipse(100, 50, 30, 20), fill: { t: 'rad', stops: [{ o: 0, c: '#ffffff', a: 1 }, { o: 1, c: '#ff0000', a: 0.2 }], m: [30, 5, -4, 20, 100, 50], fx: 0.2, fy: 0.1 }, stroke: null });
add('path', { subs: S.star(200, 100, 40, 20, 5), rule: 'evenodd', fill: null, stroke: solid('#112233'), sw: 5, sal: 'i', join: 'round' });
add('path', { subs: G.parseD('M10 200C50 100 90 250 130 200'), fill: null, stroke: solid('#ff8800'), sw: 4, arrE: 'triangle', arrK: 80 });
add('path', { subs: G.parseD('M10 250H200'), fill: null, stroke: solid('#ff8800'), sw: 14, prof: 'lens' });
add('path', { subs: S.rect(210, 200, 50, 50), fill: solid('#00ff00'), stroke: null, fx: [newEffect('roughen'), newEffect('shadow')], opacity: 0.7, blend: 'multiply' });
add('text', { kind: 'point', m: G.mul(G.translate(50, 280), G.rotateAt(10, 0, 0)), align: 'center', style: { font: 'Georgia', size: 18, weight: 700 }, fill: solid('#000000'), stroke: null, runs: [{ t: 'Two <lines> & ' }, { t: 'more\nhere', s: { italic: 1, fill: solid('#ff0000') } }] });
add('text', { kind: 'area', m: [1, 0, 0, 1, 300, 20], w: 90, h: 100, align: 'justify', style: { font: 'Arial', size: 12, weight: 400 }, fill: solid('#000000'), stroke: null, runs: [{ t: 'some words that have to wrap in the box' }] });
const g = add('group', { children: [M.make(doc, 'path', { subs: S.rect(300, 200, 80, 80), fill: solid('#aaaaaa'), stroke: null }), M.make(doc, 'path', { subs: S.ellipse(340, 240, 30, 30), fill: null, stroke: null })], clip: 1, name: 'Clipped', fx: [newEffect('blur')] });
add('image', { href: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', w: 1, h: 1, m: [40, 0, 0, 40, 5, 5], locked: 1 });
const top = M.addLayer(doc, 'Hidden');
top.hidden = 1;
M.touch(top);
add('path', { subs: S.rect(0, 0, 9, 9), fill: solid('#000000'), stroke: null }, top);
doc.guides.push({ v: 1, at: 33 });
M.transform(g, G.IDENT);

const text1 = writeSvg(doc), back = readSvg(text1);
check('it is recognised as our own', back.native);
const A = strip(doc.root), B = strip(back.doc.root);
A.children.forEach(function (l, i) {
    l.children.forEach(function (c, k) {
        const d = B.children[i] && B.children[i].children[k];
        // outlines may start at another corner after a <rect>, so compare boxes there
        const norm = function (o) {
            if (!o) { return o; }
            const p = Object.assign({}, o);
            if (p.subs) { p.subs = G.subsBox(p.subs); Object.keys(p.subs).forEach(function (z) { p.subs[z] = Math.round(p.subs[z]); }); }
            if (p.fill && p.fill.m) { p.fill = Object.assign({}, p.fill, { m: p.fill.m.map(Math.round) }); }
            if (p.children) { p.children = p.children.map(norm); }
            Object.keys(p).forEach(function (z) { if (p[z] === undefined || (z === 'rule' && p[z] === 'nonzero')) { delete p[z]; } });
            return Object.keys(p).sort().map(function (z) { return z + '=' + JSON.stringify(sorted(p[z])); }).join('\n');
        };
        check('round trip of object ' + k + ' (' + c.type + ')', norm(c) === norm(d), '\n' + norm(c) + '\n--\n' + norm(d));
    });
});
check('layers', back.doc.root.children.map(function (l) { return l.name + '/' + l.color + '/' + (l.hidden || 0); }).join() === doc.root.children.map(function (l) { return l.name + '/' + l.color + '/' + (l.hidden || 0); }).join());
check('artboards, units, guides', back.doc.artboards.length === 2 && back.doc.units === 'mm' && back.doc.guides[0].at === 33);
const firstDiff = function (p, q) {
    let i = 0;
    while (i < p.length && p[i] === q[i]) { i++; }
    return p.slice(Math.max(0, i - 60), i + 80) + '  /  ' + q.slice(Math.max(0, i - 60), i + 80);
};
const text2 = writeSvg(back.doc), a1 = text1.split('\n'), a2 = text2.split('\n'), df = a1.findIndex(function (l, i) { return l !== a2[i]; });
check('a second save writes the same file', text2 === text1, df < 0 ? 'length' : firstDiff(a1[df], String(a2[df])));

// another program recoloured the arrow: its version counts, not our notes
const changed = readSvg(text1.replace(/(vs:data="[^"]*arrE[^"]*"[^>]*>)([\s\S]*?)#ff8800/, '$1$2#00ff88'));
const arrow = changed.doc.root.children[0].children[3];
check('changed drawings win over the kept data', arrow.type === 'group' && JSON.stringify(M.snapshot(arrow)).indexOf('#00ff88') > 0, arrow.type);
check('a plain export has no private data', !/vs:/.test(writeSvg(doc, { native: false })));
check('exporting one artboard', /viewBox="420 0 400 300"/.test(writeSvg(doc, { native: false, artboard: 1 })), writeSvg(doc, { native: false, artboard: 1 }).slice(0, 300));

done('SVG files');
