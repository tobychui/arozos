/*
    Roofora - models.js

    Flat shaded blocky models for every roof item, the old clutter, crops,
    residents and animals. A model adds its parts to a Batch in the cell's
    local coordinates (0..1 across the tile, z up from the roof); the batch
    sorts the parts back to front for the current view rotation, so models
    look right from all four sides.
*/

import { TW } from "./iso.js";
import { mix } from "./iso.js";
import { CROPS, ITEMS } from "./data.js";
import { hash01 } from "./rng.js";

export const C = {
    wood: "#d0a774", woodDark: "#a87f52", woodLight: "#e3c393",
    soil: "#7d5a3f", soilDark: "#664832",
    leaf: "#68c46c", leafDark: "#47a75a", leafLight: "#9ad97a",
    metal: "#c9cfd2", metalDark: "#9fa8ad", steel: "#808b92",
    white: "#f4f5f1", red: "#ec6b5e", water: "#7fc6ea", glass: "#cfeff1",
    stone: "#d3cdc1", stoneDark: "#b8b1a4", pot: "#dc8d62",
    cushion: "#ee9a8f", yellow: "#f6cf55", brown: "#8a6446", junk: "#b6bcbf", rust: "#b9875f",
    wilt: "#c9b86c"
};

/* ------------------------------------------------------------ batch */

export class Batch {
    constructor(pt) {
        this.pt = pt;
        this.ops = [];
        this.ox = 0;
        this.oy = 0;
        this.oz = 0;
    }

    at(x, y, z) {
        this.ox = x;
        this.oy = y;
        this.oz = z;
        return this;
    }

    _d(cx, cy) {
        const R = this.pt.P.r(this.ox + cx, this.oy + cy);
        return R[0] + R[1];
    }

    box(x0, y0, z0, x1, y1, z1, color, opts) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d((x0 + x1) / 2, (y0 + y1) / 2), z: z0, f: () => pt.box(ox + x0, oy + y0, oz + z0, ox + x1, oy + y1, oz + z1, color, opts) });
    }

    //Box centred at (cx, cy) with half sizes
    cbox(cx, cy, z0, hx, hy, h, color, opts) {
        this.box(cx - hx, cy - hy, z0, cx + hx, cy + hy, z0 + h, color, opts);
    }

    ball(cx, cy, z, r, color, raw) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d(cx, cy) + 0.001, z, f: () => pt.ball(ox + cx, oy + cy, oz + z, r, color, raw) });
    }

    cyl(cx, cy, z0, r, h, color, top) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d(cx, cy), z: z0, f: () => pt.cyl(ox + cx, oy + cy, oz + z0, r, h, color, top) });
    }

    disc(cx, cy, z, r, color, alpha, raw) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d(cx, cy) - 0.6, z, f: () => pt.disc(ox + cx, oy + cy, oz + z, r, color, alpha, raw) });
    }

    line(x0, y0, z0, x1, y1, z1, w, color, raw) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d((x0 + x1) / 2, (y0 + y1) / 2) + 0.002, z: Math.min(z0, z1), f: () => pt.line(ox + x0, oy + y0, oz + z0, ox + x1, oy + y1, oz + z1, w, color, raw) });
    }

    post(x, y, z0, h, w, color) {
        this.cbox(x, y, z0, w / 2, w / 2, h, color);
    }

    quad(x0, y0, x1, y1, z, color, raw) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d((x0 + x1) / 2, (y0 + y1) / 2) - 0.5, z, f: () => pt.quad(ox + x0, oy + y0, ox + x1, oy + y1, oz + z, color, "top", raw) });
    }

    glow(cx, cy, z, r, rgb, s) {
        const ox = this.ox, oy = this.oy, oz = this.oz, pt = this.pt;
        this.ops.push({ d: this._d(cx, cy) + 0.01, z: z + 5, f: () => pt.glow(ox + cx, oy + cy, oz + z, r, rgb, s) });
    }

    //Arbitrary draw call at a depth
    custom(cx, cy, z, fn) {
        this.ops.push({ d: this._d(cx, cy), z, f: fn });
    }

    flush() {
        this.ops.sort((a, b) => a.d - b.d || a.z - b.z);
        for (const o of this.ops) {
            o.f();
        }
        this.ops.length = 0;
    }
}

/* ------------------------------------------------------------ crops */

const SPOTS = {
    small: [[0.36, 0.36], [0.64, 0.36], [0.36, 0.64], [0.64, 0.64]],
    bed: [[0.28, 0.32], [0.5, 0.32], [0.72, 0.32], [0.28, 0.68], [0.5, 0.68], [0.72, 0.68]],
    glass: [[0.3, 0.35], [0.5, 0.35], [0.7, 0.35], [0.3, 0.65], [0.5, 0.65], [0.7, 0.65]]
};

function leafCol(base, wilt) {
    return wilt > 0 ? mix(base, C.wilt, Math.min(0.8, wilt)) : base;
}

