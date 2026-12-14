/*
    Roofora - input.js

    Camera and pointer handling for mouse, pen and touch: drag to pan,
    pinch or wheel to zoom, tap to select or place, Q / E or the buttons to
    turn the view. Taps are told apart from drags by distance, so a small
    wobble of a finger still counts as a tap.
*/

export class Input {
    constructor(canvas, renderer, handlers) {
        this.canvas = canvas;
        this.R = renderer;
        this.h = handlers;
        this.pointers = new Map();
        this.dragging = false;
        this.pinch = null;
        this.keys = new Set();
        canvas.addEventListener("pointerdown", (e) => this.down(e));
        canvas.addEventListener("pointermove", (e) => this.move(e));
        canvas.addEventListener("pointerup", (e) => this.up(e));
        canvas.addEventListener("pointercancel", (e) => this.up(e, true));
        canvas.addEventListener("pointerleave", (e) => {
            if (e.pointerType === "mouse" && this.h.onHover) {
                this.h.onHover(-1, -1);
            }
        });
        canvas.addEventListener("wheel", (e) => this.wheel(e), { passive: false });
        canvas.addEventListener("contextmenu", (e) => e.preventDefault());
        window.addEventListener("keydown", (e) => this.key(e, true));
        window.addEventListener("keyup", (e) => this.key(e, false));
    }

    pos(e) {
        const r = this.canvas.getBoundingClientRect();
        return [e.clientX - r.left, e.clientY - r.top];
    }

    down(e) {
        this.canvas.setPointerCapture(e.pointerId);
        const [x, y] = this.pos(e);
        this.pointers.set(e.pointerId, { x, y, sx: x, sy: y, t: performance.now(), type: e.pointerType, button: e.button });
        if (this.pointers.size === 2) {
            const [a, b] = [...this.pointers.values()];
            this.pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), zoom: this.R.P.zoom, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
            this.dragging = true;
        }
        if (this.h.onActivity) {
            this.h.onActivity();
        }
    }

    move(e) {
        const [x, y] = this.pos(e);
        const p = this.pointers.get(e.pointerId);
        if (!p) {
            if (e.pointerType === "mouse" && this.h.onHover) {
                this.h.onHover(x, y);
            }
            return;
        }
        const dx = x - p.x, dy = y - p.y;
        p.x = x;
        p.y = y;
        if (this.pinch && this.pointers.size >= 2) {
            const [a, b] = [...this.pointers.values()];
            const d = Math.hypot(a.x - b.x, a.y - b.y);
            const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
            this.panBy(mx - this.pinch.mx, my - this.pinch.my);
            this.pinch.mx = mx;
            this.pinch.my = my;
            this.zoomTo(this.pinch.zoom * (d / Math.max(10, this.pinch.d)), mx, my);
            return;
        }
        const far = Math.hypot(x - p.sx, y - p.sy) > (p.type === "touch" ? 10 : 6);
        if (far) {
            this.dragging = true;
        }
        if (this.dragging) {
            this.panBy(dx, dy);
        } else if (e.pointerType === "mouse" && this.h.onHover) {
            this.h.onHover(x, y);
        }
    }

    up(e, cancel) {
        const p = this.pointers.get(e.pointerId);
        this.pointers.delete(e.pointerId);
        if (this.pointers.size < 2) {
            this.pinch = null;
        }
        if (!p) {
            return;
        }
        const wasDrag = this.dragging;
        if (this.pointers.size === 0) {
            this.dragging = false;
        }
        if (!cancel && !wasDrag && p.button !== 2 && this.h.onTap) {
            this.h.onTap(p.x, p.y, e.pointerType);
        }
    }

    wheel(e) {
        e.preventDefault();
        const [x, y] = this.pos(e);
        const f = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
        this.zoomTo(this.R.P.zoom * f, x, y);
    }

    panBy(dx, dy) {
        const P = this.R.P;
        const [wx, wy] = P.screenDelta(dx, dy);
        P.fx = Math.max(-2, Math.min(P.W + 2, P.fx - wx));
        P.fy = Math.max(-2, Math.min(P.H + 2, P.fy - wy));
        if (this.h.onPan) {
            this.h.onPan();
        }
    }

    //Zoom keeping the point under (sx, sy) still
    zoomTo(z, sx, sy) {
        const P = this.R.P;
        const nz = Math.max(0.28, Math.min(3.2, z));
        if (sx === undefined) {
            sx = P.cw / 2;
            sy = P.ch / 2;
        }
        const ox = sx - P.cw / 2, oy = sy - P.ch / 2 - P.offY;
        const [ax, ay] = P.screenDelta(ox, oy);
        P.zoom = nz;
        const [bx, by] = P.screenDelta(ox, oy);
        P.fx += ax - bx;
        P.fy += ay - by;
    }

    rotate(dir) {
        const P = this.R.P;
        P.rot = (P.rot + dir + 4) % 4;
    }

    key(e, down) {
        const tag = (e.target && e.target.tagName) || "";
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
            return;
        }
        if (down && this.h.onKey && this.h.onKey(e)) {
            e.preventDefault();
            return;
        }
        const k = e.key.toLowerCase();
        if (down) {
            this.keys.add(k);
            if (k === "q") this.rotate(-1);
            if (k === "e") this.rotate(1);
            if (k === "+" || k === "=") this.zoomTo(this.R.P.zoom * 1.2);
            if (k === "-" || k === "_") this.zoomTo(this.R.P.zoom / 1.2);
        } else {
            this.keys.delete(k);
        }
    }

    //Held keys pan smoothly
    update(dt) {
        let dx = 0, dy = 0;
        const k = this.keys;
        if (k.has("arrowleft") || k.has("a")) dx += 1;
        if (k.has("arrowright") || k.has("d")) dx -= 1;
        if (k.has("arrowup") || k.has("w")) dy += 1;
        if (k.has("arrowdown") || k.has("s")) dy -= 1;
        if (dx || dy) {
            this.panBy(dx * dt * 500, dy * dt * 500);
        }
    }
}
