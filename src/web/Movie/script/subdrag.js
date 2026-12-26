// Draggable plain subtitles, shared by index.html and embedded.html.
//
// The text box (#subtitle-display) can be dragged anywhere inside the player.
// The spot is kept as fractions of the player (centre of the box), so it
// survives window resizes and fullscreen, and is stored with the other
// subtitle settings as settings.drag = { x, y }. Picking Top or Bottom in the
// subtitle settings clears it again (SubtitleDrag.reset).
//
// Styled ASS/SSA tracks (also what the text tracks inside an .mkv usually are)
// are placed line by line by the renderer, so they move as one block instead:
// the whole overlay is shifted by settings.assDrag = { x, y }, fractions of the
// overlay's size, and every line keeps its place relative to the others. They
// are grabbed on the video itself, where a line of text is, since the
// overlay does not take pointer events.
var SubtitleDrag = (function () {
    var MOVE_THRESHOLD = 4;   // px of travel before a press becomes a drag
    var cfg = null;
    var drag = null;          // state of a drag in progress

    function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

    // Put the box where settings.drag says. Returns false when there is
    // no custom spot, so the caller keeps the Top / Bottom placement.
    function apply() {
        var d = cfg && cfg.getSettings().drag;
        var el = cfg && cfg.el;
        if (!d || !el) {
            if (el) { el.classList.remove('sub-dragged'); el.style.maxWidth = ''; }
            return false;
        }
        el.classList.add('sub-dragged');
        el.style.left = (d.x * 100) + '%';
        el.style.top = (d.y * 100) + '%';
        el.style.bottom = 'auto';
        el.style.width = 'auto';
        el.style.maxWidth = (Math.min(0.9, 2 * Math.min(d.x, 1 - d.x)) * 100) + '%';
        el.style.transform = 'translate(-50%, -50%)';
        return true;
    }

    function reset() {
        if (!cfg) { return; }
        delete cfg.getSettings().drag;
        delete cfg.getSettings().assDrag;
        applyAss();
        if (cfg.el) { cfg.el.style.width = ''; }
        apply();
    }

    function onDown(e) {
        if (e.button !== undefined && e.button !== 0) { return; }
        var box = cfg.container.getBoundingClientRect();
        var r = cfg.el.getBoundingClientRect();
        drag = {
            id: e.pointerId,
            sx: e.clientX, sy: e.clientY,
            cx: r.left + r.width / 2 - box.left,    // box centre, px in the player
            cy: r.top + r.height / 2 - box.top,
            w: r.width, h: r.height,
            moved: false
        };
        try { cfg.el.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
    }

    function onMove(e) {
        if (!drag || e.pointerId !== drag.id) { return; }
        var dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
        if (!drag.moved) {
            if (Math.abs(dx) < MOVE_THRESHOLD && Math.abs(dy) < MOVE_THRESHOLD) { return; }
            drag.moved = true;
            cfg.el.classList.add('sub-dragging');
        }
        var box = cfg.container.getBoundingClientRect();
        if (!box.width || !box.height) { return; }
        var x = clamp(drag.cx + dx, drag.w / 2, Math.max(drag.w / 2, box.width - drag.w / 2));
        var y = clamp(drag.cy + dy, drag.h / 2, Math.max(drag.h / 2, box.height - drag.h / 2));
        cfg.getSettings().drag = {
            x: clamp(x / box.width, 0.05, 0.95),
            y: clamp(y / box.height, 0.03, 0.97)
        };
        apply();
    }

    function onUp(e) {
        if (!drag || e.pointerId !== drag.id) { return; }
        var wasMoved = drag.moved;
        drag = null;
        cfg.el.classList.remove('sub-dragging');
        try { cfg.el.releasePointerCapture(e.pointerId); } catch (err) {}
        if (wasMoved) { cfg.onChange(); }
        else if (cfg.onTap) { cfg.onTap(); }   // a plain click still reaches the player
    }

    // ── Styled (ASS/SSA) block ──────────────────────────────────────────────
    var ass = null;   // drag of the styled block in progress

    function applyAss() {
        var o = cfg && cfg.assOverlay;
        if (!o) { return; }
        var d = cfg.getSettings().assDrag;
        if (!d) { o.style.translate = ''; o.classList.remove('sub-moved'); return; }
        o.classList.add('sub-moved');   // lets lines leave the picture's rectangle
        o.style.translate = (d.x * 100) + '% ' + (d.y * 100) + '%';
    }

    // Client rectangles of every piece of text currently drawn in the overlay.
    function assTextRects() {
        var out = [];
        var walker = document.createTreeWalker(cfg.assOverlay, NodeFilter.SHOW_TEXT);
        var range = document.createRange();
        for (var n = walker.nextNode(); n; n = walker.nextNode()) {
            if (!n.nodeValue.trim()) { continue; }
            range.selectNodeContents(n);
            var rs = range.getClientRects();
            for (var i = 0; i < rs.length; i++) {
                if (rs[i].width > 0 && rs[i].height > 0) { out.push(rs[i]); }
            }
        }
        return out;
    }

    function assDown(e) {
        var o = cfg.assOverlay;
        if (e.button !== 0 || e.target !== cfg.video || !o.classList.contains('active')) { return; }
        var rects = assTextRects(), hit = false;
        var u = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
        for (var i = 0; i < rects.length; i++) {
            var q = rects[i], m = 3;   // a little slack around thin glyphs
            if (e.clientX >= q.left - m && e.clientX <= q.right + m &&
                e.clientY >= q.top - m && e.clientY <= q.bottom + m) { hit = true; }
            u.l = Math.min(u.l, q.left); u.t = Math.min(u.t, q.top);
            u.r = Math.max(u.r, q.right); u.b = Math.max(u.b, q.bottom);
        }
        if (!hit) { return; }
        var box = cfg.container.getBoundingClientRect();
        var or = o.getBoundingClientRect();
        var cur = cfg.getSettings().assDrag || { x: 0, y: 0 };
        ass = {
            id: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false,
            x0: cur.x, y0: cur.y, ow: or.width, oh: or.height,
            // how far the block may still travel before leaving the player
            minDx: box.left - u.l, maxDx: box.right - u.r,
            minDy: box.top - u.t, maxDy: box.bottom - u.b
        };
        document.addEventListener('pointermove', assMove);
        document.addEventListener('pointerup', assUp);
        document.addEventListener('pointercancel', assUp);
    }

    function assMove(e) {
        if (!ass || e.pointerId !== ass.id) { return; }
        var dx = e.clientX - ass.sx, dy = e.clientY - ass.sy;
        if (!ass.moved) {
            if (Math.abs(dx) < MOVE_THRESHOLD && Math.abs(dy) < MOVE_THRESHOLD) { return; }
            ass.moved = true;
            cfg.container.classList.add('sub-dragging-ass');
        }
        if (!ass.ow || !ass.oh) { return; }
        dx = clamp(dx, Math.min(ass.minDx, 0), Math.max(ass.maxDx, 0));
        dy = clamp(dy, Math.min(ass.minDy, 0), Math.max(ass.maxDy, 0));
        cfg.getSettings().assDrag = { x: ass.x0 + dx / ass.ow, y: ass.y0 + dy / ass.oh };
        applyAss();
    }

    function assUp(e) {
        if (!ass || e.pointerId !== ass.id) { return; }
        var wasMoved = ass.moved;
        ass = null;
        document.removeEventListener('pointermove', assMove);
        document.removeEventListener('pointerup', assUp);
        document.removeEventListener('pointercancel', assUp);
        cfg.container.classList.remove('sub-dragging-ass');
        if (wasMoved) {
            // The click that follows a drag must not pause the video.
            var stop = function (ev) { ev.stopPropagation(); ev.preventDefault(); };
            window.addEventListener('click', stop, true);
            setTimeout(function () { window.removeEventListener('click', stop, true); }, 0);
            cfg.onChange();
        }
    }

    // A pointer over styled text shows the grab cursor.
    function assHover(e) {
        if (ass || e.target !== cfg.video || !cfg.assOverlay.classList.contains('active')) {
            if (!ass && cfg.video.style.cursor === 'grab') { cfg.video.style.cursor = ''; }
            return;
        }
        var rects = assTextRects(), over = false;
        for (var i = 0; i < rects.length && !over; i++) {
            over = e.clientX >= rects[i].left && e.clientX <= rects[i].right &&
                   e.clientY >= rects[i].top && e.clientY <= rects[i].bottom;
        }
        cfg.video.style.cursor = over ? 'grab' : '';
    }

    // opts: el, container, getSettings(), onChange() (save), onTap() (optional),
    //       video, assOverlay (to move styled tracks too)
    function init(opts) {
        cfg = opts;
        if (cfg.assOverlay && cfg.video) {
            cfg.container.addEventListener('pointerdown', assDown, true);
            cfg.container.addEventListener('pointermove', assHover);
            applyAss();
        }
        cfg.el.classList.add('sub-draggable');
        cfg.el.addEventListener('pointerdown', onDown);
        cfg.el.addEventListener('pointermove', onMove);
        cfg.el.addEventListener('pointerup', onUp);
        cfg.el.addEventListener('pointercancel', onUp);
        apply();
    }

    return { init: init, apply: apply, reset: reset };
})();