export function drawCrop(b, it, z, plot, ctx) {
    const crop = CROPS[it.crop];
    if (!crop) {
        return;
    }
    const g = Math.max(0.05, Math.min(1, it.growth));
    const wilt = it.moist < 0.15 ? 1 - it.moist / 0.15 : 0;
    const leaf = leafCol(C.leaf, wilt), leafD = leafCol(C.leafDark, wilt), leafL = leafCol(C.leafLight, wilt);
    const spots = SPOTS[plot] || SPOTS.small;
    const ripe = g >= 1;
    const sway = ctx.wind ? Math.sin(ctx.t * 3 + it.growth * 9) * 0.01 : 0;
    spots.forEach(([sx, sy], k) => {
        const j = (hash01(k, it.crop.length) - 0.5) * 0.04;
        const x = sx + j + sway, y = sy - j;
        switch (crop.kind) {
            case "leafy": {
                const r = 0.045 + 0.075 * g;
                b.ball(x, y, z + r * 0.7, r, ripe ? leafL : leaf);
                b.ball(x - r * 0.3, y + r * 0.3, z + r * 0.5, r * 0.75, leafD);
                break;
            }
            case "root": {
                const h = 0.05 + 0.13 * g;
                b.cbox(x - 0.02, y, z, 0.012, 0.012, h, leaf);
                b.cbox(x + 0.02, y + 0.01, z, 0.012, 0.012, h * 0.8, leafD);
                if (g > 0.55) {
                    b.ball(x, y, z + 0.02, 0.035 + 0.02 * g, crop.color);
                }
                break;
            }
            case "herb": {
                const r = 0.03 + 0.045 * g;
                b.ball(x, y, z + r, r, leafD);
                b.ball(x + 0.03, y - 0.02, z + r * 1.6, r * 0.8, leaf);
                b.ball(x - 0.03, y + 0.02, z + r * 1.4, r * 0.75, crop.id === "mint" ? leafL : leaf);
                break;
            }
            case "flower": {
                b.ball(x, y, z + 0.04, 0.03 + 0.03 * g, leafD);
                const h = 0.06 + 0.12 * g;
                b.cbox(x - 0.02, y, z + 0.03, 0.01, 0.01, h, leaf);
                b.cbox(x + 0.02, y + 0.01, z + 0.03, 0.01, 0.01, h * 0.85, leaf);
                if (g > 0.45) {
                    b.cbox(x - 0.02, y, z + 0.03 + h, 0.014, 0.014, 0.05, crop.color);
                    b.cbox(x + 0.02, y + 0.01, z + 0.03 + h * 0.85, 0.014, 0.014, 0.05, crop.color);
                }
                break;
            }
            case "vine": {
                if (k % 2) {
                    return;
                }
                const h = 0.12 + 0.36 * g;
                b.post(x, y, z, 0.48, 0.018, C.woodDark);
                for (let s = 0; s < 3; s++) {
                    const zz = z + 0.06 + (h - 0.06) * (s / 2);
                    b.ball(x + (s % 2 ? 0.04 : -0.04), y, zz, 0.04 + 0.03 * g, s % 2 ? leaf : leafD);
                }
                if (g > 0.7) {
                    const col = mix("#8fcf5a", crop.color, Math.min(1, (g - 0.7) / 0.3));
                    b.ball(x + 0.05, y + 0.04, z + h * 0.55, 0.028, col);
                    b.ball(x - 0.04, y + 0.05, z + h * 0.8, 0.026, col);
                }
                break;
            }
            case "pole": {
                if (k % 2) {
                    return;
                }
                const h = 0.12 + 0.42 * g;
                b.post(x, y, z, 0.58, 0.016, C.woodDark);
                for (let s = 0; s < 4; s++) {
                    const zz = z + 0.04 + (h - 0.04) * (s / 3);
                    b.ball(x + (s % 2 ? 0.03 : -0.03), y + 0.01, zz, 0.032 + 0.02 * g, s % 2 ? leafL : leaf);
                }
                if (g > 0.75) {
                    b.cbox(x + 0.05, y + 0.03, z + h * 0.45, 0.01, 0.01, 0.08, "#b6e07a");
                    b.cbox(x - 0.05, y + 0.03, z + h * 0.7, 0.01, 0.01, 0.07, "#b6e07a");
                }
                break;
            }
            case "berry": {
                const r = 0.04 + 0.04 * g;
                b.ball(x, y, z + r * 0.6, r, leaf);
                b.ball(x + 0.03, y + 0.03, z + r * 0.4, r * 0.7, leafD);
                if (g > 0.65) {
                    const col = mix("#f2f0d0", crop.color, Math.min(1, (g - 0.65) / 0.35));
                    b.ball(x + 0.04, y + 0.05, z + 0.02, 0.022, col);
                    b.ball(x - 0.04, y + 0.04, z + 0.03, 0.02, col);
                }
                break;
            }
            case "bush": {
                const r = 0.05 + 0.065 * g;
                b.ball(x, y, z + r, r, leafD);
                b.ball(x + 0.02, y + 0.02, z + r * 1.4, r * 0.7, leaf);
                if (g > 0.7) {
                    const col = mix("#7fc35a", crop.color, Math.min(1, (g - 0.7) / 0.3));
                    b.cbox(x + 0.04, y + 0.05, z + r * 0.6, 0.016, 0.016, 0.05, col);
                    b.cbox(x - 0.05, y + 0.03, z + r * 0.9, 0.016, 0.016, 0.05, col);
                }
                break;
            }
            case "gourd": {
                if (k !== 1 && k !== 4) {
                    b.ball(x, y, z + 0.03, 0.03 + 0.04 * g, leaf);
                    return;
                }
                b.ball(x, y, z + 0.04, 0.05, leafD);
                if (g > 0.4) {
                    const s = 0.04 + 0.08 * (g - 0.4) / 0.6;
                    const col = mix("#a8c860", crop.color, Math.min(1, (g - 0.4) / 0.6));
                    b.cbox(x + 0.02, y + 0.05, z, s, s * 0.9, s * 1.3, col);
                }
                break;
            }
            case "tall": {
                const h = 0.1 + 0.48 * g;
                b.post(x, y, z, h, 0.02, leafD);
                b.ball(x + 0.03, y, z + h * 0.45, 0.03 + 0.02 * g, leaf);
                if (g > 0.55) {
                    b.ball(x, y + 0.02, z + h + 0.02, 0.05 + 0.03 * g, crop.color);
                    b.ball(x, y + 0.03, z + h + 0.02, 0.025, C.brown);
                }
                break;
            }
            default:
                b.ball(x, y, z + 0.05, 0.05 * g + 0.03, leaf);
        }
        if ((it.pest || 0) > 0 && k < 3) {
            b.ball(x + 0.02, y + 0.03, z + 0.08, 0.01, "#3b3b2e");
            b.ball(x - 0.03, y + 0.01, z + 0.1, 0.009, "#3b3b2e");
        }
    });
}

function drawTree(b, cx, cy, z, g, fruit, ctx, big) {
    const s = big ? 1.4 : 1;
    const h = (0.18 + 0.5 * g) * s;
    b.post(cx, cy, z, h, 0.07 * s, "#8a6446");
    const c1 = (0.12 + 0.24 * g) * s;
    const sway = ctx.wind ? Math.sin(ctx.t * 2.2 + cx * 7) * 0.02 : 0;
    const green = big ? "#55b866" : "#62c26a";
    b.cbox(cx + sway, cy, z + h - c1 * 0.3, c1, c1, c1 * 1.5, green);
    if (g > 0.55) {
        const c2 = c1 * 0.62;
        b.cbox(cx + c1 * 0.55 + sway, cy - c1 * 0.4, z + h + c1 * 0.5, c2, c2, c2 * 1.4, "#4fae5f");
        b.cbox(cx - c1 * 0.5 + sway, cy + c1 * 0.5, z + h + c1 * 0.2, c2 * 0.9, c2 * 0.9, c2 * 1.3, "#72cc78");
    }
    if (fruit && g >= 0.85) {
        const n = Math.round(2 + (g - 0.85) * 26);
        for (let i = 0; i < n; i++) {
            const a = hash01(i, 3) * Math.PI * 2;
            const fz = z + h + hash01(i, 5) * c1 * 1.1;
            b.ball(cx + Math.cos(a) * c1 * 0.95 + sway, cy + Math.sin(a) * c1 * 0.95, fz, 0.03 * s, fruit);
        }
    }
}

/* ------------------------------------------------------------ items */

function soilTop(b, x0, y0, x1, y1, z, moist) {
    b.box(x0, y0, z - 0.02, x1, y1, z, moist > 0.5 ? C.soilDark : C.soil, { faces: { left: false, right: false } });
}

