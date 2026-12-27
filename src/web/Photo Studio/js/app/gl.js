/*
    Photo Studio - the renderer

    Turns a document state into a picture on the graphics card. It keeps no
    document of its own: show(state) compares the state with the last one and
    marks what changed, draw() brings the visible tiles up to date and puts
    them on the screen, read() gives the finished pixels of any rectangle.

    Work is done in "level pixels": level L shows 2^L document pixels as one,
    so a big picture on a small screen costs no more than a small one.
*/

import { TS, samples, meet, grow, union } from "../core/raster.js";
import { box, extent, reach, diff, ALL } from "../core/model.js";
import { tables } from "../core/adjust.js";
import { table, boxLine } from "../core/gradient.js";
import { inverse, mul, move } from "../core/transform.js";
import { spline } from "../core/adjust.js";
import { VS, VS_MESH, VS_SCREEN, FS, modeId } from "./shaders.js";
import { wide } from "../core/icc.js";

const TILE = 256, CHUNK = 1024, TYPES = { linear: 0, radial: 1, angle: 2, reflected: 3, diamond: 4 };
const div = function (a, b) { return Math.floor(a / b); };

export class Renderer {
    constructor(canvas) {
        this.canvas = canvas;
        const o = { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: "high-performance" };
        const gl = canvas.getContext("webgl2", o);
        if (!gl) { throw new Error("no-webgl"); }
        this.gl = gl;
        this.limit = 480 * 1048576;
        this.lost = false;
        const self = this;
        canvas.addEventListener("webglcontextlost", function (e) { e.preventDefault(); self.lost = true; });
        canvas.addEventListener("webglcontextrestored", function () { self.lost = false; self.setup(); if (self.onrestore) { self.onrestore(); } });
        this.setup();
    }
    setup() {
        const gl = this.gl;
        this.float = !!gl.getExtension("EXT_color_buffer_float");
        if (!this.float && !gl.getExtension("EXT_color_buffer_half_float")) { throw new Error("no-webgl"); }
        this.big = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        this.prog = {};
        this.pool = new Map();
        this.tiles = new Map();
        this.bytes = 0;
        this.clock = 0;
        this.spare = [];
        this.luts = new Map();
        this.pages = new Map();
        this.st = null;
        this.opt = null;
        gl.bindVertexArray(gl.createVertexArray());
        gl.disable(gl.DITHER);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        this.eye = null;
        gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    }

    /* ---------- small tools ---------- */

