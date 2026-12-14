/*
    Roofora - render.js

    Draws a city: sky and distant skyline for the time of day, the floating
    concrete base, every building column back to front (walls, windows,
    ivy, soft shadows, railings, floors), the roof items, clutter, crops,
    residents and animals, then particles and weather. Also answers "what
    is under this point" for taps, and renders the small item pictures used
    by the build palette.
*/

import { Proj, Painter, TW, TH, ZS, mix, hexToRgb } from "./iso.js";
import { Batch, drawItem, drawJunk, drawNeighbourGreen, drawPerson, drawCat, drawHen, C } from "./models.js";
import { FLOOR_H, ITEMS, CROPS, FLOORS } from "./data.js";
import { W, H, idx, hourOf, dayOf } from "./city.js";
import { hash01 } from "./rng.js";

const F = FLOOR_H;

const SKY = [
    [0, "#18203b", "#2f3b66"],
    [4.6, "#1f274a", "#46497a"],
    [6, "#7882b8", "#f4b8a2"],
    [7.6, "#a6dde6", "#f6ead2"],
    [11, "#97e0d4", "#e0f6ee"],
    [16.2, "#a4dde0", "#f3ead4"],
    [18.6, "#7d7bb8", "#f4ab90"],
    [20, "#373b70", "#755d8c"],
    [21.6, "#1c2444", "#343e69"],
    [24, "#18203b", "#2f3b66"]
];

const LIGHT = [
    [0, [0.42, 0.47, 0.7]],
    [4.8, [0.45, 0.48, 0.7]],
    [6.4, [0.96, 0.84, 0.82]],
    [8, [1, 1, 1]],
    [16.5, [1, 0.99, 0.96]],
    [18.6, [1, 0.83, 0.76]],
    [20.2, [0.56, 0.55, 0.76]],
    [21.6, [0.42, 0.47, 0.7]],
    [24, [0.42, 0.47, 0.7]]
];

const WALL_PASTELS = ["#e7dccd", "#d8e2e8", "#e6d8d6", "#dce6d6", "#e8e2cf", "#dcd9e8"];

function lerpKeys(keys, h, fn) {
    for (let i = 0; i < keys.length - 1; i++) {
        const a = keys[i], b = keys[i + 1];
        if (h >= a[0] && h <= b[0]) {
            const t = (h - a[0]) / (b[0] - a[0] || 1);
            return fn(a, b, t);
        }
    }
    return fn(keys[0], keys[0], 0);
}

function pointIn(poly, x, y) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

export class Renderer {
    constructor(canvas) {
        this.canvas = canvas;
        this.ctx = canvas.getContext("2d");
        this.P = new Proj();
        this.pt = new Painter(this.ctx, this.P);
        this.batch = new Batch(this.pt);
        this.dpr = 1;
        this.particles = [];
        this.rain = [];
        this.leaves = [];
        this.geom = new Map();
        this.hits = [];
        this.quality = "high";
        this.orderCache = {};
        this.thumbs = new Map();
        this.clouds = [];
        for (let i = 0; i < 7; i++) {
            this.clouds.push({ x: hash01(i, 1), y: 0.08 + hash01(i, 2) * 0.32, s: 0.6 + hash01(i, 3) * 0.9, v: 0.004 + hash01(i, 4) * 0.006 });
        }
    }

    resize() {
        const r = this.canvas.getBoundingClientRect();
        this.dpr = Math.min(window.devicePixelRatio || 1, this.quality === "low" ? 1 : 2);
        this.canvas.width = Math.max(1, Math.round(r.width * this.dpr));
        this.canvas.height = Math.max(1, Math.round(r.height * this.dpr));
        this.P.cw = r.width;
        this.P.ch = r.height;
    }

    //Zoom and centre on your roofs
    fit(state, opts = {}) {
        const P = this.P;
        let sx = 0, sy = 0, sz = 0, n = 0;
        for (const b of state.buildings) {
            if (b.owned) {
                sx += b.x + b.w / 2;
                sy += b.y + b.d / 2;
                sz += b.h * F;
                n++;
            }
        }
        P.fx = n ? sx / n : W / 2;
        P.fy = n ? sy / n : H / 2;
        P.fz = n ? sz / n : 3;
        const span = (W + H) * (TW / 2);
        const full = Math.min(P.cw / (span + 40), P.ch / ((W + H) * (TH / 2) + 8 * F * ZS + 60));
        //Phones fit the whole block in their width, far too small to garden:
        //start closer in
        const near = P.cw < 600 ? 3.4 : 1.9;
        P.zoom = opts.full ? full : Math.max(full, Math.min(1.6, full * near));
        P.offY = P.ch < 640 ? -20 : 0;
    }

    order(rot) {
        if (this.orderCache[rot]) {
            return this.orderCache[rot];
        }
        const P = this.P;
        const saved = P.rot;
        P.rot = rot;
        const list = [];
        for (let Y = 0; Y < P.RH; Y++) {
            for (let X = 0; X < P.RW; X++) {
                const w = P.ir(X + 0.5, Y + 0.5);
                list.push({ X, Y, i: idx(Math.floor(w[0]), Math.floor(w[1])) });
            }
        }
        list.sort((a, b) => (a.X + a.Y) - (b.X + b.Y) || a.X - b.X);
        P.rot = saved;
        this.orderCache[rot] = list;
        return list;
    }

    //Height in world units of the roof at rotated cell (X, Y); 0 outside
    hRot(state, X, Y) {
        const P = this.P;
        if (X < 0 || Y < 0 || X >= P.RW || Y >= P.RH) {
            return 0;
        }
        const w = P.ir(X + 0.5, Y + 0.5);
        return state.cells[idx(Math.floor(w[0]), Math.floor(w[1]))].h * F;
    }

    cellRot(state, X, Y) {
        const P = this.P;
        if (X < 0 || Y < 0 || X >= P.RW || Y >= P.RH) {
            return null;
        }
        const w = P.ir(X + 0.5, Y + 0.5);
        return state.cells[idx(Math.floor(w[0]), Math.floor(w[1]))];
    }