const MODELS = {
    hatch(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.28, 0.28, 0.5, "#dfe2e2");
        b.cbox(0.5, 0.5, 0.5, 0.33, 0.33, 0.05, "#bfc6c9");
        b.cbox(0.5, 0.78, 0.02, 0.12, 0.012, 0.34, ctx.owned ? "#d9a26b" : "#9aa3a8");
        if (ctx.night > 0.3) {
            b.glow(0.5, 0.8, 0.42, 0.25, "255,214,150", ctx.night * 0.8);
        }
    },
    planter(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.38, 0.38, 0.22, C.wood);
        soilTop(b, 0.15, 0.15, 0.85, 0.85, 0.22, it.moist || 0);
        if (it.crop) {
            drawCrop(b, it, 0.22, "small", ctx);
        }
    },
    bed(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.44, 0.44, 0.32, C.woodDark);
        soilTop(b, 0.09, 0.09, 0.91, 0.91, 0.32, it.moist || 0);
        if (it.crop) {
            drawCrop(b, it, 0.32, "bed", ctx);
        }
    },
    greenhouse(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.44, 0.44, 0.12, C.woodDark);
        soilTop(b, 0.1, 0.1, 0.9, 0.9, 0.12, it.moist || 0);
        if (it.crop) {
            drawCrop(b, it, 0.12, "glass", ctx);
        }
        b.custom(0.95, 0.95, 2, () => {
            const pt = b.pt;
            const a = pt.alpha;
            pt.ctx.globalAlpha = 0.42 * a;
            pt.box(b.ox + 0.06, b.oy + 0.06, b.oz + 0.12, b.ox + 0.94, b.oy + 0.94, b.oz + 0.72, C.glass);
            pt.ctx.globalAlpha = 0.6 * a;
            pt.box(b.ox + 0.06, b.oy + 0.3, b.oz + 0.72, b.ox + 0.94, b.oy + 0.7, b.oz + 0.86, "#e6f7f8");
            pt.ctx.globalAlpha = a;
        });
        for (const [px, py] of [[0.06, 0.94], [0.94, 0.94], [0.94, 0.06]]) {
            b.custom(px + 0.05, py + 0.05, 3, () => b.pt.box(b.ox + px - 0.015, b.oy + py - 0.015, b.oz + 0.12, b.ox + px + 0.015, b.oy + py + 0.015, b.oz + 0.72, C.white));
        }
    },
    treeplot(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.27, 0.27, 0.22, "#c08a5a");
        soilTop(b, 0.25, 0.25, 0.75, 0.75, 0.22, it.moist || 0);
        const crop = it.crop ? CROPS[it.crop] : null;
        drawTree(b, 0.5, 0.5, 0.22, it.crop ? Math.max(0.12, it.growth) : 0.08, crop ? crop.color : null, ctx, false);
    },
    barrel(b, it, ctx) {
        b.cyl(0.5, 0.5, 0, 0.2, 0.46, "#5d9fc8", "#4a87ad");
        b.cyl(0.5, 0.5, 0.46, 0.21, 0.03, "#7fb6d8");
        if (it.leak) {
            b.ball(0.5, 0.75, 0.05 + ((ctx.t * 0.7) % 0.2), 0.02, C.water);
        }
    },
    tank(b, it, ctx) {
        for (const [px, py] of [[0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]]) {
            b.post(px, py, 0, 0.2, 0.05, C.steel);
        }
        b.cyl(0.5, 0.5, 0.2, 0.36, 0.72, "#dce3e6", "#c5cfd3");
        b.cyl(0.5, 0.5, 0.92, 0.2, 0.06, "#b8c2c7");
        b.custom(0.9, 0.9, 1, () => {
            const P = b.pt.P;
            const p0 = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 0.45);
            b.pt.ctx.fillStyle = b.pt.col("#8cc8e8", "left");
            const rx = 0.36 * (TW / 2) * P.zoom * 1.414;
            b.pt.ctx.beginPath();
            b.pt.ctx.ellipse(p0[0], p0[1], rx, rx / 2, 0, 0.2, Math.PI - 0.2);
            b.pt.ctx.lineTo(p0[0] - rx * 0.95, p0[1] + rx * 0.05);
            b.pt.ctx.fill();
        });
        if (it.leak) {
            b.ball(0.5, 0.86, 0.15 + ((ctx.t * 0.7) % 0.2), 0.025, C.water);
        }
    },
    windpump(b, it, ctx) {
        b.line(0.25, 0.25, 0, 0.5, 0.5, 1.2, 0.035, C.steel);
        b.line(0.75, 0.25, 0, 0.5, 0.5, 1.2, 0.035, C.steel);
        b.line(0.25, 0.75, 0, 0.5, 0.5, 1.2, 0.035, C.steel);
        b.line(0.75, 0.75, 0, 0.5, 0.5, 1.2, 0.035, C.steel);
        b.cbox(0.5, 0.5, 0, 0.12, 0.12, 0.15, C.metalDark);
        b.custom(0.6, 0.6, 2, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const hub = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 1.22);
            const R = 0.36 * (TW / 2) * P.zoom * 1.2;
            const a0 = ctx.t * (ctx.wind ? 4 : 1.6);
            c.fillStyle = b.pt.col(C.white, "left");
            for (let k = 0; k < 6; k++) {
                const a = a0 + (k * Math.PI) / 3;
                c.beginPath();
                c.moveTo(hub[0], hub[1]);
                c.lineTo(hub[0] + Math.cos(a) * R * 0.7, hub[1] + Math.sin(a) * R);
                c.lineTo(hub[0] + Math.cos(a + 0.35) * R * 0.7, hub[1] + Math.sin(a + 0.35) * R);
                c.fill();
            }
            c.fillStyle = b.pt.col(C.red, "left");
            c.beginPath();
            c.arc(hub[0], hub[1], Math.max(1.5, 3 * P.zoom), 0, Math.PI * 2);
            c.fill();
        });
    },
    stove(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.24, 0.18, 0.34, "#8d949a");
        b.cbox(0.5, 0.5, 0.34, 0.25, 0.19, 0.02, "#5e656b");
        b.cyl(0.42, 0.5, 0.36, 0.08, 0.08, "#c9cfd2");
        b.post(0.18, 0.22, 0, 0.62, 0.03, C.woodDark);
        b.post(0.82, 0.22, 0, 0.62, 0.03, C.woodDark);
        b.box(0.12, 0.12, 0.6, 0.88, 0.42, 0.66, { top: "#f08f7a", left: "#f4f1ea", right: "#e0dbd0" });
    },
    kitchen(b, it, ctx) {
        b.box(0.1, 0.15, 0, 0.9, 0.55, 0.44, "#ece7dc");
        b.box(0.08, 0.13, 0.44, 0.92, 0.57, 0.48, "#7d858b");
        b.cbox(0.3, 0.33, 0.48, 0.1, 0.1, 0.03, "#3f4448");
        b.cyl(0.66, 0.34, 0.48, 0.08, 0.1, "#c9cfd2");
        b.cbox(0.5, 0.25, 0.48, 0.3, 0.06, 0.3, "#f3f1ec");
        b.cyl(0.3, 0.78, 0, 0.07, 0.26, C.woodDark, C.wood);
        b.cyl(0.62, 0.78, 0, 0.07, 0.26, C.woodDark, C.wood);
        if (ctx.night > 0.3) {
            b.glow(0.5, 0.4, 0.7, 0.4, "255,220,160", ctx.night * 0.7);
        }
    },
    compost(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.27, 0.27, 0.42, "#6f9450");
        for (let k = 0; k < 3; k++) {
            b.cbox(0.5, 0.5, 0.1 + k * 0.12, 0.275, 0.275, 0.02, "#5d7f43", { faces: { top: false } });
        }
        b.cbox(0.5, 0.5, 0.42, 0.24, 0.24, 0.01, (it.stock || 0) >= 1 ? "#5a3e2b" : "#7a8f62");
    },
    workbench(b, it, ctx) {
        for (const [px, py] of [[0.18, 0.3], [0.82, 0.3], [0.18, 0.68], [0.82, 0.68]]) {
            b.post(px, py, 0, 0.36, 0.05, C.woodDark);
        }
        b.box(0.12, 0.24, 0.36, 0.88, 0.74, 0.42, C.wood);
        b.cbox(0.3, 0.45, 0.42, 0.08, 0.05, 0.06, C.steel);
        b.cbox(0.62, 0.52, 0.42, 0.12, 0.08, 0.04, "#e3c08b");
        b.box(0.14, 0.26, 0.1, 0.86, 0.72, 0.13, C.woodDark);
    },
    bench(b, it, ctx) {
        b.post(0.2, 0.5, 0, 0.16, 0.06, C.steel);
        b.post(0.8, 0.5, 0, 0.16, 0.06, C.steel);
        b.box(0.12, 0.38, 0.16, 0.88, 0.62, 0.21, C.wood);
        b.box(0.12, 0.36, 0.21, 0.88, 0.4, 0.42, C.woodDark);
    },
    table(b, it, ctx) {
        b.post(0.3, 0.5, 0, 0.3, 0.05, C.woodDark);
        b.post(0.7, 0.5, 0, 0.3, 0.05, C.woodDark);
        b.box(0.14, 0.3, 0.3, 0.86, 0.7, 0.35, C.wood);
        b.box(0.14, 0.12, 0.16, 0.86, 0.22, 0.2, C.woodLight);
        b.box(0.14, 0.78, 0.16, 0.86, 0.88, 0.2, C.woodLight);
        b.cyl(0.42, 0.48, 0.35, 0.05, 0.03, C.white);
    },
    nook(b, it, ctx) {
        b.box(0.12, 0.12, 0, 0.88, 0.45, 0.2, "#e9e0d2");
        b.box(0.12, 0.12, 0.2, 0.88, 0.45, 0.27, C.cushion);
        b.box(0.12, 0.12, 0.27, 0.88, 0.22, 0.5, "#e7a29a");
        b.box(0.6, 0.55, 0, 0.88, 0.88, 0.55, C.woodDark);
        const books = ["#6cb7e0", "#f2c14e", "#e36d6d", "#8ccf8e"];
        books.forEach((col, k) => b.box(0.62, 0.58 + k * 0.07, 0.3, 0.86, 0.64 + k * 0.07, 0.48 - (k % 2) * 0.04, col));
    },
    hammock(b, it, ctx) {
        b.post(0.15, 0.5, 0, 0.5, 0.05, C.woodDark);
        b.post(0.85, 0.5, 0, 0.5, 0.05, C.woodDark);
        b.custom(0.5, 0.5, 0.3, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const a = P.p(b.ox + 0.15, b.oy + 0.42, b.oz + 0.42), d = P.p(b.ox + 0.85, b.oy + 0.42, b.oz + 0.42);
            const e = P.p(b.ox + 0.85, b.oy + 0.58, b.oz + 0.42), f = P.p(b.ox + 0.15, b.oy + 0.58, b.oz + 0.42);
            const mid = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 0.16);
            c.fillStyle = b.pt.col("#f3b36a", "left");
            c.beginPath();
            c.moveTo(a[0], a[1]);
            c.quadraticCurveTo(mid[0], mid[1] + 6 * P.zoom, d[0], d[1]);
            c.lineTo(e[0], e[1]);
            c.quadraticCurveTo(mid[0], mid[1] + 10 * P.zoom, f[0], f[1]);
            c.closePath();
            c.fill();
        });
    },
    parasol(b, it, ctx) {
        b.post(0.5, 0.5, 0, 0.8, 0.03, C.white);
        b.custom(0.5, 0.5, 0.8, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const top = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 0.92);
            const rim = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 0.72);
            const rx = 0.46 * (TW / 2) * P.zoom * 1.414;
            for (let k = 0; k < 8; k++) {
                const a0 = (k / 8) * Math.PI * 2, a1 = ((k + 1) / 8) * Math.PI * 2;
                c.fillStyle = b.pt.col(k % 2 ? C.white : "#f28b82", Math.sin((a0 + a1) / 2) > 0 ? "left" : "top");
                c.beginPath();
                c.moveTo(top[0], top[1]);
                c.lineTo(rim[0] + Math.cos(a0) * rx, rim[1] + Math.sin(a0) * rx / 2);
                c.lineTo(rim[0] + Math.cos(a1) * rx, rim[1] + Math.sin(a1) * rx / 2);
                c.fill();
            }
        });
        b.cbox(0.25, 0.72, 0, 0.08, 0.08, 0.2, C.white);
    },
    pergola(b, it, ctx) {
        for (const [px, py] of [[0.12, 0.12], [0.88, 0.12], [0.12, 0.88], [0.88, 0.88]]) {
            b.post(px, py, 0, 0.82, 0.06, C.woodDark);
        }
        b.box(0.06, 0.1, 0.82, 0.94, 0.16, 0.88, C.wood);
        b.box(0.06, 0.84, 0.82, 0.94, 0.9, 0.88, C.wood);
        for (let k = 0; k < 4; k++) {
            b.box(0.1 + k * 0.25, 0.06, 0.88, 0.16 + k * 0.25, 0.94, 0.92, C.woodLight);
        }
        b.box(0.08, 0.08, 0.92, 0.5, 0.5, 0.98, C.leaf);
        b.box(0.5, 0.45, 0.92, 0.92, 0.92, 0.97, C.leafDark);
        b.ball(0.12, 0.88, 0.5, 0.07, C.leaf);
        b.ball(0.88, 0.12, 0.6, 0.07, C.leafDark);
        b.box(0.3, 0.4, 0.15, 0.7, 0.6, 0.2, C.wood);
    },
    cafe(b, it, ctx) {
        b.cyl(0.28, 0.3, 0, 0.04, 0.32, C.steel);
        b.cyl(0.28, 0.3, 0.32, 0.14, 0.03, C.white);
        b.cyl(0.62, 0.68, 0, 0.04, 0.32, C.steel);
        b.cyl(0.62, 0.68, 0.32, 0.14, 0.03, C.white);
        b.cbox(0.12, 0.42, 0, 0.05, 0.05, 0.2, "#6cb7e0");
        b.cbox(0.78, 0.62, 0, 0.05, 0.05, 0.2, "#f2c14e");
        b.cbox(0.78, 0.2, 0, 0.12, 0.08, 0.35, "#e36d6d");
        b.post(0.78, 0.2, 0.35, 0.4, 0.02, C.white);
        b.box(0.6, 0.04, 0.72, 0.96, 0.36, 0.76, { top: "#f6cf55", left: C.white, right: "#e8e2d6" });
        b.cyl(0.28, 0.3, 0.35, 0.03, 0.04, "#f4f0e8");
        if (ctx.night > 0.3) {
            b.glow(0.5, 0.5, 0.6, 0.5, "255,214,150", ctx.night);
        }
    },
    telescope(b, it, ctx) {
        b.line(0.5, 0.5, 0.45, 0.32, 0.36, 0, 0.03, C.steel);
        b.line(0.5, 0.5, 0.45, 0.68, 0.36, 0, 0.03, C.steel);
        b.line(0.5, 0.5, 0.45, 0.5, 0.72, 0, 0.03, C.steel);
        b.line(0.36, 0.62, 0.36, 0.68, 0.36, 0.78, 0.09, "#5b6fb8");
        b.line(0.36, 0.62, 0.36, 0.4, 0.56, 0.42, 0.11, "#e8edf5");
    },
    stage(b, it, ctx) {
        b.box(0.04, 0.04, 0, 0.96, 0.96, 0.14, C.woodDark);
        b.box(0.04, 0.04, 0.14, 0.96, 0.14, 0.7, "#c8466b");
        b.box(0.04, 0.04, 0.7, 0.96, 0.18, 0.76, C.wood);
        for (let k = 0; k < 4; k++) {
            b.ball(0.2 + k * 0.2, 0.16, 0.66, 0.025, k % 2 ? "#ffe08a" : "#ffb38a", ctx.night > 0.3);
        }
        b.cbox(0.75, 0.7, 0.14, 0.05, 0.05, 0.3, C.steel);
        if (ctx.night > 0.3 || ctx.festival) {
            b.glow(0.5, 0.4, 0.6, 0.55, "255,200,170", Math.max(ctx.night, ctx.festival ? 0.6 : 0));
        }
    },
    pottedplant(b, it, ctx) {
        b.cyl(0.5, 0.5, 0, 0.13, 0.2, C.pot, "#6a4a33");
        b.ball(0.5, 0.5, 0.32, 0.12, C.leaf);
        b.ball(0.44, 0.56, 0.42, 0.08, C.leafLight);
        b.ball(0.57, 0.46, 0.4, 0.07, C.leafDark);
    },
    flowerbed(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.4, 0.4, 0.12, C.stoneDark);
        soilTop(b, 0.12, 0.12, 0.88, 0.88, 0.12, 0.3);
        const cols = ["#f28b82", "#f6cf55", "#c89be0", "#ffffff", "#f39bb4", "#6cb7e0"];
        for (let k = 0; k < 9; k++) {
            const x = 0.22 + (k % 3) * 0.28 + (hash01(k, 9) - 0.5) * 0.08;
            const y = 0.22 + Math.floor(k / 3) * 0.28 + (hash01(k, 4) - 0.5) * 0.08;
            b.cbox(x, y, 0.12, 0.012, 0.012, 0.1, C.leafDark);
            b.ball(x, y, 0.24, 0.04, cols[k % cols.length]);
        }
    },
    beehive(b, it, ctx) {
        for (const [px, py] of [[0.32, 0.32], [0.68, 0.32], [0.32, 0.68], [0.68, 0.68]]) {
            b.post(px, py, 0, 0.14, 0.04, C.woodDark);
        }
        b.cbox(0.5, 0.5, 0.14, 0.22, 0.2, 0.18, "#f2c14e");
        b.cbox(0.5, 0.5, 0.32, 0.22, 0.2, 0.16, "#f6d36b");
        b.cbox(0.5, 0.5, 0.48, 0.25, 0.23, 0.04, "#f4f1ea");
        b.cbox(0.5, 0.71, 0.18, 0.08, 0.01, 0.03, "#5a3e2b");
    },
    coop(b, it, ctx) {
        b.box(0.18, 0.12, 0.12, 0.82, 0.5, 0.45, "#e7a96b");
        b.post(0.22, 0.16, 0, 0.12, 0.05, C.woodDark);
        b.post(0.78, 0.46, 0, 0.12, 0.05, C.woodDark);
        b.box(0.14, 0.08, 0.45, 0.86, 0.54, 0.52, "#c8553d");
        b.box(0.42, 0.49, 0.14, 0.56, 0.51, 0.3, "#5a3e2b");
        b.line(0.48, 0.5, 0.12, 0.48, 0.75, 0, 0.04, C.wood);
    },
    pond(b, it, ctx) {
        b.box(0.04, 0.04, 0, 0.96, 0.96, 0.1, C.stoneDark, { faces: { top: false } });
        b.box(0.04, 0.04, 0.1, 0.96, 0.12, 0.14, C.stone);
        b.box(0.04, 0.88, 0.1, 0.96, 0.96, 0.14, C.stone);
        b.box(0.04, 0.12, 0.1, 0.12, 0.88, 0.14, C.stone);
        b.box(0.88, 0.12, 0.1, 0.96, 0.88, 0.14, C.stone);
        b.quad(0.12, 0.12, 0.88, 0.88, 0.1, "#78c2e6");
        b.disc(0.36, 0.42, 0.105, 0.1, "#79c66c");
        b.disc(0.62, 0.6, 0.105, 0.08, "#5fb565");
        b.ball(0.62, 0.62, 0.13, 0.025, "#f39bb4");
        if (Math.sin(ctx.t * 0.5 + b.ox) > 0.6) {
            b.cbox(0.36, 0.42, 0.11, 0.035, 0.035, 0.035, "#6aa84f");
        }
        b.custom(0.5, 0.5, 0.11, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const p = P.p(b.ox + 0.5, b.oy + 0.7, b.oz + 0.1);
            const rr = ((ctx.t * 0.6) % 1) * 0.2 * (TW / 2) * P.zoom;
            c.strokeStyle = "rgba(255,255,255," + (0.5 * (1 - ((ctx.t * 0.6) % 1))).toFixed(2) + ")";
            c.lineWidth = 1;
            c.beginPath();
            c.ellipse(p[0], p[1], rr * 1.4, rr * 0.7, 0, 0, Math.PI * 2);
            c.stroke();
        });
    },
    shadetree(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.34, 0.34, 0.24, C.stoneDark);
        soilTop(b, 0.18, 0.18, 0.82, 0.82, 0.24, 0.5);
        drawTree(b, 0.5, 0.5, 0.24, 1, null, ctx, true);
    },
    birdbath(b, it, ctx) {
        b.cyl(0.5, 0.5, 0, 0.06, 0.32, C.stone);
        b.cyl(0.5, 0.5, 0.32, 0.2, 0.05, C.stone, "#8cc8e8");
        if (ctx.day && Math.sin(ctx.t * 0.4 + b.oy) > 0.3) {
            b.cbox(0.4, 0.55, 0.37, 0.04, 0.025, 0.04, "#8a6446");
            b.cbox(0.37, 0.55, 0.39, 0.02, 0.02, 0.025, "#8a6446");
        }
    },
    lantern(b, it, ctx) {
        b.post(0.5, 0.5, 0, 0.62, 0.035, "#4f585e");
        b.cbox(0.5, 0.5, 0.62, 0.07, 0.07, 0.11, ctx.night > 0.3 ? "#ffe4a8" : "#f4f0e0", null);
        b.cbox(0.5, 0.5, 0.73, 0.085, 0.085, 0.025, "#4f585e");
        if (ctx.night > 0.25) {
            b.glow(0.5, 0.5, 0.67, 0.6, "255,210,140", ctx.night);
        }
    },
    stringlights(b, it, ctx) {
        b.post(0.12, 0.2, 0, 0.75, 0.035, C.woodDark);
        b.post(0.88, 0.8, 0, 0.75, 0.035, C.woodDark);
        const n = 7;
        for (let k = 0; k < n; k++) {
            const t = k / (n - 1);
            const x = 0.12 + 0.76 * t, y = 0.2 + 0.6 * t;
            const z = 0.72 - Math.sin(t * Math.PI) * 0.18;
            if (k < n - 1) {
                const t2 = (k + 1) / (n - 1);
                b.line(x, y, z, 0.12 + 0.76 * t2, 0.2 + 0.6 * t2, 0.72 - Math.sin(t2 * Math.PI) * 0.18, 0.012, "#5b5b5b");
            }
            const col = ["#ffd98a", "#ffb3a7", "#bfe3ff", "#c8f0b0"][k % 4];
            b.ball(x, y, z - 0.03, 0.022, ctx.night > 0.3 ? col : "#e8e8e0", ctx.night > 0.3);
            if (ctx.night > 0.3 && k % 2 === 0) {
                b.glow(x, y, z - 0.03, 0.22, "255,220,170", ctx.night * 0.8);
            }
        }
    },
    flags(b, it, ctx) {
        b.post(0.12, 0.5, 0, 0.7, 0.03, C.white);
        b.post(0.88, 0.5, 0, 0.7, 0.03, C.white);
        b.line(0.12, 0.5, 0.68, 0.88, 0.5, 0.68, 0.01, "#7a7a7a");
        const cols = ["#f28b82", "#f6cf55", "#6cb7e0", "#8ccf8e", "#c89be0"];
        for (let k = 0; k < 5; k++) {
            const x = 0.2 + k * 0.15;
            const flap = ctx.wind ? Math.sin(ctx.t * 8 + k) * 0.03 : Math.sin(ctx.t * 2 + k) * 0.01;
            b.custom(x, 0.5, 0.6, () => {
                const P = b.pt.P;
                const c = b.pt.ctx;
                const a = P.p(b.ox + x - 0.05, b.oy + 0.5, b.oz + 0.68), d = P.p(b.ox + x + 0.05, b.oy + 0.5, b.oz + 0.68);
                const tip = P.p(b.ox + x + flap, b.oy + 0.5 + flap, b.oz + 0.56);
                c.fillStyle = b.pt.col(cols[k], "left");
                c.beginPath();
                c.moveTo(a[0], a[1]);
                c.lineTo(d[0], d[1]);
                c.lineTo(tip[0], tip[1]);
                c.fill();
            });
        }
    },
    windchime(b, it, ctx) {
        b.post(0.5, 0.5, 0, 0.7, 0.03, C.woodDark);
        b.cbox(0.6, 0.5, 0.68, 0.12, 0.02, 0.02, C.woodDark);
        for (let k = 0; k < 4; k++) {
            const sw = Math.sin(ctx.t * (ctx.wind ? 6 : 2) + k) * 0.02;
            b.cbox(0.52 + k * 0.05 + sw, 0.5, 0.45 + (k % 2) * 0.05, 0.008, 0.008, 0.18, "#d28d5a");
        }
    },
    kite(b, it, ctx) {
        b.post(0.3, 0.6, 0, 0.35, 0.03, C.woodDark);
        const bob = Math.sin(ctx.t * 1.3) * 0.08;
        b.line(0.3, 0.6, 0.35, 0.6, 0.3, 1.45 + bob, 0.008, "#7a7a7a");
        b.custom(0.6, 0.3, 1.4, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const p = P.p(b.ox + 0.6, b.oy + 0.3, b.oz + 1.45 + bob);
            const s = 9 * P.zoom;
            c.fillStyle = b.pt.col("#f28b82", "left");
            c.beginPath();
            c.moveTo(p[0], p[1] - s);
            c.lineTo(p[0] + s * 0.7, p[1]);
            c.lineTo(p[0], p[1] + s * 1.2);
            c.lineTo(p[0] - s * 0.7, p[1]);
            c.fill();
            c.fillStyle = b.pt.col("#f6cf55", "left");
            c.beginPath();
            c.moveTo(p[0], p[1] - s);
            c.lineTo(p[0] + s * 0.7, p[1]);
            c.lineTo(p[0], p[1]);
            c.fill();
        });
    },
    mosaicpot(b, it, ctx) {
        b.cyl(0.5, 0.5, 0, 0.17, 0.3, "#4f86c6", "#6a4a33");
        b.cyl(0.5, 0.5, 0.12, 0.172, 0.05, "#f2c14e");
        b.ball(0.5, 0.5, 0.42, 0.14, C.leafDark);
        b.ball(0.46, 0.54, 0.52, 0.08, "#f39bb4");
    },
    stonefrog(b, it, ctx) {
        b.cbox(0.5, 0.5, 0, 0.12, 0.1, 0.1, "#9fb39a");
        b.cbox(0.5, 0.56, 0.08, 0.09, 0.06, 0.08, "#a9bfa3");
        b.ball(0.45, 0.62, 0.17, 0.025, "#e8ede0");
        b.ball(0.55, 0.62, 0.17, 0.025, "#e8ede0");
    },
    birdhouse(b, it, ctx) {
        b.post(0.5, 0.5, 0, 0.55, 0.04, C.woodDark);
        b.cbox(0.5, 0.5, 0.55, 0.1, 0.1, 0.16, "#8ccf8e");
        b.cbox(0.5, 0.5, 0.71, 0.13, 0.13, 0.04, "#c8553d");
        b.cbox(0.5, 0.6, 0.62, 0.03, 0.005, 0.03, "#3b2b22");
    },
    sundial(b, it, ctx) {
        b.cyl(0.5, 0.5, 0, 0.12, 0.3, C.stone);
        b.cyl(0.5, 0.5, 0.3, 0.2, 0.03, "#d9b26a");
        b.line(0.45, 0.5, 0.33, 0.55, 0.5, 0.42, 0.02, "#8a6a3a");
    },
    beanbag(b, it, ctx) {
        b.ball(0.5, 0.5, 0.12, 0.2, "#f2c14e");
        b.ball(0.45, 0.42, 0.22, 0.13, "#f6d36b");
    }
};