    program(name) {
        let p = this.prog[name];
        if (p) { return p; }
        const gl = this.gl, make = function (type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) { throw new Error("shader " + name + ": " + gl.getShaderInfoLog(s)); } return s; };
        const id = gl.createProgram();
        gl.attachShader(id, make(gl.VERTEX_SHADER, name === "mesh" ? VS_MESH : name === "screen" ? VS_SCREEN : VS));
        gl.attachShader(id, make(gl.FRAGMENT_SHADER, FS[name]));
        if (name === "mesh") { gl.bindAttribLocation(id, 0, "p"); gl.bindAttribLocation(id, 1, "t"); }
        gl.linkProgram(id);
        if (!gl.getProgramParameter(id, gl.LINK_STATUS) && !gl.isContextLost()) { throw new Error("program " + name + ": " + gl.getProgramInfoLog(id)); }
        p = { id: id, u: {}, units: 0 };
        const n = gl.getProgramParameter(id, gl.ACTIVE_UNIFORMS) || 0;
        gl.useProgram(id);
        for (let i = 0; i < n; i++) {
            const a = gl.getActiveUniform(id, i), key = a.name.replace(/\[0\]$/, ""), u = { loc: gl.getUniformLocation(id, a.name), type: a.type, size: a.size };
            if ([gl.SAMPLER_2D, gl.SAMPLER_3D, gl.UNSIGNED_INT_SAMPLER_2D].indexOf(a.type) >= 0) { u.unit = p.units++; gl.uniform1i(u.loc, u.unit); }
            p.u[key] = u;
        }
        this.prog[name] = p;
        return p;
    }
    use(name, v) {
        const gl = this.gl, p = this.program(name);
        gl.useProgram(p.id);
        for (const k in p.u) {
            const u = p.u[k];
            let q = v[k];
            if (u.unit !== undefined) {
                gl.activeTexture(gl.TEXTURE0 + u.unit);
                const t = q ? q.tex || q : this.none();
                if (u.type === gl.SAMPLER_3D) { gl.bindTexture(gl.TEXTURE_3D, q || this.none3()); } else { gl.bindTexture(gl.TEXTURE_2D, t); }
                continue;
            }
            if (q === undefined) { q = 0; }
            switch (u.type) {
                case gl.FLOAT: gl.uniform1f(u.loc, +q); break;
                case gl.INT: case gl.BOOL: gl.uniform1i(u.loc, +q); break;
                case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, q || [0, 0]); break;
                case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, q || [0, 0, 0]); break;
                case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, q || new Float32Array(4 * u.size)); break;
                case gl.INT_VEC2: gl.uniform2iv(u.loc, q || [0, 0]); break;
                case gl.INT_VEC3: gl.uniform3iv(u.loc, q || [0, 0, 0]); break;
                case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, true, q); break;
            }
        }
        return p;
    }
    none() { if (!this.prog.none) { this.prog.none = this.texture(1, 1, "s"); } return this.prog.none; }
    none3() { if (!this.prog.none3) { const gl = this.gl, t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_3D, t); gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 1, 1, 1); this.prog.none3 = t; } return this.prog.none3; }
    texture(w, h, fmt, mips) {
        const gl = this.gl, t = gl.createTexture(), F = { c: gl.RGBA16F, p: this.float ? gl.RGBA32F : gl.RGBA16F, m: this.float ? gl.R16F : gl.RGBA16F, s: gl.RGBA8, r: gl.R8, u: gl.RGBA16UI, v: gl.R16UI }[fmt], near = fmt === "p" || fmt === "u" || fmt === "v";
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texStorage2D(gl.TEXTURE_2D, mips || 1, F, w, h);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, near ? gl.NEAREST : mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, near ? gl.NEAREST : gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return t;
    }
    // a buffer over a rectangle of level pixels; sizes are rounded up so they are found again
    buf(r, fmt, clear) {
        const gl = this.gl, w = Math.ceil(r.w / 64) * 64, h = Math.ceil(r.h / 64) * 64, f = fmt === "c" && this.exact ? "p" : fmt, key = w + "x" + h + f, l = this.pool.get(key);
        let b = l && l.pop();
        if (!b) { b = { w: w, h: h, fmt: f, tex: this.texture(w, h, f), fbo: gl.createFramebuffer(), key: key }; gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, b.tex, 0); }
        b.x = r.x; b.y = r.y; b.used = this.clock;
        if (clear !== undefined) { gl.bindFramebuffer(gl.FRAMEBUFFER, b.fbo); gl.clearColor(clear, clear, clear, clear); gl.clear(gl.COLOR_BUFFER_BIT); }
        return b;
    }
    free(b) { if (!b) { return; } b.used = this.clock; if (!this.pool.has(b.key)) { this.pool.set(b.key, []); } this.pool.get(b.key).push(b); }
    // draw a program over a rectangle (level pixels) of a buffer
    run(name, to, r, v) {
        const gl = this.gl;
        this.use(name, v);
        gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
        if (r) { gl.viewport(r.x - to.x, r.y - to.y, r.w, r.h); } else { gl.viewport(0, 0, to.w, to.h); }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        return to;
    }
    off(to, from, dx, dy) { return [to.x - from.x - (dx || 0), to.y - from.y - (dy || 0)]; }
    // a program that reads the buffer it changes
    into(B, r, name, v) {
        const gl = this.gl, T = this.buf(r, B.fmt === "p" ? "p" : "c");
        v.uB = B; v.oB = this.off(T, B); v.org = [T.x, T.y];
        v.gam = !!v.gam;
        this.run(name, T, r, v);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, T.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, B.fbo);
        const x = r.x - B.x, y = r.y - B.y;
        gl.blitFramebuffer(0, 0, r.w, r.h, x, y, x + r.w, y + r.h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        this.free(T);
    }
    copy(B, r) { const T = this.buf(r, "c", 0); return this.run("copy", T, r, { uS: B, oS: this.off(T, B) }); }

    /* ---------- layer tiles as textures ---------- */

    tileTex(t, r, L) {
        const key = t.id * 8 + L;
        let e = this.tiles.get(key);
        if (e) { e.used = this.clock; return e.tex; }
        const gl = this.gl, deep = r.max > 255, one = r.ch === 1;
        const up = function (tex) {
            gl.bindTexture(gl.TEXTURE_2D, tex);
            if (deep) { gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TS, TS, one ? gl.RED_INTEGER : gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, t.d); } else { gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, TS, TS, one ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, t.d); }
        };
        const fmt = deep ? (one ? "v" : "u") : (one ? "r" : "s");
        gl.activeTexture(gl.TEXTURE0 + 7);
        if (L === 0) {
            const i = this.spare.findIndex(function (s) { return s.fmt === fmt; }), tex = i >= 0 ? this.spare.splice(i, 1)[0].tex : this.texture(TS, TS, fmt);
            up(tex);
            e = { tex: tex, fmt: fmt, bytes: TS * TS * (one ? 1 : 4) * (deep ? 2 : 1), deep: deep };
        } else {
            const n = TS >> L, base = this.tiles.get(t.id * 8);
            let src = base && base.tex;
            if (!src) { const k = "scratch" + fmt; src = this.prog[k] || (this.prog[k] = this.texture(TS, TS, fmt)); up(src); }
            const f2 = deep ? "c" : one ? "r" : "s", tex = this.texture(n, n, f2), fbo = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            this.use(deep ? "lessU" : "less", { uS: src, n: 1 << L, one: one });
            gl.viewport(0, 0, n, n);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            gl.deleteFramebuffer(fbo);
            e = { tex: tex, fmt: f2, small: true, bytes: n * n * (one && !deep ? 1 : 4) * (deep ? 2 : 1) };
        }
        e.used = this.clock;
        this.bytes += e.bytes;
        this.tiles.set(key, e);
        return e.tex;
    }
    // pixels of a raster whose origin is at ox, oy (document pixels) into a buffer
    raster(r, ox, oy, to, L) {
        const gl = this.gl, s = 1 << L, T = TS >> L, bx = Math.round(ox / s) - to.x, by = Math.round(oy / s) - to.y, self = this, name = r.max > 255 && !L ? "tileU" : "tile";
        const ax = div(-bx, T), ay = div(-by, T), cx = div(to.w - 1 - bx, T), cy = div(to.h - 1 - by, T), list = [];
        r.tiles.forEach(function (t, k) { const tx = (k % 65536) - 32768, ty = Math.floor(k / 65536) - 32768; if (tx >= ax && tx <= cx && ty >= ay && ty <= cy) { list.push([t, tx, ty]); } });
        if (!list.length) { return; }
        const tex = list.map(function (q) { return self.tileTex(q[0], r, L); });
        gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
        const p = this.use(name, { uS: tex[0], oS: [0, 0] });
        gl.activeTexture(gl.TEXTURE0 + p.u.uS.unit);
        list.forEach(function (q, i) {
            const x = bx + q[1] * T, y = by + q[2] * T;
            gl.bindTexture(gl.TEXTURE_2D, tex[i]);
            gl.uniform2i(p.u.oS.loc, -x, -y);
            gl.viewport(x, y, T, T);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        });
    }
    sweep() {
        const gl = this.gl, self = this;
        if (this.bytes > this.limit) {
            const l = Array.from(this.tiles).sort(function (a, b) { return a[1].used - b[1].used; });
            for (let i = 0; i < l.length && this.bytes > this.limit * 0.75 && l[i][1].used < this.clock; i++) {
                const e = l[i][1];
                this.tiles.delete(l[i][0]); this.bytes -= e.bytes;
                if (!e.small && this.spare.length < 64) { this.spare.push(e); } else { gl.deleteTexture(e.tex); }
            }
        }
        this.pool.forEach(function (l, k) { const keep = l.filter(function (b) { if (self.clock - b.used > 40) { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fbo); return false; } return true; }); if (keep.length) { self.pool.set(k, keep); } else { self.pool.delete(k); } });
        this.luts.forEach(function (e, k) { if (self.clock - e.used > 400) { gl.deleteTexture(e.tex); self.luts.delete(k); } });
    }

    /* ---------- tables, patterns, pictures ---------- */

    lut(key, make) { let e = this.luts.get(key); if (!e) { e = make(); this.luts.set(key, e); } e.used = this.clock; return e; }
    strip(n, data) {
        const gl = this.gl, t = gl.createTexture();
        gl.activeTexture(gl.TEXTURE0 + 7);
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, n, 1, 0, gl.RGBA, gl.FLOAT, data);
        [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach(function (q) { gl.texParameteri(gl.TEXTURE_2D, q, gl.LINEAR); });
        [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T].forEach(function (q) { gl.texParameteri(gl.TEXTURE_2D, q, gl.CLAMP_TO_EDGE); });
        return { tex: t };
    }
    gradient(g, rev) { const self = this; return this.lut("g" + (rev ? 1 : 0) + JSON.stringify([g.stops, g.alphas, g.smooth]), function () { const t = table(g, 1024, [0, 0, 0], [255, 255, 255], rev); for (let i = 0; i < t.length; i++) { t[i] /= 255; } return self.strip(1024, t); }); }
    contour(c) { const self = this; return this.lut("k" + JSON.stringify(c), function () { const f = c.smooth === false ? function (x) { let i = 0; while (i < c.pts.length - 2 && x > c.pts[i + 1][0]) { i++; } const a = c.pts[i], b = c.pts[i + 1]; return a[1] + (b[1] - a[1]) * Math.max(0, Math.min(1, (x - a[0]) / (b[0] - a[0] || 1))); } : spline(c.pts), d = new Float32Array(1024); for (let i = 0; i < 256; i++) { d.fill(Math.max(0, Math.min(1, f(i) / 255)), i * 4, i * 4 + 4); } return self.strip(256, d); }); }
    adjustment(adj) {
        const self = this, gl = this.gl;
        return this.lut(adj, function () {
            const t = tables(adj.t, adj.p);
            if (t.kind !== "c") { return Object.assign(self.strip(t.n, t.data), { kind: t.kind === "f" ? 0 : 1, n: t.n, step: t.step }); }
            const x = gl.createTexture();
            gl.activeTexture(gl.TEXTURE0 + 7);
            gl.bindTexture(gl.TEXTURE_3D, x);
            gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, t.n, t.n, t.n, 0, gl.RGBA, gl.FLOAT, t.data);
            [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER].forEach(function (q) { gl.texParameteri(gl.TEXTURE_3D, q, gl.NEAREST); });
            return { tex: x, kind: 2, n: t.n };
        });
    }
    // pattern { w, h, d }: 8 bit RGBA
    pattern(p) {
        const self = this, gl = this.gl;
        return this.lut(p, function () {
            const d = new Uint8Array(p.w * p.h * 4), t = gl.createTexture();
            for (let i = 0; i < d.length; i += 4) { const a = p.d[i + 3]; d[i] = p.d[i] * a / 255 + 0.5; d[i + 1] = p.d[i + 1] * a / 255 + 0.5; d[i + 2] = p.d[i + 2] * a / 255 + 0.5; d[i + 3] = a; }
            gl.activeTexture(gl.TEXTURE0 + 7);
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, p.w, p.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, d);
            gl.generateMipmap(gl.TEXTURE_2D);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
            void self;
            return { tex: t };
        });
    }
    // a whole raster as one picture with smaller versions, for transforms
    sheet(r) {
        const self = this, gl = this.gl;
        return this.lut(r, function () {
            const b = r.bounds() || { x: 0, y: 0, w: 1, h: 1 };
            let L = 0;
            while (Math.max(b.w, b.h) >> L > Math.min(self.big, 8192)) { L++; }
            const s = 1 << L, w = Math.max(1, Math.ceil(b.w / s)), h = Math.max(1, Math.ceil(b.h / s)), at = { x: Math.round(b.x / s), y: Math.round(b.y / s), w: w, h: h }, keep = self.exact;
            self.exact = false;
            const B = self.buf(at, "c", 0);
            self.exact = keep;
            self.raster(r, 0, 0, B, L);
            const t = self.texture(w, h, "c", Math.floor(Math.log2(Math.max(w, h))) + 1), f = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, f);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
            self.run("premul", { fbo: f, w: w, h: h }, null, { uS: B });
            gl.deleteFramebuffer(f);
            gl.activeTexture(gl.TEXTURE0 + 7);
            gl.bindTexture(gl.TEXTURE_2D, t);
            gl.generateMipmap(gl.TEXTURE_2D);
            self.free(B);
            return { tex: t, b: b, s: s, w: w, h: h };
        });
    }

    /* ---------- blur and distance ---------- */

    // a cover buffer blurred; frees nothing
    // wide: two passes of an average of that many pixels, as layer styles use it, in place of the bell curve
    blurred(M, sigma, wide) {
        if (wide ? wide <= 1 : sigma < 0.3) { return this.run("copy", this.buf(M, "m"), null, { uS: M, oS: [0, 0] }); }
        let k = 1, S = M;
        const own = function (b) { return b !== M; };
        while ((wide ? wide / k > 24 : sigma / k > 5) && S.w > 64 && S.h > 64) { const T = this.buf({ x: 0, y: 0, w: S.w / 2, h: S.h / 2 }, "m"); this.run("size", T, { x: 0, y: 0, w: T.w, h: T.h }, { uS: S, k: [2 / S.w, 2 / S.h] }); T.half = true; if (own(S)) { this.free(S); } S = T; k *= 2; }
        const s = wide ? 1 : sigma / k, tri = wide ? wide / k : 0, r = Math.max(1, Math.ceil(wide ? tri : s * 3)), sz = [S.w, S.h];
        const A = this.run("blur", this.buf(S, "m"), null, { uS: S, sz: sz, d: [1 / S.w, 0], sigma: s, r: r, tri: tri });
        if (own(S)) { this.free(S); }
        const B = this.run("blur", this.buf(A, "m"), null, { uS: A, sz: sz, d: [0, 1 / A.h], sigma: s, r: r, tri: tri });
        this.free(A);
        if (k === 1) { B.x = M.x; B.y = M.y; return B; }
        const O = this.run("size", this.buf(M, "m"), null, { uS: B, k: [1 / k / B.w, 1 / k / B.h] });
        this.free(B);
        return O;
    }
    distance(M, far) {
        let A = this.run("seed", this.buf(M, "p"), null, { uS: M }), n = 1;
        while (n < far) { n *= 2; }
        for (let k = n; k >= 1; k = k >> 1) { const B = this.run("jump", this.buf(M, "p"), null, { uS: A, uA: M, k: k }); this.free(A); A = B; }
        const C = this.run("jump", this.buf(M, "p"), null, { uS: A, uA: M, k: 1 });
        this.free(A);
        const D = this.run("dist", this.buf(M, "p"), null, { uS: C, uA: M });
        this.free(C);
        return D;
    }

    /* ---------- putting layers together ---------- */

    // a rectangle of the document in level pixels, inside another one
    lev(d, c, R) { const s = c.s, x = Math.max(R.x, Math.floor(d.x / s) - 1), y = Math.max(R.y, Math.floor(d.y / s) - 1), w = Math.min(R.x + R.w, Math.ceil((d.x + d.w) / s) + 1) - x, h = Math.min(R.y + R.h, Math.ceil((d.y + d.h) / s) + 1) - y; return w > 0 && h > 0 ? { x: x, y: y, w: w, h: h } : null; }

    // layers over B (or an empty buffer); clipped layers go with the layer they are clipped to
    stack(list, R, c, B) {
        B = B || this.buf(R, "c", 0);
        for (let i = 0; i < list.length; i++) {
            const l = list[i];
            let j = i + 1;
            while (j < list.length && list[j].clip) { j++; }
            const clips = list.slice(i + 1, j).filter(function (q) { return q.on && q.op > 0; });
            i = j - 1;
            if (l.on && l.op > 0) { this.one(l, clips, B, R, c); }
        }
        return B;
    }
    one(l, clips, B, R, c) {
        const ext = extent(l), e = ext && this.lev(ext, c, R), fx = l.fx && l.fx.on && !c.plain ? l.fx.list.filter(function (f) { return f.on; }) : [];
        if (!e) { return; }
        const masks = this.masks(l, e, c);
        if (l.kind === "adjust") {
            const a = this.adjustment(l.adj), v = { uT: a.kind < 2 ? a : null, uC: a.kind === 2 ? a.tex : null, kind: a.kind, n: a.n, stepped: a.step, mode: modeId(l.mode) };
            const A = this.masked(null, masks, e);
            if (!clips.length) { this.into(B, e, "adjust", Object.assign(v, { uM: A, oM: [e.x - A.x, e.y - A.y], op: l.op * l.fo })); } else {
                const T = this.copy(B, e), one = this.masked(null, null, e);
                this.into(T, e, "adjust", Object.assign(v, { uM: one, oM: [0, 0], op: l.fo }));
                this.free(one);
                clips.forEach(function (q) { this.one(q, [], T, e, c); }, this);
                this.into(B, e, "lerp", { uS: T, oS: this.off(e, T), uA: A, oA: this.off(e, A), hasA: true, op: l.op });
                this.free(T);
            }
            this.free(A); this.freeMasks(masks);
            return;
        }
        if (l.kind === "group" && l.mode === "pass" && !fx.length && !clips.length && !l.bif) {
            if (l.op >= 1 && !masks) { this.stack(l.kids, e, c, B); return; }
            const T = this.copy(B, e), A = this.masked(null, masks, e);
            this.stack(l.kids, e, c, T);
            this.into(B, e, "lerp", { uS: T, oS: this.off(e, T), uA: A, oA: this.off(e, A), hasA: true, op: l.op });
            this.free(T); this.free(A); this.freeMasks(masks);
            return;
        }
        this.freeMasks(masks);
        const far = fx.length ? Math.ceil(need(fx) / c.s) + 2 : 0, G = grow(e, far);
        const m2 = this.masks(l, G, c), raw = this.source(l, G, c), S = m2 ? this.masked(raw, m2, G) : raw;
        if (S !== raw) { this.free(raw); }
        this.freeMasks(m2);
        if (clips.length) {
            const T = this.run("solid", this.buf(G, "c", 0), G, { uS: S, oS: [0, 0] });
            clips.forEach(function (q) { this.one(q, [], T, G, c); }, this);
            this.into(S, G, "back", { uS: T, oS: [0, 0] });
            this.free(T);
        }
        const mode = l.mode === "pass" ? "norm" : l.mode, bif = l.bif ? flatIf(l.bif) : null;
        if (!fx.length) { this.into(B, e, "blend", { uS: S, oS: this.off(e, S), mode: modeId(mode), op: l.op, fo: l.fo, hasIf: !!bif, bif: bif, gam: l.kind === "text" && !!c.st.icc }); } else { this.styled(l, fx, S, B, e, c, mode, bif); }
        this.free(S);
    }
    masks(l, r, c) {
        const m = l.mask && l.mask.on && !(c.noMask === l.id) ? l.mask : null, v = l.vmask && l.vmask.on && l.vmask.r ? l.vmask : null;
        if (!m && !v) { return null; }
        const o = { den: 1 }, self = this;
        const get = function (q, x, y, fea) {
            const n = fea ? Math.ceil(fea * 3 / c.s) + 1 : 0, M = self.buf(grow(r, n), "m", q.fill / q.max);
            self.raster(q, x, y, M, c.L);
            if (!fea) { return M; }
            const F = self.blurred(M, fea / c.s);
            self.free(M);
            return F;
        };
        if (m) { o.m = get(m.r, m.x || 0, m.y || 0, m.fea); o.den = m.den === undefined ? 1 : m.den; }
        if (v) { o.v = get(v.r, 0, 0, v.fea); }
        return o;
    }
    freeMasks(m) { if (m) { this.free(m.m); this.free(m.v); } }
    masked(S, m, r) {
        const T = this.buf(r, "c", S ? 0 : 1);
        if (!m && !S) { return T; }
        const one = S ? null : this.buf(r, "c", 1);
        this.run("mask", T, r, { uS: S || one, oS: S ? this.off(T, S) : [0, 0], uM: m.m, oM: m.m ? this.off(T, m.m) : 0, hasM: !!m.m, den: m.den, uV: m.v, oV: m.v ? this.off(T, m.v) : 0, hasV: !!m.v });
        this.free(one);
        return T;
    }
    // what a layer is made of, without masks
    source(l, r, c) {
        const B = this.pixels(l, r, c);
        // a colour correction being tried out: { t, p, sel }
        if (l.pre) {
            const a = this.adjustment(l.pre), M = l.pre.sel ? this.buf(r, "m", 0) : null;
            if (M) { this.raster(l.pre.sel, 0, 0, M, c.L); }
            const A = this.masked(null, M ? { m: M, den: 1 } : null, r);
            this.into(B, r, "adjust", { uT: a.kind < 2 ? a : null, uC: a.kind === 2 ? a.tex : null, kind: a.kind, n: a.n, stepped: a.step, mode: 0, uM: A, oM: [r.x - A.x, r.y - A.y], op: 1 });
            this.free(A);
            if (M) { this.free(M); }
        }
        return B;
    }
    pixels(l, r, c) {
        if (l.kind === "group") { return this.stack(l.kids, r, c); }
        const B = this.buf(r, "c", 0);
        if (l.kind === "fill") { this.paintFill(l.fill, l.vmask && l.vmask.r && !l.vmask.r.fill && l.vmask.r.bounds() || { x: 0, y: 0, w: c.st.w, h: c.st.h }, B, r, c, { x: 0, y: 0 }); return B; }
        if (l.xf) { this.moved(l.xf, B, r, c); return B; }
        if (l.r) { this.raster(l.r, l.x, l.y, B, c.L); }
        if (l.over) { const T = this.buf(r, "c", 0); this.raster(l.over.r, l.over.x, l.over.y, T, c.L); this.into(B, r, "blend", { uS: T, oS: [0, 0], op: 1, fo: 1, mode: 0 }); this.free(T); }
        return B;
    }
    // fill: { t: "color", c } | { t: "gradient", g, type, angle, scale, ox, oy, rev, ends } | { t: "pattern", pat, scale, ox, oy }
    paintFill(f, b, B, r, c, org) {
        const q = [r.x * c.s - (r.x - B.x) * c.s, r.y * c.s - (r.y - B.y) * c.s, c.s];
        if (f.t === "color") { this.run("fill", B, r, { kind: 0, col: [f.c[0] / 255, f.c[1] / 255, f.c[2] / 255, 1] }); return; }
        if (f.t === "pattern") { if (f.pat) { this.run("fill", B, r, { kind: 2, uT: this.pattern(f.pat), q: q, pat: [org.x + (f.ox || 0), org.y + (f.oy || 0), (f.scale || 100) / 100, 0] }); } return; }
        this.run("fill", B, r, { kind: 1, type: TYPES[f.type] || 0, uT: this.gradient(f.g, f.rev), q: q, ends: f.ends || boxLine(f.type, b, f.angle || 0, f.scale, f.ox, f.oy), dith: f.dith !== false });
    }
    // a layer that is being transformed: { src, m (matrix) or mesh { n, p }, near }
    moved(xf, B, r, c) {
        const gl = this.gl, S = this.sheet(xf.src);
        if (xf.mesh) {
            const n = xf.mesh.n, k = (n + 1) * (n + 1), v = new Float32Array(k * 4), ix = new Uint16Array(n * n * 6);
            for (let i = 0; i < k; i++) { v[i * 4] = xf.mesh.p[i][0]; v[i * 4 + 1] = xf.mesh.p[i][1]; v[i * 4 + 2] = (i % (n + 1)) / n; v[i * 4 + 3] = Math.floor(i / (n + 1)) / n; }
            for (let j = 0, q = 0; j < n; j++) { for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; ix[q++] = a; ix[q++] = a + 1; ix[q++] = a + n + 1; ix[q++] = a + 1; ix[q++] = a + n + 2; ix[q++] = a + n + 1; } }
            this.use("mesh", { uS: S, q: [2 / c.s / B.w, 2 / c.s / B.h, -2 * B.x / B.w - 1, -2 * B.y / B.h - 1] });
            const vb = gl.createBuffer(), ib = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, vb); gl.bufferData(gl.ARRAY_BUFFER, v, gl.STREAM_DRAW);
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, ix, gl.STREAM_DRAW);
            gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
            gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
            gl.bindFramebuffer(gl.FRAMEBUFFER, B.fbo);
            gl.viewport(0, 0, B.w, B.h);
            gl.drawElements(gl.TRIANGLES, ix.length, gl.UNSIGNED_SHORT, 0);
            gl.disableVertexAttribArray(0); gl.disableVertexAttribArray(1);
            gl.deleteBuffer(vb); gl.deleteBuffer(ib);
            return;
        }
        const inv = inverse(xf.m);
        if (!inv) { return; }
        const m = mul([1 / S.s, 0, 0, 0, 1 / S.s, 0, 0, 0, 1], mul(move(-S.b.x, -S.b.y), inv));
        this.run("bend", B, r, { uS: S, m: m, q: [B.x * c.s, B.y * c.s, c.s], sz: [S.w, S.h], near: !!xf.near });
    }

    /* ---------- layer styles ---------- */

    // S: the layer's own pixels with a margin; B: what is below; e: the part to do
    styled(l, fx, S, B, e, c, mode, bif) {
        const self = this, k = 1 / c.s, M = this.run("shape", this.buf(S, "m"), null, { uS: S, oS: [0, 0] }), get = function (t) { return fx.filter(function (f) { return f.t === t; }); };
        let D = null;
        const dist = function () { if (!D) { D = self.distance(M, Math.max(2, need(fx) * k)); } return D; };
        const col = function (f) { return [f.c[0] / 255, f.c[1] / 255, f.c[2] / 255, 1]; };
        // cover after spreading and blurring
        const veil = function (size, spread, way) {
            const n = Math.round(size * spread), rest = Math.round(size) - n, wide = (rest < 1 ? 0 : Math.max(2, rest)) * k;
            if (!n) { return self.blurred(M, 0, wide || 1); }
            const E = self.run("band", self.buf(M, "m"), null, { uS: dist(), oS: [0, 0], at: way * n * k }), F = self.blurred(E, 0, wide || 1);
            self.free(E);
            return F;
        }, soft = function (size, spread) { return veil(size, spread, 1); };
        const over = function (T, f, C, o) {
            const P = self.buf(e, "c", 0);
            self.run("paint", P, e, Object.assign({ uS: C, oS: self.off(P, C, o && o.dx, o && o.dy), range: (o && o.range) || 1, op: f.op, noise: (f.noise || 0) / 100, col: f.g ? 0 : col(f), hasG: !!f.g, uG: f.g ? self.gradient(f.g, f.rev) : null, uK: f.cont ? self.contour(f.cont) : null, hasK: !!f.cont, org: [e.x, e.y] }, o && o.v));
            self.into(T, e, "blend", { uS: P, oS: [0, 0], mode: modeId(f.mode || "norm"), op: 1, fo: 1 });
            self.free(P);
        };
        const go = function (f) { const a = (f.global === false || c.light === undefined ? f.angle : c.light) * Math.PI / 180; return { dx: nearest(-Math.cos(a) * f.dist * k), dy: nearest(Math.sin(a) * f.dist * k) }; };
        const lb = box(l), b = lb && lb !== ALL && lb.w < 1e6 ? lb : { x: 0, y: 0, w: c.st.w, h: c.st.h };
        const U = this.copy(B, e);
        let I = null;
        get("drop").forEach(function (f) { const C = soft(f.size, f.spread / 100); over(U, f, C, go(f)); self.free(C); if (f.knock === false && !I) { I = self.copy(U, e); } });
        get("oglow").forEach(function (f) { const C = soft(f.size, f.spread / 100); over(U, f, C, { range: Math.max(0.01, (f.range || 50) / 100) }); self.free(C); });
        if (!I) { I = this.copy(B, e); }
        this.into(I, e, "blend", { uS: S, oS: this.off(e, S), solid: true, mode: modeId(mode), op: 1, fo: l.fo, hasIf: !!bif, bif: bif });
        const cover = function (T, f, fill) { const P = self.buf(e, "c", 0); self.paintFill(fill, b, P, e, c, f.link === false ? { x: 0, y: 0 } : { x: b.x, y: b.y }); self.into(T, e, "blend", { uS: P, oS: [0, 0], mode: modeId(f.mode || "norm"), op: f.op, fo: 1 }); self.free(P); };
        get("pover").forEach(function (f) { cover(I, f, { t: "pattern", pat: f.pat, scale: f.scale, ox: f.ox, oy: f.oy }); });
        const fits = function (f) { return Object.assign({ t: "gradient", g: f.g, type: f.type, angle: f.angle, scale: f.scale, ox: f.ox, oy: f.oy, rev: f.rev }, f.align === false ? { ends: boxLine(f.type, { x: 0, y: 0, w: c.st.w, h: c.st.h }, f.angle, f.scale, f.ox, f.oy) } : null); };
        get("gover").forEach(function (f) { cover(I, f, fits(f)); });
        get("cover").forEach(function (f) { cover(I, f, { t: "color", c: f.c }); });
        get("satin").forEach(function (f) {
            const C = self.blurred(M, f.size / 2 * k), a = f.angle * Math.PI / 180, P = self.buf(e, "c", 0);
            self.run("satin", P, e, { uS: C, oS: self.off(P, C), sz: [C.w, C.h], d: [Math.cos(a) * f.dist * k, -Math.sin(a) * f.dist * k], col: col(f).slice(0, 3).concat(f.op), inv: f.inv !== false, uK: f.cont ? self.contour(f.cont) : null, hasK: !!f.cont });
            self.into(I, e, "blend", { uS: P, oS: [0, 0], mode: modeId(f.mode), op: 1, fo: 1 });
            self.free(P); self.free(C);
        });
        // the way in: choking moves the edge inside before it is blurred
        const inner = function (size, choke) { return veil(size, choke, -1); };
        get("iglow").forEach(function (f) { const C = inner(f.size, f.spread / 100); over(I, f, C, { range: Math.max(0.01, (f.range || 50) / 100), v: { inv: !f.center } }); self.free(C); });
        get("ishadow").forEach(function (f) { const C = inner(f.size, f.spread / 100); over(I, f, C, Object.assign(go(f), { v: { inv: true } })); self.free(C); });
        get("stroke").forEach(function (f) {
            const n = f.size * k, out = f.pos === "in" ? 0 : f.pos === "mid" ? n / 2 : n, ins = f.pos === "in" ? n : f.pos === "mid" ? n / 2 : 0;
            const band = function (T, at, above) {
                const C = self.run("band", self.buf(e, "m"), e, { uS: dist(), oS: self.off(e, dist()), at: at, above: above });
                let P = null;
                if (f.fill && f.fill.t !== "color") { P = self.buf(e, "c", 0); const o = grow(b, f.pos === "in" ? 0 : f.size); self.paintFill(f.fill, o, P, e, c, { x: o.x, y: o.y }); }
                over(T, Object.assign({}, f, { c: f.fill && f.fill.c || f.c || [0, 0, 0], g: null }), C, { v: { hasP: !!P, uP: P, oP: [0, 0] } });
                self.free(P); self.free(C);
            };
            if (out) { band(U, out, false); }
            if (ins) { band(I, -ins, true); }
        });
        get("bevel").forEach(function (f) {
            const kind = { inner: 0, outer: 1, emboss: 2, pillow: 3 }[f.style] || 0, n = Math.max(1, f.size * k);
            let H = self.run("relief", self.buf(M, "m"), null, { uS: dist(), oS: [0, 0], size: n, kind: kind });
            const s = (f.tech === "hard" ? 0 : f.tech === "chisel" ? Math.min(2, n * 0.1) : n * 0.32) + (f.soft || 0) * k / 2;
            if (s > 0.3) { const Q = self.blurred(H, s); self.free(H); H = Q; }
            const a = (f.global === false || c.light === undefined ? f.angle : c.light) * Math.PI / 180, t = (f.global !== false && c.alt !== undefined ? c.alt : f.alt === undefined ? 30 : f.alt) * Math.PI / 180, light = [Math.cos(a) * Math.cos(t), -Math.sin(a) * Math.cos(t), Math.sin(t)], depth = n * f.depth / 100 * (f.down ? -1 : 1);
            const lit = function (T) {
                [[2, f.sc, f.smode, f.sop], [1, f.hc, f.hmode, f.hop]].forEach(function (q) {
                    const P = self.buf(e, "c", 0);
                    self.run("bevel", P, e, { uS: H, oS: self.off(P, H), light: light, depth: depth, part: q[0], col: [q[1][0] / 255, q[1][1] / 255, q[1][2] / 255, q[3]], uK: f.cont ? self.contour(f.cont) : null, hasK: !!f.cont });
                    self.into(T, e, "blend", { uS: P, oS: [0, 0], mode: modeId(q[2]), op: 1, fo: 1 });
                    self.free(P);
                });
            };
            if (kind !== 1) { lit(I); }
            if (kind !== 0) { lit(U); }
            self.free(H);
        });
        this.into(U, e, "lerp", { uS: I, oS: [0, 0], uA: S, oA: this.off(e, S), hasA: true, op: 1, gam: l.kind === "text" && !!c.st.icc });
        this.into(B, e, "lerp", { uS: U, oS: [0, 0], op: l.op });
        this.free(U); this.free(I); this.free(M); this.free(D);
    }

    // the finished picture of a rectangle of level pixels
    compose(st, R, L, o) {
        o = o || {};
        const c = { L: L, s: 1 << L, st: st, light: st.light === undefined ? 120 : st.light, alt: st.alt, plain: o.plain, noMask: o.noMask };
        if (o.solo) { const M = this.buf(R, "c", o.solo.r.fill / o.solo.r.max); this.raster(o.solo.r, o.solo.x || 0, o.solo.y || 0, M, L); return M; }
        const B = o.empty ? this.buf(R, "c", 0) : this.stack(o.layers || st.layers, R, c);
        (o.veils || []).forEach(function (v) { const M = this.buf(R, "m", v.r.fill / v.r.max); this.raster(v.r, v.x || 0, v.y || 0, M, L); this.into(B, R, "veil", { uM: M, oM: [0, 0], col: [v.c[0] / 255, v.c[1] / 255, v.c[2] / 255, v.a], inv: v.inv !== false }); this.free(M); }, this);
        return B;
    }

    /* ---------- the screen ---------- */

    // o: { comp: [r, g, b], solo, veils } what is shown besides the plain picture
    show(st, o) {
        o = o || {};
        const key = JSON.stringify([o.comp, o.solo && [o.solo.x, o.solo.y], (o.veils || []).map(function (v) { return [v.c, v.a, v.inv, v.x, v.y]; })]), was = this.opt, rs = function (q) { return q ? (q.solo ? [q.solo.r] : []).concat((q.veils || []).map(function (v) { return v.r; })) : []; };
        const a = rs(was), b = rs(o), same = was && was.key === key && a.length === b.length;
        let list = same && this.st && st.icc === this.st.icc && st.light === this.st.light && st.alt === this.st.alt ? diff(this.st, st) : null;
        if (list) { for (let i = 0; i < a.length && list; i++) { if (a[i] !== b[i]) { list = a[i].fill !== b[i].fill ? null : list.concat(rasterDiff(a[i], b[i])); } } }
        this.st = st;
        this.opt = Object.assign({}, o, { key: key });
        if (list && !list.length) { return false; }
        this.pages.forEach(function (p) {
            if (!list) { p.dirty = p.box; return; }
            const s = 1 << p.L;
            list.forEach(function (r) { const q = { x: Math.floor(r.x / s) - 1, y: Math.floor(r.y / s) - 1, w: 0, h: 0 }; q.w = Math.ceil((r.x + r.w) / s) + 1 - q.x; q.h = Math.ceil((r.y + r.h) / s) + 1 - q.y; const m = meet(q, p.box); if (m) { p.dirty = union(p.dirty, m); } });
        });
        return true;
    }
    page(L, tx, ty) {
        const key = L + "/" + tx + "/" + ty, gl = this.gl;
        let p = this.pages.get(key);
        if (!p) {
            p = { L: L, tx: tx, ty: ty, box: { x: tx * TILE - 1, y: ty * TILE - 1, w: TILE + 2, h: TILE + 2 }, x: tx * TILE - 1, y: ty * TILE - 1, w: TILE + 2, h: TILE + 2, tex: this.texture(TILE + 2, TILE + 2, "s"), fbo: gl.createFramebuffer() };
            gl.bindFramebuffer(gl.FRAMEBUFFER, p.fbo);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, p.tex, 0);
            p.dirty = p.box;
            this.pages.set(key, p);
        }
        p.used = this.clock;
        return p;
    }
    // m: document -> device pixels; z: how many device pixels a document pixel is wide
    draw(m, z, o) {
        const gl = this.gl, st = this.st, self = this;
        if (this.lost) { return; }
        this.clock++;
        const W = this.canvas.width, Ht = this.canvas.height;
        if (!st) { gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.clearColor(o.bg[0], o.bg[1], o.bg[2], 1); gl.clear(gl.COLOR_BUFFER_BIT); return; }
        const L = Math.max(0, Math.min(6, Math.floor(Math.log2(1 / z) + 1e-6))), s = 1 << L, n = TILE * s, inv = inverse(m);
        const p = [[0, 0], [W, 0], [W, Ht], [0, Ht]].map(function (q) { return [inv[0] * q[0] + inv[1] * q[1] + inv[2], inv[3] * q[0] + inv[4] * q[1] + inv[5]]; }), xs = p.map(function (q) { return q[0]; }), ys = p.map(function (q) { return q[1]; });
        const x0 = Math.max(0, Math.min.apply(null, xs)), y0 = Math.max(0, Math.min.apply(null, ys)), x1 = Math.min(st.w, Math.max.apply(null, xs)), y1 = Math.min(st.h, Math.max.apply(null, ys)), list = [];
        if (x1 > x0 && y1 > y0) { for (let ty = div(y0, n); ty <= div(y1 - 0.01, n); ty++) { for (let tx = div(x0, n); tx <= div(x1 - 0.01, n); tx++) { list.push(this.page(L, tx, ty)); } } }
        this.refresh(list.filter(function (q) { return q.dirty; }), L);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, W, Ht);
        gl.clearColor(o.bg[0], o.bg[1], o.bg[2], 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        list.forEach(function (q) {
            const X = q.tx * n, Y = q.ty * n, w = Math.min(n, st.w - X), h = Math.min(n, st.h - Y);
            self.use("screen", { uS: q.tex, box: [X, Y, w, h], tex: [1, 1, w / s, h / s], view: m, scr: [W, Ht], sz: [TILE + 2, TILE + 2], near: z >= 1 && o.near !== false, grid: !!o.grid && z >= 6, ca: o.ca || [1, 1, 1], cb: o.cb || [0.8, 0.8, 0.8], ck: o.ck || 8, co: [m[2], m[5]] });
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        });
        this.pages.forEach(function (q, k) { if (self.pages.size > 160 && self.clock - q.used > 60) { gl.deleteTexture(q.tex); gl.deleteFramebuffer(q.fbo); self.pages.delete(k); } });
        this.sweep();
    }
    // what turns the colours of a document with another profile into those of the screen
    eyes(icc) {
        const p = wide(icc), gl = this.gl;
        if (!p) { return null; }
        if (this.eye && this.eye.p === p) { return this.eye; }
        if (this.eye) { gl.deleteTexture(this.eye.tex); }
        const n = 1024, d = new Float32Array(n * 4), t = this.texture(n, 1, "p");
        for (let i = 0; i < n; i++) { for (let c = 0; c < 3; c++) { d[i * 4 + c] = p.curves[c][i]; } }
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, n, 1, gl.RGBA, gl.FLOAT, d);
        this.eye = { p: p, tex: t, m: p.m };
        return this.eye;
    }
    refresh(list, L) {
        const n = CHUNK / TILE, groups = new Map(), full = { x: 0, y: 0, w: Math.ceil(this.st.w / (1 << L)), h: Math.ceil(this.st.h / (1 << L)) }, self = this, o = this.opt, ch = o.comp || [1, 1, 1], P = this.eyes(this.st.icc);
        list.forEach(function (p) { const k = div(p.tx, n) + "/" + div(p.ty, n); if (!groups.has(k)) { groups.set(k, []); } groups.get(k).push(p); });
        groups.forEach(function (g) {
            const R = meet(g.reduce(function (u, p) { return union(u, p.dirty); }, null), full);
            if (R) {
                const B = self.compose(self.st, R, L, o);
                g.forEach(function (p) { const r = meet(p.dirty, R); if (r) { self.run("show", p, r, { uB: B, oB: self.off(p, B), ch: ch.map(Number), grey: !!o.solo, cms: !!P && ch.every(Boolean), pm: P ? P.m : [1, 0, 0, 0, 1, 0, 0, 0, 1], uC: P && P.tex }); } });
                self.free(B);
            }
            g.forEach(function (p) { p.dirty = null; });
        });
    }

    /* ---------- pixels back ---------- */

    // RGBA samples of a rectangle of the document in the document's depth; o as in compose, and level
    read(st, r, o) {
        o = o || {};
        const gl = this.gl, L = o.level || 0, max = o.max || st.max, deep = max > 255 && this.float, out = samples(max, r.w * r.h * 4);
        this.clock++;
        this.exact = deep;
        for (let y = 0; y < r.h; y += CHUNK) {
            for (let x = 0; x < r.w; x += CHUNK) {
                const R = { x: r.x + x, y: r.y + y, w: Math.min(CHUNK, r.w - x), h: Math.min(CHUNK, r.h - y) }, B = this.compose(st, R, L, o), T = deep ? B : this.run("copy", this.buf(R, "s"), R, { uS: B, oS: [0, 0] }), d = deep ? new Float32Array(R.w * R.h * 4) : new Uint8Array(R.w * R.h * 4);
                gl.bindFramebuffer(gl.FRAMEBUFFER, T.fbo);
                gl.readPixels(0, 0, R.w, R.h, gl.RGBA, deep ? gl.FLOAT : gl.UNSIGNED_BYTE, d);
                if (deep) { for (let i = 0; i < d.length; i++) { d[i] = d[i] * 65535 + 0.5; } }
                const k = max > 255 && !deep ? 257 : 1;
                for (let j = 0; j < R.h; j++) { const a = d.subarray(j * R.w * 4, (j + 1) * R.w * 4), to = ((y + j) * r.w + x) * 4; if (k === 1) { out.set(a, to); } else { for (let i = 0; i < a.length; i++) { out[to + i] = a[i] * k; } } }
                if (T !== B) { this.free(T); }
                this.free(B);
            }
        }
        this.exact = false;
        return out;
    }
}