    //Walking height with little ramps at the edges between roofs
    zAt(state, x, y) {
        const cx = Math.max(0, Math.min(W - 1, Math.floor(x)));
        const cy = Math.max(0, Math.min(H - 1, Math.floor(y)));
        const h0 = state.cells[idx(cx, cy)].h * F;
        const fx = x - cx, fy = y - cy;
        let z = h0;
        const nb = (dx, dy) => {
            const nx = cx + dx, ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) {
                return h0;
            }
            return state.cells[idx(nx, ny)].h * F;
        };
        if (fx > 0.84) z += (nb(1, 0) - h0) * ((fx - 0.84) / 0.32);
        else if (fx < 0.16) z += (nb(-1, 0) - h0) * ((0.16 - fx) / 0.32);
        if (fy > 0.84) z += (nb(0, 1) - h0) * ((fy - 0.84) / 0.32);
        else if (fy < 0.16) z += (nb(0, -1) - h0) * ((0.16 - fy) / 0.32);
        return z;
    }

    /* -------------------------------------------------------- sky */

    sky(state, h, gf, night) {
        const c = this.ctx;
        const P = this.P;
        let [top, bot] = lerpKeys(SKY, h, (a, b, t) => [mix(a[1], b[1], t), mix(a[2], b[2], t)]);
        //A grey city has a grey sky; greenness brings back the colour
        const day = 1 - night;
        const grey = 1 - (0.3 + 0.7 * gf);
        top = mix(top, mix("#c3cdd1", top, 0.25), grey * day);
        bot = mix(bot, mix("#eaeeee", bot, 0.25), grey * day);
        const wk = state.weather.kind;
        if (wk === "rain" || wk === "cloudy") {
            top = mix(top, "#9aa7b0", 0.35 * day);
            bot = mix(bot, "#c9d1d5", 0.3 * day);
        } else if (wk === "heat") {
            bot = mix(bot, "#f6d9a8", 0.35 * day);
        }
        const g = c.createLinearGradient(0, 0, 0, P.ch);
        g.addColorStop(0, top);
        g.addColorStop(1, bot);
        c.fillStyle = g;
        c.fillRect(0, 0, P.cw, P.ch);
        this.skyBottom = bot;
        //Stars and moon
        if (night > 0.05) {
            c.fillStyle = "rgba(255,255,255," + (0.7 * night).toFixed(2) + ")";
            for (let i = 0; i < 70; i++) {
                const x = hash01(i, 11) * P.cw, y = hash01(i, 12) * P.ch * 0.55;
                const s = hash01(i, 13) < 0.15 ? 1.6 : 1;
                c.fillRect(x, y, s, s);
            }
            c.fillStyle = "rgba(255,248,225," + (0.9 * night).toFixed(2) + ")";
            c.beginPath();
            c.arc(P.cw * 0.82, P.ch * 0.14, 16, 0, Math.PI * 2);
            c.fill();
            c.fillStyle = top;
            c.globalAlpha = night * 0.9;
            c.beginPath();
            c.arc(P.cw * 0.82 + 7, P.ch * 0.14 - 4, 14, 0, Math.PI * 2);
            c.fill();
            c.globalAlpha = 1;
        } else if (h > 6 && h < 19) {
            const t = (h - 6) / 13;
            const sx = P.cw * (0.1 + 0.8 * t), sy = P.ch * (0.36 - Math.sin(t * Math.PI) * 0.26);
            const sg = c.createRadialGradient(sx, sy, 0, sx, sy, 90);
            sg.addColorStop(0, "rgba(255,250,230,0.85)");
            sg.addColorStop(0.25, "rgba(255,245,215,0.35)");
            sg.addColorStop(1, "rgba(255,245,215,0)");
            c.fillStyle = sg;
            c.fillRect(sx - 90, sy - 90, 180, 180);
        }
        //Clouds drift behind the city
        const n = wk === "rain" || wk === "cloudy" ? 7 : wk === "heat" ? 1 : 4;
        const now = performance.now() / 1000;
        const cc = mix("#ffffff", "#8b93b8", night);
        for (let i = 0; i < n; i++) {
            const cl = this.clouds[i];
            const x = (((cl.x + now * cl.v * 0.1) % 1.3) - 0.15) * P.cw;
            const y = cl.y * P.ch;
            const s = cl.s * 46;
            c.fillStyle = cc;
            c.globalAlpha = wk === "rain" ? 0.55 : 0.75;
            c.beginPath();
            c.ellipse(x, y, s * 1.4, s * 0.42, 0, 0, Math.PI * 2);
            c.ellipse(x - s * 0.5, y + s * 0.05, s * 0.7, s * 0.36, 0, 0, Math.PI * 2);
            c.ellipse(x + s * 0.4, y - s * 0.18, s * 0.75, s * 0.45, 0, 0, Math.PI * 2);
            c.fill();
        }
        c.globalAlpha = 1;
        //Far-off towers on the horizon: the rest of the vertical world
        for (let row = 0; row < 2; row++) {
            const col = mix(bot, row ? "#8c9aa3" : "#aab5bb", 0.3 + row * 0.08 + night * 0.2);
            c.fillStyle = col;
            c.globalAlpha = 0.5 + row * 0.15;
            const base = P.ch * (0.82 + row * 0.08);
            let x = -((P.fx - P.fy) * 4 * (row + 1)) % 60 - 60;
            let k = 0;
            while (x < P.cw + 60) {
                const w = 26 + hash01(k, row, 1) * 40;
                const hgt = (60 + hash01(k, row, 2) * 160) * (row ? 0.8 : 1);
                c.fillRect(x, base - hgt, w, hgt + P.ch);
                x += w + 4 + hash01(k, row, 3) * 10;
                k++;
            }
        }
        c.globalAlpha = 1;
    }

    /* -------------------------------------------------------- base */

    base(state, night) {
        const P = this.P, pt = this.pt;
        const RW = P.RW, RH = P.RH;
        //Soft drop shadow far below
        const c = this.ctx;
        const a = P.pr(RW / 2, RH / 2, -3.2);
        const rx = (RW + RH) * (TW / 2) * P.zoom * 0.55;
        const g = c.createRadialGradient(a[0], a[1], 0, a[0], a[1], rx);
        g.addColorStop(0, "rgba(30,60,70," + (0.18 * (1 - night * 0.5)).toFixed(3) + ")");
        g.addColorStop(1, "rgba(30,60,70,0)");
        c.fillStyle = g;
        c.beginPath();
        c.ellipse(a[0], a[1], rx, rx * 0.45, 0, 0, Math.PI * 2);
        c.fill();
        pt.rbox(0, 0, -1.6, RW, RH, 0, "#cfd4d6", { faces: { top: false } });
        //Block seams on the base, like stacked slabs
        const seam = "#bfc5c8";
        pt.wallQuad("left", 0, RH, 0, RW, -0.82, -0.78, seam);
        pt.wallQuad("right", RW, 0, 0, RH, -0.82, -0.78, seam);
        for (let k = 1; k < RW; k += 2) {
            pt.wallQuad("left", 0, RH, k - 0.02, k + 0.02, -1.6, 0, seam);
        }
        for (let k = 1; k < RH; k += 2) {
            pt.wallQuad("right", RW, 0, k - 0.02, k + 0.02, -1.6, 0, seam);
        }
    }

    /* -------------------------------------------------------- cells */

    wallColor(state, b, gf) {
        let col = "#cdd2d4";
        const t = (b.tint % 100) / 100;
        col = mix(col, "#e2e4e3", t * 0.5);
        const pastel = WALL_PASTELS[b.tint % WALL_PASTELS.length];
        col = mix(col, pastel, Math.min(0.75, gf * 0.6 + (b.owned ? 0.25 + b.tier * 0.08 : 0)));
        return col;
    }

    drawWalls(state, X, Y, c, b, top, hR, hL, gf, night, day, x, y) {
        const pt = this.pt;
        const col = this.wallColor(state, b, gf);
        const faces = [];
        if (top > hR + 1e-6) {
            faces.push(["right", hR]);
        }
        if (top > hL + 1e-6) {
            faces.push(["left", hL]);
        }
        const geom = this.curGeom;
        for (const [face, low] of faces) {
            const P = this.P;
            if (face === "right") {
                pt.wallQuad("right", X + 1, Y, Y, Y + 1, low, top, col);
                geom.right = [P.pr(X + 1, Y, low), P.pr(X + 1, Y + 1, low), P.pr(X + 1, Y + 1, top), P.pr(X + 1, Y, top)];
            } else {
                pt.wallQuad("left", X, Y + 1, X, X + 1, low, top, col);
                geom.left = [P.pr(X, Y + 1, low), P.pr(X + 1, Y + 1, low), P.pr(X + 1, Y + 1, top), P.pr(X, Y + 1, top)];
            }
            const a0 = face === "right" ? Y : X;
            if (c.floor === "grass" || c.floor === "clover") {
                pt.wallQuad(face, X + 1, Y + 1, a0, a0 + 1, top - 0.07, top, "#6cc07c");
            }
            //Windows, lit at night
            if (this.quality !== "low" || this.P.zoom > 0.55) {
                const floors = Math.round(top / F);
                for (let f = 0; f < floors; f++) {
                    const z0 = f * F + 0.24, z1 = f * F + 0.58;
                    if (z0 < low - 0.01) {
                        continue;
                    }
                    for (let k = 0; k < 2; k++) {
                        const w0 = a0 + (k ? 0.58 : 0.2), w1 = w0 + 0.22;
                        const hsh = hash01(x, y, f, k + (face === "right" ? 2 : 0));
                        const lit = night > 0.3 && hash01(x, y, f, k, day) < (b.owned ? 0.55 : 0.4) * (1 - Math.max(0, night - 0.85) * 2);
                        if (lit) {
                            pt.wallQuad(face, X + 1, Y + 1, w0, w1, z0, z1, hsh < 0.5 ? "#ffd98c" : "#ffe9b8", true);
                        } else {
                            pt.wallQuad(face, X + 1, Y + 1, w0, w1, z0, z1, hsh < 0.7 ? "#aebfc7" : "#9fb2bc");
                        }
                    }
                }
            }
            //Owned buildings green up: ivy and balcony planters
            if (b.owned && b.tier > 0) {
                const hv = hash01(x, y, face === "right" ? 5 : 6);
                if (hv < b.tier * 0.22) {
                    const len = Math.min(top - low, F * (0.8 + hash01(x, y, 9) * 2.2));
                    const p0 = a0 + 0.1 + hv * 0.5;
                    pt.wallQuad(face, X + 1, Y + 1, p0, p0 + 0.16, top - len, top, "#6cbf6f");
                    pt.wallQuad(face, X + 1, Y + 1, p0 + 0.04, p0 + 0.2, top - len * 0.6, top - len * 0.2, "#58ad60");
                }
                if (b.tier >= 2) {
                    const floors = Math.round(top / F);
                    for (let f = 1; f < floors; f++) {
                        if (f * F < low + 0.1 || hash01(x, y, f, 21) > 0.35 + b.tier * 0.08) {
                            continue;
                        }
                        const zz = f * F;
                        if (face === "left") {
                            pt.rbox(X + 0.25, Y + 1, zz, X + 0.75, Y + 1.09, zz + 0.09, C.wood);
                            pt.ball(...this.P.ir(X + 0.4, Y + 1.05), zz + 0.12, 0.05, C.leaf);
                            pt.ball(...this.P.ir(X + 0.6, Y + 1.05), zz + 0.12, 0.045, "#f28b82");
                        } else {
                            pt.rbox(X + 1, Y + 0.25, zz, X + 1.09, Y + 0.75, zz + 0.09, C.wood);
                            pt.ball(...this.P.ir(X + 1.05, Y + 0.45), zz + 0.12, 0.05, C.leaf);
                        }
                    }
                }
            }
        }
    }

    drawFloor(state, X, Y, c, top, x, y) {
        const pt = this.pt, P = this.P;
        const owned = c.b >= 0 && state.buildings[c.b].owned;
        let col;
        switch (c.floor) {
            case "deck": col = C.woodLight; break;
            case "stone": col = "#d8d3c8"; break;
            case "grass": col = "#7ad38c"; break;
            case "clover": col = "#6fcd88"; break;
            default: col = (x + y) % 2 ? "#dfe2e2" : "#d9dcdd";
        }
        if (!owned && c.floor === "concrete") {
            col = (x + y) % 2 ? "#d6dadb" : "#d1d5d7";
        }
        const quadPts = [P.pr(X, Y, top), P.pr(X + 1, Y, top), P.pr(X + 1, Y + 1, top), P.pr(X, Y + 1, top)];
        pt.poly(quadPts, pt.col(col));
        this.curGeom.top = quadPts;
        if (c.floor === "deck") {
            for (let k = 1; k < 4; k++) {
                pt.quad(x + k * 0.25 - 0.012, y + 0.02, x + k * 0.25 + 0.012, y + 0.98, top, C.wood);
            }
        } else if (c.floor === "stone") {
            for (let k = 0; k < 4; k++) {
                const sx = x + 0.08 + (k % 2) * 0.46, sy = y + 0.08 + Math.floor(k / 2) * 0.46;
                pt.quad(sx, sy, sx + 0.38, sy + 0.38, top, "#e6e1d6");
            }
        } else if (c.floor === "grass" || c.floor === "clover") {
            for (let k = 0; k < 4; k++) {
                const gx = x + 0.15 + hash01(x, y, k) * 0.7, gy = y + 0.15 + hash01(y, x, k) * 0.7;
                pt.quad(gx, gy, gx + 0.06, gy + 0.06, top, "#62c277");
                if (c.floor === "clover") {
                    pt.ball(gx + 0.1, gy, top + 0.01, 0.018, k % 2 ? "#ffffff" : "#f6b8d0");
                }
            }
        }
    }

    //Soft shadows on a roof from taller neighbours behind it
    drawShadows(state, X, Y, top) {
        const pt = this.pt;
        const hX = this.hRot(state, X - 1, Y), hY = this.hRot(state, X, Y - 1);
        const c = this.ctx;
        const P = this.P;
        if (hX > top) {
            const w = Math.min(0.95, 0.25 + (hX - top) * 0.35);
            const a = Math.min(0.2, 0.08 + (hX - top) * 0.05);
            const p0 = P.pr(X, Y, top), p1 = P.pr(X + w, Y, top), p2 = P.pr(X + w, Y + 1, top), p3 = P.pr(X, Y + 1, top);
            const g = c.createLinearGradient(p0[0], p0[1], p1[0], p1[1]);
            g.addColorStop(0, "rgba(30,45,60," + a.toFixed(3) + ")");
            g.addColorStop(1, "rgba(30,45,60,0)");
            c.fillStyle = g;
            c.beginPath();
            c.moveTo(p0[0], p0[1]);
            c.lineTo(p1[0], p1[1]);
            c.lineTo(p2[0], p2[1]);
            c.lineTo(p3[0], p3[1]);
            c.fill();
        }
        if (hY > top) {
            const w = Math.min(0.5, 0.18 + (hY - top) * 0.12);
            const a = Math.min(0.14, 0.06 + (hY - top) * 0.03);
            const p0 = P.pr(X, Y, top), p1 = P.pr(X, Y + w, top), p2 = P.pr(X + 1, Y + w, top), p3 = P.pr(X + 1, Y, top);
            const g = c.createLinearGradient(p0[0], p0[1], p1[0], p1[1]);
            g.addColorStop(0, "rgba(30,45,60," + a.toFixed(3) + ")");
            g.addColorStop(1, "rgba(30,45,60,0)");
            c.fillStyle = g;
            c.beginPath();
            c.moveTo(p0[0], p0[1]);
            c.lineTo(p1[0], p1[1]);
            c.lineTo(p2[0], p2[1]);
            c.lineTo(p3[0], p3[1]);
            c.fill();
        }
        pt.ctx.globalAlpha = 1;
    }

    //Railings on the edges of your roofs; back edges first, front after
    rails(state, X, Y, top, c, front, festival, t) {
        const P = this.P;
        const ctx = this.ctx;
        const edges = front ? [[1, 0], [0, 1]] : [[-1, 0], [0, -1]];
        const col = this.pt.col("#eef2f2", "left");
        const h = 0.2;
        for (const [dx, dy] of edges) {
            const n = this.cellRot(state, X + dx, Y + dy);
            if (n && n.b === c.b) {
                continue;
            }
            if (n && n.b >= 0 && state.buildings[n.b].owned && Math.abs(n.h - c.h) === 0) {
                continue;
            }
            let a, b;
            if (dx === 1) { a = [X + 1, Y]; b = [X + 1, Y + 1]; }
            else if (dx === -1) { a = [X, Y]; b = [X, Y + 1]; }
            else if (dy === 1) { a = [X, Y + 1]; b = [X + 1, Y + 1]; }
            else { a = [X, Y]; b = [X + 1, Y]; }
            const pa = P.pr(a[0], a[1], top + h), pb = P.pr(b[0], b[1], top + h);
            const qa = P.pr(a[0], a[1], top), qb = P.pr(b[0], b[1], top);
            ctx.strokeStyle = col;
            ctx.lineWidth = Math.max(0.8, 1.6 * P.zoom);
            ctx.beginPath();
            ctx.moveTo(pa[0], pa[1]);
            ctx.lineTo(pb[0], pb[1]);
            for (let k = 0; k <= 3; k++) {
                const t2 = k / 3;
                ctx.moveTo(qa[0] + (qb[0] - qa[0]) * t2, qa[1] + (qb[1] - qa[1]) * t2);
                ctx.lineTo(pa[0] + (pb[0] - pa[0]) * t2, pa[1] + (pb[1] - pa[1]) * t2);
            }
            ctx.stroke();
            if (festival) {
                const cols = ["#f28b82", "#f6cf55", "#6cb7e0", "#8ccf8e"];
                for (let k = 0; k < 3; k++) {
                    const t2 = (k + 0.5) / 3;
                    const mx = pa[0] + (pb[0] - pa[0]) * t2, my = pa[1] + (pb[1] - pa[1]) * t2;
                    ctx.fillStyle = cols[(k + X + Y) % 4];
                    ctx.beginPath();
                    ctx.moveTo(mx - 3 * P.zoom, my);
                    ctx.lineTo(mx + 3 * P.zoom, my);
                    ctx.lineTo(mx + Math.sin(t * 4 + k) * P.zoom, my + 6 * P.zoom);
                    ctx.fill();
                }
            }
        }
    }

    /* -------------------------------------------------------- frame */

    draw(state, ui = {}) {
        const c = this.ctx, P = this.P, pt = this.pt;
        const now = performance.now();
        const t = now / 1000;
        P.W = W;
        P.H = H;
        c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        const h = hourOf(state.time);
        const day = dayOf(state.time);
        let light = lerpKeys(LIGHT, h, (a, b, k) => a[1].map((v, i) => v + (b[1][i] - v) * k));
        const wk = state.weather.kind;
        if (wk === "rain" || wk === "cloudy") {
            light = light.map((v, i) => v * (i === 2 ? 0.96 : 0.9));
        } else if (wk === "heat") {
            light = [light[0] * 1.03, light[1] * 0.99, light[2] * 0.9];
        }
        const bright = (light[0] + light[1] + light[2]) / 3;
        const night = Math.max(0, Math.min(1, (0.86 - bright) / 0.36));
        const gf = Math.max(0, Math.min(1, (state.bestGreen || (state.d ? state.d.green : 0)) / 500));
        pt.setLight(light);
        this.sky(state, h, gf, night);
        this.base(state, night);

        const festival = state.effects && state.effects.some((e) => e.kind === "festival");
        const ctxM = { t, night, day: night < 0.4, wind: wk === "wind" || wk === "breezy", festival, owned: true };
        const order = this.order(P.rot);
        this.geom.clear();
        this.hits.length = 0;

        //Who stands where
        const buckets = new Map();
        const addTo = (x, y, e) => {
            const i = idx(Math.max(0, Math.min(W - 1, Math.floor(x))), Math.max(0, Math.min(H - 1, Math.floor(y))));
            if (!buckets.has(i)) {
                buckets.set(i, []);
            }
            buckets.get(i).push(e);
        };
        for (const p of state.residents) {
            if (!p.inside) {
                addTo(p.x, p.y, { kind: "res", p });
            }
        }
        for (const v of state.visitors || []) {
            if (!v.spawn) {
                addTo(v.x, v.y, { kind: "vis", p: v });
            }
        }
        for (const pet of state.pets || []) {
            if (!pet.spawn) {
                addTo(pet.x, pet.y, { kind: "pet", p: pet });
            }
        }

        const sel = ui.selection;
        const ghost = ui.ghost;
        for (const o of order) {
            const { X, Y, i } = o;
            const cell = state.cells[i];
            const x = i % W, y = (i / W) | 0;
            const b = state.buildings[cell.b];
            const top = cell.h * F;
            this.curGeom = { box: null };
            const hR = this.hRot(state, X + 1, Y), hL = this.hRot(state, X, Y + 1);
            this.drawWalls(state, X, Y, cell, b, top, hR, hL, gf, night, day, x, y);
            this.drawFloor(state, X, Y, cell, top, x, y);
            this.drawShadows(state, X, Y, top);
            if (b.owned) {
                this.rails(state, X, Y, top, cell, false, festival, t);
            }
            //Selection and placement highlights on the roof
            if (sel && sel.kind === "cell" && sel.i === i) {
                const a = 0.25 + Math.sin(t * 4) * 0.1;
                c.globalAlpha = a;
                pt.poly(this.curGeom.top, "#ffffff");
                c.globalAlpha = 1;
            } else if (sel && sel.kind === "building" && cell.b === sel.b) {
                c.globalAlpha = 0.18 + Math.sin(t * 4) * 0.06;
                pt.poly(this.curGeom.top, "#ffffff");
                c.globalAlpha = 1;
            }
            if (ui.highlight && ui.highlight.has(i)) {
                c.globalAlpha = 0.22;
                pt.poly(this.curGeom.top, ui.highlightColor || "#9fe3c0");
                c.globalAlpha = 1;
            }
            if (ghost && ghost.i === i && ghost.floor) {
                c.globalAlpha = 0.7;
                const fc = { deck: C.woodLight, stone: "#d8d3c8", grass: "#7ad38c", clover: "#6fcd88", concrete: "#dfe2e2" }[ghost.floor];
                pt.poly(this.curGeom.top, ghost.ok ? pt.col(fc) : "#f2a49a");
                c.globalAlpha = 1;
            }

            //Items, clutter, crops and people, depth sorted together
            const bt = this.batch.at(x, y, top);
            pt.track = [Infinity, Infinity, -Infinity, -Infinity];
            ctxM.owned = b.owned;
            if (cell.junk) {
                drawJunk(bt, cell.junk);
            } else if (cell.item) {
                const it = cell.item;
                if (it.built < 1) {
                    //Blueprints: a pale see-through version of the item
                    pt.ghost = "#a9d3ee";
                    c.globalAlpha = 0.4 + it.built * 0.45;
                    pt.alpha = c.globalAlpha;
                    drawItem(bt, it, ctxM);
                    bt.flush();
                    pt.ghost = null;
                    c.globalAlpha = 1;
                    pt.alpha = 1;
                } else {
                    drawItem(bt, it, ctxM);
                    if (it.id === "coop") {
                        for (let k = 0; k < 2; k++) {
                            const a = t * 0.3 + k * 3;
                            drawHen(bt, 0.5 + Math.cos(a) * 0.25, 0.72 + Math.sin(a * 1.3) * 0.12, 0, ctxM, k);
                        }
                    }
                }
            } else if (!b.owned && gf > 0) {
                const hv = hash01(i, 77);
                if (hv < Math.min(0.55, (state.bestGreen || 0) / 1400) && i !== b.hatch) {
                    drawNeighbourGreen(bt, hash01(i, 78));
                }
            }
            const ents = buckets.get(i);
            if (ents) {
                for (const e of ents) {
                    this.entity(state, bt, e, x, y, top, ctxM, sel);
                }
            }
            bt.flush();
            if (pt.track[0] < Infinity) {
                this.curGeom.box = pt.track.slice();
            }
            pt.track = null;
            if (ghost && ghost.i === i && ghost.item) {
                pt.ghost = ghost.ok ? "#9fe3c0" : "#f2a49a";
                c.globalAlpha = 0.6;
                pt.alpha = 0.6;
                const fake = { id: ghost.item, built: 1, cond: 1, crop: null, growth: 0, moist: 0.6 };
                drawItem(this.batch.at(x, y, top), fake, ctxM);
                this.batch.flush();
                pt.ghost = null;
                c.globalAlpha = 1;
                pt.alpha = 1;
            }
            if (b.owned) {
                this.rails(state, X, Y, top, cell, true, festival, t);
            }
            this.geom.set(i, this.curGeom);
        }
        this.drawLife(state, t, night, ctxM);
        this.drawParticles(state, t);
        this.drawWeather(state, t, night);
        if (night > 0.2) {
            const g = c.createRadialGradient(P.cw / 2, P.ch / 2, Math.min(P.cw, P.ch) * 0.3, P.cw / 2, P.ch / 2, Math.max(P.cw, P.ch) * 0.75);
            g.addColorStop(0, "rgba(10,15,40,0)");
            g.addColorStop(1, "rgba(10,15,40," + (0.32 * night).toFixed(3) + ")");
            c.fillStyle = g;
            c.fillRect(0, 0, P.cw, P.ch);
        }
        this.night = night;
    }

    entity(state, bt, e, cx, cy, top, ctxM, sel) {
        const p = e.p;
        const z = this.zAt(state, p.x, p.y) - top;
        const lx = p.x - cx, ly = p.y - cy;
        if (e.kind === "pet") {
            const napping = p.act && p.act.phase === "work" && p.act.work > 25;
            drawCat(bt, p, lx, ly, z, ctxM, napping);
            this.hitAt(p.x, p.y, top + z + 0.1, { kind: "pet", p });
            return;
        }
        const a = p.act;
        const walking = a && a.phase === "walk";
        let sitting = false, hold = null, working = false;
        if (a && a.phase === "work") {
            const k = a.kind;
            sitting = k === "sit" || k === "eat" || (k === "study" && a.data && a.data.rate > 1 && state.cells[a.target] && state.cells[a.target].item && ITEMS[state.cells[a.target].item.id].seat);
            working = !!a.job;
            hold = k === "water" ? "can" : k === "harvest" ? "basket" : k === "study" ? "book" : k === "build" || k === "repair" ? "tool" : k === "gather" ? "crate" : null;
        }
        if (sitting) {
            const item = state.cells[a.target] && state.cells[a.target].item;
            const seatZ = item && ["bench", "table", "cafe", "nook", "hammock", "pergola"].includes(item.id) ? 0.1 : 0.02;
            drawPerson(bt, p, lx, ly, z + seatZ, ctxM, { sitting: true, hold });
        } else {
            drawPerson(bt, p, lx, ly, z, ctxM, { walking, hold, working });
        }
        if (sel && sel.kind === "res" && sel.id === p.id) {
            bt.custom(lx, ly, z + 2, () => {
                const P = this.P;
                const q = P.p(cx + lx, cy + ly, top + z + 0.78 + Math.sin(ctxM.t * 4) * 0.03);
                const s = 5 * Math.max(0.7, P.zoom);
                this.ctx.fillStyle = "#ffffff";
                this.ctx.beginPath();
                this.ctx.moveTo(q[0] - s, q[1] - s);
                this.ctx.lineTo(q[0] + s, q[1] - s);
                this.ctx.lineTo(q[0], q[1] + s * 0.4);
                this.ctx.fill();
            });
        }
        this.hitAt(p.x, p.y, top + z + 0.3, { kind: e.kind, p });
    }

    hitAt(x, y, z, data) {
        const q = this.P.p(x, y, z);
        this.hits.push({ x: q[0], y: q[1], r: Math.max(10, 14 * this.P.zoom), data });
    }

    /* -------------------------------------------------------- life */

    drawLife(state, t, night, ctxM) {
        const c = this.ctx, P = this.P;
        if (!state.d) {
            return;
        }
        //Bees around hives and flowers by day
        if (night < 0.4) {
            c.fillStyle = "#f6c945";
            for (const i of state.d.hives || []) {
                const x = (i % W) + 0.5, y = Math.floor(i / W) + 0.5;
                const z = state.cells[i].h * F + 0.5;
                for (let k = 0; k < 4; k++) {
                    const a = t * (1.5 + k * 0.3) + k * 2;
                    const q = P.p(x + Math.cos(a) * 0.5, y + Math.sin(a * 1.3) * 0.5, z + Math.sin(a * 2) * 0.15);
                    c.fillRect(q[0] - 1, q[1] - 1, 2.2, 2.2);
                }
            }
            //Butterflies over flower beds and lavender
            let n = 0;
            for (const i of state.d.owned || []) {
                const it = state.cells[i].item;
                if (!it || it.built < 1 || !(it.id === "flowerbed" || (it.crop && CROPS[it.crop] && CROPS[it.crop].pollen))) {
                    continue;
                }
                if (n++ > 6) {
                    break;
                }
                const x = (i % W) + 0.5, y = Math.floor(i / W) + 0.5;
                const z = state.cells[i].h * F + 0.45;
                const a = t * 0.7 + i;
                const q = P.p(x + Math.cos(a) * 0.4, y + Math.sin(a * 0.8) * 0.4, z + Math.sin(a * 3) * 0.1);
                const flap = Math.abs(Math.sin(t * 14 + i)) * 3 + 1;
                c.fillStyle = ["#f6cf55", "#ffffff", "#f39bb4", "#9cc8f0"][i % 4];
                c.beginPath();
                c.ellipse(q[0] - flap / 2, q[1], flap, 2.4, 0, 0, Math.PI * 2);
                c.ellipse(q[0] + flap / 2, q[1], flap, 2.4, 0, 0, Math.PI * 2);
                c.fill();
            }
        }
        //Birds crossing the sky
        if (state.effects && state.effects.some((e) => e.kind === "birds")) {
            c.strokeStyle = "rgba(60,70,80,0.75)";
            c.lineWidth = 1.5;
            for (let k = 0; k < 7; k++) {
                const x = ((t * 30 + k * 37) % (P.cw + 200)) - 100;
                const y = P.ch * 0.2 + Math.sin(t * 0.8 + k) * 20 + k * 9;
                const f = Math.sin(t * 9 + k) * 4;
                c.beginPath();
                c.moveTo(x - 6, y - f);
                c.lineTo(x, y);
                c.lineTo(x + 6, y - f);
                c.stroke();
            }
        }
    }

    /* -------------------------------------------------------- particles */

    spawn(state) {
        const list = state._fx;
        if (!list || !list.length) {
            return;
        }
        for (const e of list.splice(0)) {
            const x = e.x, y = e.y;
            const z = this.zAt(state, x, y) + (e.onTop ? 0.75 : 0.35);
            const add = (o) => this.particles.push(Object.assign({ x, y, z, vx: 0, vy: 0, vz: 0, life: 0, max: 1, size: 2, g: 0 }, o));
            switch (e.kind) {
                case "water":
                    for (let k = 0; k < 6; k++) add({ z: z + 0.25, vx: (Math.random() - 0.5) * 0.3, vy: (Math.random() - 0.5) * 0.3, vz: 0.2, g: -2.2, max: 0.6, color: "#7fc6ea", size: 2 });
                    break;
                case "harvest":
                    for (let k = 0; k < 9; k++) add({ vx: (Math.random() - 0.5) * 0.6, vy: (Math.random() - 0.5) * 0.6, vz: 0.8 + Math.random() * 0.6, g: -2, max: 0.9, color: k % 3 ? "#ffe680" : "#9ad97a", size: 2.4 });
                    break;
                case "plant":
                    for (let k = 0; k < 5; k++) add({ vx: (Math.random() - 0.5) * 0.4, vy: (Math.random() - 0.5) * 0.4, vz: 0.5, g: -1.5, max: 0.7, color: k % 2 ? "#9ad97a" : "#8a6446", size: 2 });
                    break;
                case "build":
                    add({ vz: 0.3, max: 0.9, color: "#e8e6e0", size: 4, puff: true, vx: (Math.random() - 0.5) * 0.3 });
                    break;
                case "done":
                    for (let k = 0; k < 10; k++) {
                        const a = (k / 10) * Math.PI * 2;
                        add({ vx: Math.cos(a) * 0.7, vy: Math.sin(a) * 0.7, vz: 0.4, max: 0.8, color: "#ffffff", size: 2.2 });
                    }
                    break;
                case "steam":
                    add({ z: z + 0.3, vz: 0.4, max: 1.4, color: "#ffffff", size: 4, puff: true });
                    break;
                case "chat":
                    add({ vz: 0.25, max: 1.3, kind: "bubble" });
                    break;
                case "heart":
                    add({ vz: 0.3, max: 1.5, kind: "heart" });
                    break;
            }
        }
        if (this.particles.length > 400) {
            this.particles.splice(0, this.particles.length - 400);
        }
    }

    drawParticles(state, t) {
        this.spawn(state);
        const c = this.ctx, P = this.P;
        const now = performance.now();
        const dt = this._lastP ? Math.min(0.1, (now - this._lastP) / 1000) : 0.016;
        this._lastP = now;
        const keep = [];
        for (const p of this.particles) {
            p.life += dt;
            if (p.life >= p.max) {
                continue;
            }
            p.vz += p.g * dt;
            p.x += p.vx * dt;
            p.y += p.vy * dt;
            p.z += p.vz * dt;
            keep.push(p);
            const q = P.p(p.x, p.y, p.z);
            const fade = 1 - p.life / p.max;
            const s = p.size * Math.max(0.6, P.zoom);
            if (p.kind === "bubble") {
                c.globalAlpha = fade;
                c.fillStyle = "#ffffff";
                const w = 12 * Math.max(0.7, P.zoom), hh = 8 * Math.max(0.7, P.zoom);
                c.beginPath();
                c.roundRect ? c.roundRect(q[0] - w / 2, q[1] - hh, w, hh, 3) : c.rect(q[0] - w / 2, q[1] - hh, w, hh);
                c.fill();
                c.fillStyle = "#7d8b8c";
                for (let k = -1; k <= 1; k++) {
                    c.fillRect(q[0] + k * 3 - 0.8, q[1] - hh / 2 - 0.8, 1.6, 1.6);
                }
            } else if (p.kind === "heart") {
                c.globalAlpha = fade;
                c.fillStyle = "#f27a9a";
                const r = 3 * Math.max(0.7, P.zoom);
                c.beginPath();
                c.arc(q[0] - r * 0.55, q[1] - r * 0.3, r * 0.6, 0, Math.PI * 2);
                c.arc(q[0] + r * 0.55, q[1] - r * 0.3, r * 0.6, 0, Math.PI * 2);
                c.moveTo(q[0] - r * 1.1, q[1] - r * 0.1);
                c.lineTo(q[0], q[1] + r * 1.1);
                c.lineTo(q[0] + r * 1.1, q[1] - r * 0.1);
                c.fill();
            } else if (p.puff) {
                c.globalAlpha = fade * 0.6;
                c.fillStyle = p.color;
                c.beginPath();
                c.arc(q[0], q[1], s * (1 + p.life * 1.5), 0, Math.PI * 2);
                c.fill();
            } else {
                c.globalAlpha = fade;
                c.fillStyle = p.color;
                c.fillRect(q[0] - s / 2, q[1] - s / 2, s, s);
            }
        }
        c.globalAlpha = 1;
        this.particles = keep;
    }

    drawWeather(state, t, night) {
        const c = this.ctx, P = this.P;
        const wk = state.weather.kind;
        const now = performance.now();
        const dt = this._lastW ? Math.min(0.1, (now - this._lastW) / 1000) : 0.016;
        this._lastW = now;
        if (wk === "rain") {
            if (this.rain.length < 150) {
                for (let k = this.rain.length; k < 150; k++) {
                    this.rain.push({ x: Math.random() * P.cw, y: Math.random() * P.ch, v: 420 + Math.random() * 200 });
                }
            }
            c.strokeStyle = night > 0.5 ? "rgba(190,205,230,0.35)" : "rgba(255,255,255,0.55)";
            c.lineWidth = 1;
            c.beginPath();
            for (const d of this.rain) {
                d.y += d.v * dt;
                d.x -= d.v * dt * 0.18;
                if (d.y > P.ch) {
                    d.y = -10;
                    d.x = Math.random() * (P.cw + 100);
                }
                c.moveTo(d.x, d.y);
                c.lineTo(d.x + 3, d.y - 14);
            }
            c.stroke();
            c.fillStyle = "rgba(120,140,170,0.08)";
            c.fillRect(0, 0, P.cw, P.ch);
        } else {
            this.rain.length = 0;
        }
        if (wk === "wind" || wk === "breezy") {
            const n = wk === "wind" ? 24 : 9;
            while (this.leaves.length < n) {
                this.leaves.push({ x: -20 - Math.random() * P.cw, y: Math.random() * P.ch, v: 60 + Math.random() * 80, s: Math.random() * 6 });
            }
            this.leaves.length = n;
            c.fillStyle = "#7cc77a";
            for (const l of this.leaves) {
                l.x += l.v * dt * (wk === "wind" ? 2 : 1);
                l.y += Math.sin(t * 2 + l.s) * 0.6;
                if (l.x > P.cw + 20) {
                    l.x = -20;
                    l.y = Math.random() * P.ch;
                }
                c.save();
                c.translate(l.x, l.y);
                c.rotate(t * 3 + l.s);
                c.fillRect(-3, -1.5, 6, 3);
                c.restore();
            }
        } else {
            this.leaves.length = 0;
        }
        if (wk === "heat") {
            c.fillStyle = "rgba(255,200,120,0.07)";
            c.fillRect(0, 0, P.cw, P.ch);
        }
    }

    /* -------------------------------------------------------- picking */

    pick(state, sx, sy) {
        let best = null, bd = Infinity;
        for (let k = this.hits.length - 1; k >= 0; k--) {
            const h = this.hits[k];
            const d = Math.hypot(h.x - sx, h.y - sy);
            if (d < h.r && d < bd) {
                bd = d;
                best = h.data;
            }
        }
        if (best) {
            return best;
        }
        const order = this.order(this.P.rot);
        for (let k = order.length - 1; k >= 0; k--) {
            const i = order[k].i;
            const g = this.geom.get(i);
            if (!g) {
                continue;
            }
            const inBox = g.box && sx >= g.box[0] && sx <= g.box[2] && sy >= g.box[1] && sy <= g.box[3];
            if (inBox || (g.top && pointIn(g.top, sx, sy)) || (g.left && pointIn(g.left, sx, sy)) || (g.right && pointIn(g.right, sx, sy))) {
                return { kind: "cell", i };
            }
        }
        return null;
    }

    //Roof cell under a point, ignoring items and people (for placing)
    pickRoof(state, sx, sy) {
        const order = this.order(this.P.rot);
        for (let k = order.length - 1; k >= 0; k--) {
            const i = order[k].i;
            const g = this.geom.get(i);
            if (g && ((g.top && pointIn(g.top, sx, sy)) || (g.left && pointIn(g.left, sx, sy)) || (g.right && pointIn(g.right, sx, sy)))) {
                return i;
            }
        }
        return -1;
    }

    /* -------------------------------------------------------- thumbnails */

    thumb(key, draw, size = 64) {
        if (this.thumbs.has(key)) {
            return this.thumbs.get(key);
        }
        const cv = document.createElement("canvas");
        const s = Math.round(size * 2);
        cv.width = s;
        cv.height = s;
        const ctx = cv.getContext("2d");
        const P = new Proj();
        P.cw = s;
        P.ch = s;
        P.zoom = s / 92;
        P.fx = 0.5;
        P.fy = 0.5;
        P.fz = 0.42;
        P.W = 1;
        P.H = 1;
        const pt = new Painter(ctx, P);
        const b = new Batch(pt);
        draw(pt, b);
        const url = cv.toDataURL();
        this.thumbs.set(key, url);
        return url;
    }

    itemThumb(id) {
        return this.thumb("item:" + id, (pt, b) => {
            pt.box(0, 0, -0.12, 1, 1, 0, "#e3e6e6");
            const it = { id, built: 1, cond: 1, moist: 0.6, growth: 0.9, stock: 1 };
            const def = ITEMS[id];
            if (def.plot === "small") it.crop = "lettuce";
            if (def.plot === "bed" || def.plot === "glass") it.crop = "tomato";
            if (def.plot === "tree") it.crop = "apple";
            drawItem(b.at(0, 0, 0), it, { t: 0, night: 0, day: true });
            b.flush();
        });
    }

    junkThumb(kind) {
        return this.thumb("junk:" + kind, (pt, b) => {
            pt.box(0, 0, -0.12, 1, 1, 0, "#e3e6e6");
            drawJunk(b.at(0, 0, 0), kind);
            b.flush();
        });
    }

    floorThumb(id) {
        return this.thumb("floor:" + id, (pt) => {
            const col = { deck: C.woodLight, stone: "#d8d3c8", grass: "#7ad38c", clover: "#6fcd88", concrete: "#dfe2e2" }[id];
            pt.box(0, 0, -0.18, 1, 1, 0, { top: col, left: id === "grass" || id === "clover" ? "#8a6a4a" : "#cdd2d4" });
            if (id === "deck") {
                for (let k = 1; k < 4; k++) pt.quad(k * 0.25 - 0.012, 0.02, k * 0.25 + 0.012, 0.98, 0, C.wood);
            } else if (id === "stone") {
                for (let k = 0; k < 4; k++) pt.quad(0.08 + (k % 2) * 0.46, 0.08 + Math.floor(k / 2) * 0.46, 0.46 + (k % 2) * 0.46, 0.46 + Math.floor(k / 2) * 0.46, 0, "#e6e1d6");
            } else if (id === "grass" || id === "clover") {
                for (let k = 0; k < 5; k++) pt.quad(0.15 + hash01(k, 1) * 0.7, 0.15 + hash01(k, 2) * 0.7, 0.21 + hash01(k, 1) * 0.7, 0.21 + hash01(k, 2) * 0.7, 0, "#62c277");
            }
        }, 48);
    }

    cropThumb(id) {
        return this.thumb("crop:" + id, (pt, b) => {
            const crop = CROPS[id];
            const plot = crop.plots[0];
            const it = { id: plot === "tree" ? "treeplot" : plot === "small" ? "planter" : "bed", built: 1, cond: 1, crop: id, growth: 1, moist: 0.6 };
            pt.box(0, 0, -0.12, 1, 1, 0, "#e3e6e6");
            drawItem(b.at(0, 0, 0), it, { t: 0, night: 0, day: true });
            b.flush();
        }, 48);
    }

    personThumb(p) {
        return this.thumb("person:" + p.id + ":" + p.look.shirt + p.look.hair + p.look.style, (pt, b) => {
            const P = pt.P;
            //A figure is about half a tile tall: frame it head to toe
            P.zoom *= 3.9;
            P.fz = 0.29;
            drawPerson(b.at(0, 0, 0), Object.assign({}, p, { fx: 0, fy: 1 }), 0.5, 0.5, 0, { t: 0 }, {});
            b.flush();
        }, 48);
    }
}