export function drawItem(b, it, ctx) {
    const m = MODELS[it.id];
    if (m) {
        m(b, it, ctx);
    }
}

/* ------------------------------------------------------------ clutter */

const JUNKS = {
    crates(b) {
        b.cbox(0.38, 0.42, 0, 0.16, 0.16, 0.26, C.woodDark);
        b.cbox(0.64, 0.6, 0, 0.13, 0.13, 0.2, C.wood);
        b.cbox(0.42, 0.44, 0.26, 0.11, 0.11, 0.16, C.wood);
    },
    acunit(b) {
        b.cbox(0.5, 0.5, 0, 0.3, 0.2, 0.32, "#d5d9db");
        b.cbox(0.5, 0.5, 0.32, 0.18, 0.12, 0.02, "#a3abb0");
        b.cyl(0.5, 0.5, 0.33, 0.12, 0.02, "#8d969c");
    },
    rubble(b) {
        b.cbox(0.4, 0.4, 0, 0.1, 0.08, 0.08, C.junk);
        b.cbox(0.55, 0.52, 0, 0.12, 0.1, 0.1, "#c4c9cb");
        b.cbox(0.62, 0.36, 0, 0.07, 0.07, 0.06, "#a8aeb1");
        b.cbox(0.45, 0.62, 0, 0.06, 0.05, 0.05, "#9da4a8");
    },
    pipes(b) {
        b.box(0.18, 0.38, 0, 0.82, 0.46, 0.08, C.rust);
        b.box(0.22, 0.52, 0, 0.78, 0.6, 0.08, "#a6a9a2");
        b.box(0.3, 0.42, 0.08, 0.72, 0.5, 0.16, "#c79670");
    },
    dish(b) {
        b.post(0.5, 0.5, 0, 0.3, 0.04, C.steel);
        b.custom(0.5, 0.5, 0.3, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const p = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 0.42);
            c.fillStyle = b.pt.col("#e6e9ea", "left");
            c.beginPath();
            c.ellipse(p[0], p[1], 13 * P.zoom, 9 * P.zoom, -0.5, 0, Math.PI * 2);
            c.fill();
        });
    },
    tower(b) {
        for (const [px, py] of [[0.22, 0.22], [0.78, 0.22], [0.22, 0.78], [0.78, 0.78]]) {
            b.post(px, py, 0, 0.5, 0.05, "#7b6a5a");
        }
        b.cyl(0.5, 0.5, 0.5, 0.36, 0.55, "#b98a62", "#8f6a4c");
        b.custom(0.5, 0.5, 1.05, () => {
            const P = b.pt.P;
            const c = b.pt.ctx;
            const top = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 1.35);
            const rim = P.p(b.ox + 0.5, b.oy + 0.5, b.oz + 1.05);
            const rx = 0.38 * (TW / 2) * P.zoom * 1.414;
            c.fillStyle = b.pt.col("#8f6a4c", "left");
            c.beginPath();
            c.moveTo(top[0], top[1]);
            c.lineTo(rim[0] - rx, rim[1]);
            c.ellipse(rim[0], rim[1], rx, rx / 2, 0, Math.PI, 0, true);
            c.closePath();
            c.fill();
            c.fillStyle = b.pt.col("#8f6a4c", "right");
            c.beginPath();
            c.moveTo(top[0], top[1]);
            c.lineTo(rim[0], rim[1] + rx / 2);
            c.ellipse(rim[0], rim[1], rx, rx / 2, 0, Math.PI / 2, 0, true);
            c.closePath();
            c.fill();
        });
    },
    antenna(b) {
        b.post(0.5, 0.5, 0, 0.9, 0.025, C.steel);
        b.cbox(0.5, 0.5, 0.7, 0.18, 0.015, 0.015, C.steel);
        b.cbox(0.5, 0.5, 0.82, 0.12, 0.015, 0.015, C.steel);
    },
    vent(b) {
        b.cyl(0.5, 0.5, 0, 0.1, 0.24, "#c2c8cb");
        b.cyl(0.5, 0.5, 0.24, 0.14, 0.04, "#a6adb1");
    }
};