function rasterDiff(a, b) { const out = []; b.tiles.forEach(function (t, k) { if (a.tiles.get(k) !== t) { out.push(k); } }); a.tiles.forEach(function (t, k) { if (!b.tiles.has(k)) { out.push(k); } }); return out.map(function (k) { return { x: ((k % 65536) - 32768) * TS, y: (Math.floor(k / 65536) - 32768) * TS, w: TS, h: TS }; }); }
// halves go away from zero, also when the sine of 30 degrees falls just short of one
function nearest(v) { return Math.sign(v) * Math.round(Math.abs(v) + 1e-6); }
// how far around a place its effects look
function need(fx) { return fx.reduce(function (n, f) { return Math.max(n, f.t === "bevel" ? f.size * 1.6 + (f.soft || 0) * 1.5 : f.t === "stroke" ? f.size : /over$/.test(f.t) ? 0 : (f.size || 0) * 1.6 + (f.dist || 0)); }, 0); }
// { g: [[4 values], [4 values]], r, g2, b }: this layer and the one below, 0..255
function flatIf(b) { const o = new Float32Array(32); [b.k, b.r, b.g, b.b].forEach(function (p, i) { const q = p || [[0, 0, 255, 255], [0, 0, 255, 255]]; for (let j = 0; j < 4; j++) { o[i * 8 + j] = q[0][j] / 255; o[i * 8 + 4 + j] = q[1][j] / 255; } }); return o; }
export { reach };
