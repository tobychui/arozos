/*
    Roofora - iso.js

    Isometric projection and the flat-shaded drawing primitives everything
    is built from. World units: a roof tile is 1 x 1, z is up (a building
    floor is FLOOR_H). The view can be turned in 90 degree steps; drawing
    happens in "rotated" space where the camera always looks from +X +Y,
    so the visible faces of a box are its top, its +Y face (lit, on the
    left of the screen) and its +X face (shaded, on the right).

    Colours are multiplied by the face shade and the ambient light of the
    time of day; results are cached per light level.
*/

export const TW = 64;
export const TH = 32;
export const ZS = 32;

const SHADE = { top: 1, left: 0.87, right: 0.73 };

export function hexToRgb(hex) {
    let h = hex.replace("#", "");
    if (h.length === 3) {
        h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    }
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(r, g, b) {
    const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
    return "#" + c(r) + c(g) + c(b);
}

export function mix(a, b, t) {
    const x = hexToRgb(a), y = hexToRgb(b);
    return rgbToHex(x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t);
}

export function shadeHex(hex, f) {
    const x = hexToRgb(hex);
    return rgbToHex(x[0] * f, x[1] * f, x[2] * f);
}

export class Proj {
    constructor() {
        this.W = 14;
        this.H = 14;
        this.rot = 0;
        this.zoom = 1;
        this.fx = 7;
        this.fy = 7;
        this.fz = 2;
        this.cw = 800;
        this.ch = 600;
        this.offY = 0;
    }

    //World point to rotated space
    r(x, y) {
        switch (this.rot) {
            case 1: return [this.H - y, x];
            case 2: return [this.W - x, this.H - y];
            case 3: return [y, this.W - x];
            default: return [x, y];
        }
    }

    //Rotated space back to world
    ir(X, Y) {
        switch (this.rot) {
            case 1: return [Y, this.H - X];
            case 2: return [this.W - X, this.H - Y];
            case 3: return [this.W - Y, X];
            default: return [X, Y];
        }
    }

    //Grid size in rotated space
    get RW() {
        return this.rot % 2 ? this.H : this.W;
    }

    get RH() {
        return this.rot % 2 ? this.W : this.H;
    }

    //Rotated space to screen
    pr(X, Y, z) {
        const f = this.r(this.fx, this.fy);
        const s = this.zoom;
        return [
            this.cw / 2 + ((X - Y) - (f[0] - f[1])) * (TW / 2) * s,
            this.ch / 2 + this.offY + ((X + Y) - (f[0] + f[1])) * (TH / 2) * s - (z - this.fz) * ZS * s
        ];
    }

    //World to screen
    p(x, y, z) {
        const R = this.r(x, y);
        return this.pr(R[0], R[1], z);
    }

    //Screen delta to world delta on the ground plane
    screenDelta(dx, dy) {
        const s = this.zoom;
        const a = dx / ((TW / 2) * s);
        const b = dy / ((TH / 2) * s);
        const dX = (a + b) / 2, dY = (b - a) / 2;
        //Rotate the delta back
        switch (this.rot) {
            case 1: return [dY, -dX];
            case 2: return [-dX, -dY];
            case 3: return [-dY, dX];
            default: return [dX, dY];
        }
    }
}

export class Painter {
    constructor(ctx, proj) {
        this.ctx = ctx;
        this.P = proj;
        this.light = [1, 1, 1];
        this.lightKey = "";
        this.cache = new Map();
        this.ghost = null;
        this.track = null;
        this.alpha = 1;
    }

    setLight(rgb) {
        const key = rgb.map((v) => Math.round(v * 40)).join(",");
        if (key !== this.lightKey) {
            this.lightKey = key;
            this.light = rgb;
            this.cache.clear();
        }
    }

    //Shaded, lit colour string; raw skips the ambient (glowing things)
    col(hex, face = "top", raw = false) {
        if (this.ghost) {
            hex = this.ghost;
        }
        const key = hex + face + (raw ? "r" : "");
        let c = this.cache.get(key);
        if (!c) {
            const v = hexToRgb(hex);
            const f = typeof face === "number" ? face : SHADE[face] || 1;
            const L = raw ? [1, 1, 1] : this.light;
            c = "rgb(" + Math.round(Math.min(255, v[0] * f * L[0])) + "," + Math.round(Math.min(255, v[1] * f * L[1])) + "," + Math.round(Math.min(255, v[2] * f * L[2])) + ")";
            this.cache.set(key, c);
        }
        return c;
    }

    _grow(pts) {
        const t = this.track;
        if (!t) {
            return;
        }
        for (const q of pts) {
            if (q[0] < t[0]) t[0] = q[0];
            if (q[1] < t[1]) t[1] = q[1];
            if (q[0] > t[2]) t[2] = q[0];
            if (q[1] > t[3]) t[3] = q[1];
        }
    }

    poly(pts, fill) {
        const c = this.ctx;
        c.fillStyle = fill;
        c.beginPath();
        c.moveTo(pts[0][0], pts[0][1]);
        for (let i = 1; i < pts.length; i++) {
            c.lineTo(pts[i][0], pts[i][1]);
        }
        c.closePath();
        c.fill();
        this._grow(pts);
    }

    //Footprint of a world box in rotated space
    _rbox(x0, y0, x1, y1) {
        const a = this.P.r(x0, y0), b = this.P.r(x1, y1);
        return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
    }

    /*
        Axis aligned box. color: hex or {top, left, right}. opts.faces can
        switch faces off ({top:false}); opts.raw draws unlit (glows).
    */
    box(x0, y0, z0, x1, y1, z1, color, opts) {
        const [X0, Y0, X1, Y1] = this._rbox(x0, y0, x1, y1);
        this.rbox(X0, Y0, z0, X1, Y1, z1, color, opts);
    }

    rbox(X0, Y0, z0, X1, Y1, z1, color, opts) {
        const P = this.P;
        const ct = typeof color === "string" ? color : color.top;
        const cl = typeof color === "string" ? color : color.left || color.top;
        const cr = typeof color === "string" ? color : color.right || color.left || color.top;
        const raw = opts && opts.raw;
        const faces = (opts && opts.faces) || {};
        if (faces.left !== false && z1 > z0) {
            this.poly([P.pr(X0, Y1, z0), P.pr(X1, Y1, z0), P.pr(X1, Y1, z1), P.pr(X0, Y1, z1)], this.col(cl, "left", raw));
        }
        if (faces.right !== false && z1 > z0) {
            this.poly([P.pr(X1, Y0, z0), P.pr(X1, Y1, z0), P.pr(X1, Y1, z1), P.pr(X1, Y0, z1)], this.col(cr, "right", raw));
        }
        if (faces.top !== false) {
            this.poly([P.pr(X0, Y0, z1), P.pr(X1, Y0, z1), P.pr(X1, Y1, z1), P.pr(X0, Y1, z1)], this.col(ct, "top", raw));
        }
    }

    //Flat quad at height z (world coords)
    quad(x0, y0, x1, y1, z, color, face = "top", raw = false) {
        const [X0, Y0, X1, Y1] = this._rbox(x0, y0, x1, y1);
        const P = this.P;
        this.poly([P.pr(X0, Y0, z), P.pr(X1, Y0, z), P.pr(X1, Y1, z), P.pr(X0, Y1, z)], this.col(color, face, raw));
    }

    //Vertical cylinder: side as a band, top as an ellipse
    cyl(cx, cy, z0, r, h, color, topColor) {
        const P = this.P;
        const c = this.ctx;
        const base = P.p(cx, cy, z0);
        const top = P.p(cx, cy, z0 + h);
        const rx = r * (TW / 2) * P.zoom * 1.414;
        const ry = rx / 2;
        //Side: left half lit, right half shaded
        c.fillStyle = this.col(color, "left");
        c.beginPath();
        c.ellipse(base[0], base[1], rx, ry, 0, 0, Math.PI, false);
        c.lineTo(top[0] - rx, top[1]);
        c.ellipse(top[0], top[1], rx, ry, 0, Math.PI, 0, true);
        c.closePath();
        c.fill();
        c.fillStyle = this.col(color, "right");
        c.beginPath();
        c.ellipse(base[0], base[1], rx, ry, 0, 0, Math.PI / 2, false);
        c.lineTo(top[0], top[1] + ry);
        c.ellipse(top[0], top[1], rx, ry, 0, Math.PI / 2, 0, true);
        c.closePath();
        c.fill();
        c.fillStyle = this.col(topColor || color, "top");
        c.beginPath();
        c.ellipse(top[0], top[1], rx, ry, 0, 0, Math.PI * 2);
        c.fill();
        this._grow([[base[0] - rx, base[1] + ry], [top[0] + rx, top[1] - ry]]);
    }

    //Flat ellipse lying on the ground (shadows, pond water, plates)
    disc(cx, cy, z, r, color, alpha = 1, raw = false) {
        const P = this.P;
        const c = this.ctx;
        const p = P.p(cx, cy, z);
        const rx = r * (TW / 2) * P.zoom * 1.414;
        c.globalAlpha = alpha * this.alpha;
        c.fillStyle = typeof color === "string" && color[0] === "#" ? this.col(color, "top", raw) : color;
        c.beginPath();
        c.ellipse(p[0], p[1], rx, rx / 2, 0, 0, Math.PI * 2);
        c.fill();
        c.globalAlpha = this.alpha;
    }

    shadow(cx, cy, z, r, alpha = 0.18) {
        if (this.ghost) {
            return;
        }
        this.disc(cx, cy, z, r, "rgba(20,40,50,1)", alpha);
    }

    //Screen facing ball (leaves, heads of flowers, fruit)
    ball(cx, cy, z, r, color, raw = false) {
        const P = this.P;
        const c = this.ctx;
        const p = P.p(cx, cy, z);
        const rr = r * (TW / 2) * P.zoom;
        c.fillStyle = this.col(color, "top", raw);
        c.beginPath();
        c.arc(p[0], p[1], rr, 0, Math.PI * 2);
        c.fill();
        if (rr > 2.5) {
            c.fillStyle = this.col(color, "right", raw);
            c.beginPath();
            c.arc(p[0], p[1], rr, -0.2, Math.PI * 0.85);
            c.arc(p[0] - rr * 0.18, p[1] - rr * 0.18, rr * 0.82, Math.PI * 0.85, -0.2, true);
            c.fill();
        }
        this._grow([[p[0] - rr, p[1] - rr], [p[0] + rr, p[1] + rr]]);
    }

    line(x0, y0, z0, x1, y1, z1, width, color, raw = false) {
        const P = this.P;
        const a = P.p(x0, y0, z0), b = P.p(x1, y1, z1);
        const c = this.ctx;
        c.strokeStyle = this.col(color, "left", raw);
        c.lineWidth = Math.max(0.6, width * P.zoom);
        c.lineCap = "round";
        c.beginPath();
        c.moveTo(a[0], a[1]);
        c.lineTo(b[0], b[1]);
        c.stroke();
        this._grow([a, b]);
    }

    //Thin vertical post
    post(x, y, z0, h, w, color) {
        this.box(x - w / 2, y - w / 2, z0, x + w / 2, y + w / 2, z0 + h, color);
    }

    //Soft additive glow (lamps, lit windows at night)
    glow(x, y, z, r, rgb, strength) {
        if (strength <= 0.02 || this.ghost) {
            return;
        }
        const P = this.P;
        const c = this.ctx;
        const p = P.p(x, y, z);
        const rr = r * TW * P.zoom;
        const g = c.createRadialGradient(p[0], p[1], 0, p[0], p[1], rr);
        g.addColorStop(0, "rgba(" + rgb + "," + (0.55 * strength).toFixed(3) + ")");
        g.addColorStop(1, "rgba(" + rgb + ",0)");
        const prev = c.globalCompositeOperation;
        c.globalCompositeOperation = "lighter";
        c.fillStyle = g;
        c.beginPath();
        c.arc(p[0], p[1], rr, 0, Math.PI * 2);
        c.fill();
        c.globalCompositeOperation = prev;
    }

    //A quad on the +Y (left) or +X (right) wall plane of rotated space
    wallQuad(face, X, Y, a0, a1, z0, z1, color, raw = false) {
        const P = this.P;
        let pts;
        if (face === "left") {
            pts = [P.pr(a0, Y, z0), P.pr(a1, Y, z0), P.pr(a1, Y, z1), P.pr(a0, Y, z1)];
        } else {
            pts = [P.pr(X, a0, z0), P.pr(X, a1, z0), P.pr(X, a1, z1), P.pr(X, a0, z1)];
        }
        this.poly(pts, this.col(color, face, raw));
    }
}