export function drawJunk(b, kind) {
    const m = JUNKS[kind];
    if (m) {
        m(b);
    }
}

//Greenery that slowly appears on the neighbours' roofs as the city greens
export function drawNeighbourGreen(b, kind) {
    if (kind < 0.35) {
        b.cyl(0.35, 0.4, 0, 0.1, 0.16, C.pot, "#6a4a33");
        b.ball(0.35, 0.4, 0.26, 0.1, C.leaf);
        b.cyl(0.66, 0.62, 0, 0.08, 0.13, "#e0a070", "#6a4a33");
        b.ball(0.66, 0.62, 0.21, 0.08, C.leafLight);
    } else if (kind < 0.6) {
        b.cbox(0.5, 0.5, 0, 0.32, 0.32, 0.16, C.wood);
        b.ball(0.4, 0.42, 0.24, 0.09, C.leaf);
        b.ball(0.6, 0.58, 0.24, 0.09, C.leafDark);
    } else if (kind < 0.85) {
        b.cbox(0.5, 0.5, 0, 0.2, 0.2, 0.16, C.stoneDark);
        drawTree(b, 0.5, 0.5, 0.16, 0.8, null, { t: 0 }, false);
    } else {
        b.box(0.04, 0.04, 0, 0.96, 0.96, 0.03, "#78cf86");
        b.ball(0.3, 0.7, 0.06, 0.04, "#f6cf55");
        b.ball(0.7, 0.3, 0.06, 0.04, "#f28b82");
    }
}

/* ------------------------------------------------------------ people */

export function drawPerson(b, p, px, py, z, ctx, opts = {}) {
    const look = p.look;
    const along = p.fx !== 0;
    const sx = along ? 0.06 : 0.1;
    const sy = along ? 0.1 : 0.06;
    const walking = opts.walking;
    const sitting = opts.sitting;
    const phase = ctx.t * 9 + (p.id || 0) * 1.7;
    const step = walking ? Math.sin(phase) * 0.035 : 0;
    const bob = walking ? Math.abs(Math.sin(phase)) * 0.02 : 0;
    const base = z + (sitting ? 0.06 : 0) + bob;
    const legH = 0.15;
    b.custom(px, py, z - 1, () => b.pt.shadow(b.ox + px, b.oy + py, b.oz + z, 0.12, 0.2));
    const lx = along ? 0 : 0.045, ly = along ? 0.045 : 0;
    if (sitting) {
        const fx = p.fx || 0, fy = p.fy || (p.fx ? 0 : 1);
        b.cbox(px + lx + fx * 0.06, py + ly + fy * 0.06, base, 0.035 + Math.abs(fx) * 0.05, 0.035 + Math.abs(fy) * 0.05, 0.06, look.pants);
        b.cbox(px - lx + fx * 0.06, py - ly + fy * 0.06, base, 0.035 + Math.abs(fx) * 0.05, 0.035 + Math.abs(fy) * 0.05, 0.06, look.pants);
    } else {
        b.cbox(px + lx, py + ly, base + Math.max(0, step), 0.035, 0.035, legH - Math.max(0, step), look.pants);
        b.cbox(px - lx, py - ly, base + Math.max(0, -step), 0.035, 0.035, legH - Math.max(0, -step), look.pants);
    }
    const tz = base + (sitting ? 0.06 : legH);
    b.cbox(px, py, tz, sx, sy, 0.19, look.shirt);
    //Arms
    const ax = along ? 0 : sx + 0.025, ay = along ? sy + 0.025 : 0;
    const swing = walking ? Math.sin(phase) * 0.02 : opts.working ? Math.sin(ctx.t * 12) * 0.02 : 0;
    b.cbox(px + ax, py + ay, tz + 0.04 + swing, 0.022, 0.022, 0.14, look.shirt);
    b.cbox(px - ax, py - ay, tz + 0.04 - swing, 0.022, 0.022, 0.14, look.shirt);
    const hz = tz + 0.19;
    b.cbox(px, py, hz, 0.075, 0.075, 0.14, look.skin);
    //Hair sits towards the back of the head
    const bx = -(p.fx || 0) * 0.012, by = -(p.fy || (p.fx ? 0 : 1)) * 0.012;
    b.cbox(px + bx, py + by, hz + 0.11, 0.082, 0.082, 0.05, look.hair);
    if (look.style === 1) {
        b.cbox(px + bx * 4, py + by * 4, hz - 0.03, 0.07, 0.07, 0.14, look.hair);
    } else if (look.style === 2) {
        b.cbox(px + bx * 3, py + by * 3, hz + 0.16, 0.035, 0.035, 0.04, look.hair);
    } else if (look.style === 3) {
        b.cbox(px, py, hz + 0.14, 0.085, 0.085, 0.03, look.shirt);
        b.cbox(px + (p.fx || 0) * 0.07, py + (p.fy || 0) * 0.07, hz + 0.13, 0.04, 0.04, 0.015, look.shirt);
    }
    //Held things
    const hx = px + (p.fx || 0) * 0.12, hy = py + (p.fy || (p.fx ? 0 : 1)) * 0.12;
    if (opts.hold === "can") {
        b.cbox(hx, hy, tz + 0.04, 0.035, 0.035, 0.05, "#6cb7e0");
    } else if (opts.hold === "basket") {
        b.cbox(hx, hy, tz + 0.02, 0.05, 0.05, 0.05, C.wood);
    } else if (opts.hold === "book") {
        b.cbox(hx, hy, tz + 0.08, 0.04, 0.03, 0.01, "#f4f0e8");
    } else if (opts.hold === "tool") {
        b.cbox(hx, hy, tz + 0.06 + Math.abs(Math.sin(ctx.t * 10)) * 0.05, 0.015, 0.015, 0.08, "#4f585e");
    } else if (opts.hold === "crate") {
        b.cbox(hx * 0.7 + px * 0.3, hy * 0.7 + py * 0.3, tz + 0.06, 0.06, 0.06, 0.06, C.woodDark);
    }
}

export function drawCat(b, pet, px, py, z, ctx, napping) {
    const col = pet.coat || "#f0a35c";
    b.custom(px, py, z - 1, () => b.pt.shadow(b.ox + px, b.oy + py, b.oz + z, 0.1, 0.18));
    if (napping) {
        b.ball(px, py, z + 0.05, 0.07, col);
        b.cbox(px + 0.05, py, z + 0.06, 0.03, 0.03, 0.03, col);
        return;
    }
    const along = (pet.fx || 0) !== 0;
    const hx = along ? 0.1 : 0.04, hy = along ? 0.04 : 0.1;
    b.cbox(px, py, z + 0.05, hx, hy, 0.07, col);
    const fx = pet.fx || 0, fy = pet.fy || (pet.fx ? 0 : 1);
    b.cbox(px + fx * 0.1, py + fy * 0.1, z + 0.09, 0.045, 0.045, 0.06, col);
    b.cbox(px + fx * 0.1 + (along ? 0 : 0.025), py + fy * 0.1 + (along ? 0.025 : 0), z + 0.15, 0.012, 0.012, 0.025, col);
    b.cbox(px + fx * 0.1 - (along ? 0 : 0.025), py + fy * 0.1 - (along ? 0.025 : 0), z + 0.15, 0.012, 0.012, 0.025, col);
    const tail = Math.sin(ctx.t * 3) * 0.04;
    b.line(px - fx * 0.1, py - fy * 0.1, z + 0.1, px - fx * 0.16 + tail, py - fy * 0.16 + tail, z + 0.2, 0.02, col);
}

export function drawHen(b, x, y, z, ctx, k) {
    const peck = Math.max(0, Math.sin(ctx.t * 3 + k * 2)) * 0.03;
    b.cbox(x, y, z, 0.045, 0.035, 0.07, C.white);
    b.cbox(x + 0.05, y, z + 0.05 - peck, 0.025, 0.025, 0.04, C.white);
    b.cbox(x + 0.05, y, z + 0.09 - peck, 0.012, 0.012, 0.015, C.red);
    b.cbox(x + 0.075, y, z + 0.06 - peck, 0.012, 0.008, 0.008, "#f0a35c");
}

export function itemFootprintHeight(id) {
    const tall = { treeplot: 1.1, shadetree: 1.6, tank: 1, windpump: 1.4, pergola: 1, parasol: 0.95, greenhouse: 0.9, lantern: 0.8, stringlights: 0.8, kite: 1.6, stage: 0.8, cafe: 0.8, tower: 1.4, antenna: 0.95 };
    return tall[id] || 0.55;
}

export { ITEMS };
