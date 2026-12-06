/*
    Photo - the gallery's full screen viewer

    Places the photo opened from the gallery and steps through the gallery's
    list (allImages): the side arrows, the arrow keys, a swipe, or the
    thumbnail strip at the bottom (scrolling the strip shows the photo under
    its middle). Zoom and pan work as in the embedded viewer
    (embedded/js/viewer.js): the wheel or a pinch zooms at the pointer, a
    double click / tap toggles between fit and 100 %, a drag pans a zoomed
    photo and swipes otherwise, + / - / 0 zoom from the keyboard.

    photo.js loads the photo (placeholder, compressed preview, full size),
    the info panel and Arozcast; this file only places what it loads.
*/
var PhotoViewer = (function () {
    'use strict';

    var V = {
        x: 0, y: 0, s: 1,  // full image placement in CSS pixels
        fit: 1,
        nat: null,         // natural size of the loaded full image
        known: null,       // upright size from the index while it loads
        loaded: false
    };
    var stage, layer, img, ph, strip;

    function $(id) { return document.getElementById(id); }

    function isOpen() {
        var v = $('photo-viewer');
        return !!v && v.style.display !== 'none' && getComputedStyle(v).display !== 'none';
    }

    function photoList() {
        var app = photoApp();
        return app ? app.allImages : [];
    }

    /* ---------- placement ---------- */

    function stageSize() {
        return { w: stage.clientWidth, h: stage.clientHeight };
    }

    function place() {
        img.style.transform = 'translate(' + V.x + 'px,' + V.y + 'px) scale(' + V.s + ')';
        stage.classList.toggle('zoomed', zoomed());
    }

    function clampPan() {
        var n = V.nat, st = stageSize();
        var w = n.w * V.s, h = n.h * V.s;
        V.x = w <= st.w ? (st.w - w) / 2 : Math.min(0, Math.max(st.w - w, V.x));
        V.y = h <= st.h ? (st.h - h) / 2 : Math.min(0, Math.max(st.h - h, V.y));
    }

    // The placeholder takes the box the photo will fit in when the index
    // knows its size, else the whole stage
    function layoutPlaceholder() {
        var k = V.known, st = stageSize();
        if (k && st.w && st.h) {
            var s = Math.min(st.w / k.w, st.h / k.h, 1);
            var w = k.w * s, h = k.h * s;
            ph.style.left = ((st.w - w) / 2) + 'px';
            ph.style.top = ((st.h - h) / 2) + 'px';
            ph.style.width = w + 'px';
            ph.style.height = h + 'px';
            ph.style.objectFit = 'cover';
        } else {
            ph.style.left = '0';
            ph.style.top = '0';
            ph.style.width = '100%';
            ph.style.height = '100%';
            ph.style.objectFit = 'contain';
        }
    }

    // Fit the whole photo in the stage, never above its own size
    function fitImage(animate) {
        layoutPlaceholder();
        if (!V.loaded) {
            return;
        }
        var n = V.nat, st = stageSize();
        if (!st.w || !st.h) {
            return;
        }
        V.fit = Math.min(st.w / n.w, st.h / n.h, 1);
        V.s = V.fit;
        clampPan();
        img.classList.toggle('animate', !!animate);
        place();
    }

    // Zoom to scale ns keeping the stage point (px, py) still
    function zoomAt(ns, px, py, animate) {
        if (!V.loaded) {
            return;
        }
        var max = Math.max(V.fit * 6, 2);
        ns = Math.max(V.fit, Math.min(max, ns));
        V.x = px - (px - V.x) * (ns / V.s);
        V.y = py - (py - V.y) * (ns / V.s);
        V.s = ns;
        clampPan();
        img.classList.toggle('animate', !!animate);
        place();
    }

    function zoomed() {
        return V.loaded && V.s > V.fit * 1.01;
    }

    function zoomBy(factor) {
        zoomAt(V.s * factor, stage.clientWidth / 2, stage.clientHeight / 2, true);
    }

    /* ---------- the layer: swipes and slides ---------- */

    function moveLayer(dx) {
        layer.classList.remove('slide');
        layer.style.transform = dx ? 'translateX(' + dx + 'px)' : '';
    }

    function snapBack() {
        layer.classList.add('slide');
        layer.style.transform = '';
        layer.style.opacity = '';
        if (zoomed() || !V.loaded) {
            return;
        }
        fitImage(true);
    }

    // A new photo slides in from the side we are moving towards
    function slideIn(direction) {
        layer.classList.remove('slide');
        if (!direction) {
            layer.style.transform = '';
            layer.style.opacity = '';
            return;
        }
        layer.style.transform = 'translateX(' + (direction * 60) + 'px)';
        layer.style.opacity = '0';
        void layer.offsetWidth; //start from there
        layer.classList.add('slide');
        layer.style.transform = '';
        layer.style.opacity = '';
    }

    /* ---------- loading ---------- */

    // A photo starts loading: the full image hides until it is in.
    // known: its upright {w, h} from the index, or null
    function begin(known, direction) {
        V.loaded = false;
        V.nat = null;
        V.known = known && known.w > 0 && known.h > 0 ? known : null;
        gesture = null;
        pointers = {};
        stage.classList.remove('zoomed', 'dragging');
        img.classList.remove('animate', 'ready');
        ph.classList.remove('hidden');
        layoutPlaceholder();
        slideIn(isOpen() ? direction : 0);
        buildStrip();
        updateArrows();
        markStrip(true);
    }

    // The full image fired load: size it from the element, fit it and
    // swap it in for the placeholder
    function loaded() {
        V.nat = { w: img.naturalWidth || 1, h: img.naturalHeight || 1 };
        V.known = V.nat;
        img.style.width = V.nat.w + 'px';
        img.style.height = V.nat.h + 'px';
        V.loaded = true;
        fitImage(false);
        img.classList.add('ready');
        ph.classList.add('hidden');
    }

    // The viewer was shown (its size was 0 while hidden)
    function opened() {
        prev.title = T('viewer/previous', 'Previous photo');
        next.title = T('viewer/next', 'Next photo');
        $('download-photo-btn').title = T('common/download', 'Download');
        $('cast-photo-btn').title = T('cast/title', 'Cast to Arozcast');
        buildStrip();
        updateArrows();
        fitImage(false);
        markStrip(false);
    }

    // The viewer was closed and emptied
    function clear() {
        V.loaded = false;
        V.nat = null;
        V.known = null;
        img.classList.remove('animate', 'ready');
        img.removeAttribute('src');
        ph.removeAttribute('src');
        ph.classList.remove('hidden');
        stage.classList.remove('zoomed', 'dragging');
        slideIn(0);
    }

    /* ---------- moving between photos ---------- */

    function current() {
        return currentPhotoAllIndex;
    }

    function openIndex(i, direction) {
        var app = photoApp();
        var image = app && app.allImages[i];
        if (!image) {
            return;
        }
        var fd = {
            filename: image.filepath.split('/').pop(),
            filepath: image.filepath,
            filesize: image.filesize
        };
        showPhoto(fd, PhotoPreviews.url(image.filepath) || app.thumbUrl(image), direction);
    }

    function go(delta) {
        var n = current() + delta;
        if (current() < 0 || n < 0 || n >= photoList().length) {
            snapBack();
            return;
        }
        openIndex(n, delta);
    }

    var prev, next;
    function updateArrows() {
        var len = photoList().length;
        prev.disabled = current() <= 0;
        next.disabled = current() < 0 || current() >= len - 1;
    }

    /* ---------- thumbnail strip ---------- */

    var stripList = null, stripLen = -1;
    var stripObserver = null;
    var stripUserScroll = false;
    var stripTimer = null;
    var stripCurrent = null;

    // (Re)build the strip when the gallery list changed
    function buildStrip() {
        var list = photoList();
        if (list === stripList && list.length === stripLen) {
            return;
        }
        stripList = list;
        stripLen = list.length;
        stripCurrent = null;
        if (stripObserver) {
            stripObserver.disconnect();
            stripObserver = null;
        }
        strip.innerHTML = '';
        stage.parentNode.classList.toggle('noStrip', list.length < 2);
        if (list.length < 2) {
            return;
        }
        stripObserver = new IntersectionObserver(function (entries) {
            entries.forEach(function (en) {
                if (en.isIntersecting) {
                    loadThumb(en.target);
                    stripObserver.unobserve(en.target);
                }
            });
        }, { root: strip, rootMargin: '0px 200px' });
        var frag = document.createDocumentFragment();
        for (var i = 0; i < list.length; i++) {
            var d = document.createElement('div');
            d.className = 'viewer-thumb';
            d.dataset.index = i;
            d.title = list[i].filepath.split('/').pop();
            frag.appendChild(d);
        }
        strip.appendChild(frag);
        for (var j = 0; j < strip.children.length; j++) {
            stripObserver.observe(strip.children[j]);
        }
    }

    function loadThumb(el) {
        var image = stripList && stripList[parseInt(el.dataset.index, 10)];
        if (!image) {
            return;
        }
        var app = photoApp();
        //encodeURIComponent leaves no double quote in the address
        el.style.backgroundImage = 'url("' + (app ? app.thumbUrl(image) :
            '../system/file_system/loadThumbnail?bytes=true&vpath=' + encodeURIComponent(image.filepath)) + '")';
    }

    // Mark the open photo and scroll it to the middle
    function markStrip(smooth) {
        var cur = strip.children[current()] || null;
        if (stripCurrent && stripCurrent !== cur) {
            stripCurrent.classList.remove('current');
        }
        stripCurrent = cur;
        if (!cur) {
            return;
        }
        cur.classList.add('current');
        if (!isOpen()) {
            return;
        }
        stripUserScroll = false;
        clearTimeout(stripTimer);
        //the thumbs change width over 0.2 s: centre once they are done
        stripTimer = setTimeout(function () {
            var er = cur.getBoundingClientRect(), sr = strip.getBoundingClientRect();
            strip.scrollBy({ left: (er.left + er.width / 2) - (sr.left + sr.width / 2), behavior: smooth ? 'smooth' : 'auto' });
            stripTimer = setTimeout(function () { stripUserScroll = true; }, smooth ? 450 : 50);
        }, 220);
    }

    function initStrip() {
        strip.addEventListener('click', function (e) {
            var t = e.target.closest('.viewer-thumb');
            if (!t) {
                return;
            }
            var i = parseInt(t.dataset.index, 10);
            if (i !== current()) {
                openIndex(i, i > current() ? 1 : -1);
            }
        });

        //scrubbing the strip shows the photo under its middle
        var t = null;
        strip.addEventListener('scroll', function () {
            if (!stripUserScroll) {
                return;
            }
            clearTimeout(t);
            t = setTimeout(function () {
                var sr = strip.getBoundingClientRect();
                var mid = sr.left + sr.width / 2;
                var best = -1, bestD = Infinity;
                //only the thumbs near the middle can be closest
                var guess = current() >= 0 ? current() : 0;
                var from = Math.max(0, guess - 400), to = Math.min(strip.children.length, guess + 400);
                var first = strip.children[from].getBoundingClientRect();
                var last = strip.children[to - 1].getBoundingClientRect();
                if (mid < first.left || mid > last.right) {
                    from = 0;
                    to = strip.children.length;
                }
                for (var i = from; i < to; i++) {
                    var er = strip.children[i].getBoundingClientRect();
                    var d = Math.abs(er.left + er.width / 2 - mid);
                    if (d < bestD) { bestD = d; best = i; }
                }
                if (best >= 0 && best !== current()) {
                    openIndex(best, 0);
                }
            }, 160);
        }, { passive: true });

        //a mouse wheel scrolls the strip sideways
        strip.addEventListener('wheel', function (e) {
            if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) {
                return;
            }
            e.preventDefault();
            strip.scrollLeft += e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        }, { passive: false });
    }

    /* ---------- pointer gestures ---------- */

    var pointers = {};
    var gesture = null;
    var lastTap = { t: 0, x: 0, y: 0 };

    function stagePoint(e) {
        var r = stage.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    function atEdge(dx) {
        return (dx > 0 && current() <= 0) || (dx < 0 && current() >= photoList().length - 1);
    }

    function onPointerDown(e) {
        if (e.target.closest('button') || (e.pointerType === 'mouse' && e.button !== 0)) {
            return;
        }
        stage.setPointerCapture(e.pointerId);
        var p = stagePoint(e);
        pointers[e.pointerId] = p;
        var ids = Object.keys(pointers);
        img.classList.remove('animate');
        if (ids.length === 2) {
            moveLayer(0);
            var a = pointers[ids[0]], b = pointers[ids[1]];
            gesture = V.loaded ? { kind: 'pinch', dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, s: V.s, moved: true } : null;
        } else if (ids.length === 1) {
            gesture = { kind: zoomed() ? 'pan' : 'swipe', sx: p.x, sy: p.y, x: V.x, y: V.y, t: performance.now(), moved: false };
            if (gesture.kind === 'pan') {
                stage.classList.add('dragging');
            }
        }
    }

    function onPointerMove(e) {
        if (!gesture || !pointers[e.pointerId]) {
            return;
        }
        var p = stagePoint(e);
        pointers[e.pointerId] = p;
        if (gesture.kind === 'pinch') {
            var ids = Object.keys(pointers);
            if (ids.length < 2) {
                return;
            }
            var a = pointers[ids[0]], b = pointers[ids[1]];
            var d = Math.hypot(a.x - b.x, a.y - b.y);
            zoomAt(gesture.s * d / gesture.dist, (a.x + b.x) / 2, (a.y + b.y) / 2, false);
            return;
        }
        var dx = p.x - gesture.sx, dy = p.y - gesture.sy;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
            gesture.moved = true;
        }
        if (gesture.kind === 'pan') {
            V.x = gesture.x + dx;
            V.y = gesture.y + dy;
            clampPan();
            place();
        } else if (gesture.moved) {
            //swipe: the photo follows the pointer, stiffly past the ends
            moveLayer(atEdge(dx) ? dx * 0.3 : dx);
        }
    }

    function onPointerEnd(e) {
        if (!pointers[e.pointerId]) {
            return;
        }
        var p = stagePoint(e);
        delete pointers[e.pointerId];
        stage.classList.remove('dragging');
        if (!gesture) {
            return;
        }
        if (gesture.kind === 'pinch') {
            var rest = Object.keys(pointers);
            //one finger left: carry on as a pan
            gesture = rest.length ? { kind: 'pan', sx: pointers[rest[0]].x, sy: pointers[rest[0]].y, x: V.x, y: V.y, t: performance.now(), moved: true } : null;
            if (!zoomed()) {
                fitImage(true);
            }
            return;
        }
        var g = gesture;
        gesture = null;
        var dt = performance.now() - g.t;
        if (!g.moved) {
            if (e.type === 'pointerup' && dt < 350) {
                onTap(p);
            }
            return;
        }
        if (g.kind === 'swipe') {
            var dx = p.x - g.sx;
            var v = dx / Math.max(dt, 1);
            if (dx < -70 || v < -0.5) {
                go(1);
            } else if (dx > 70 || v > 0.5) {
                go(-1);
            } else {
                snapBack();
            }
        }
    }

    // A double tap / click toggles between fit and a closer look (100 %
    // for photos larger than the stage)
    function onTap(p) {
        var now = performance.now();
        if (now - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
            lastTap.t = 0;
            if (zoomed()) {
                fitImage(true);
            } else {
                zoomAt(Math.max(V.fit * 2.5, Math.min(1, V.fit * 6)), p.x, p.y, true);
            }
            return;
        }
        lastTap = { t: now, x: p.x, y: p.y };
    }

    function onWheel(e) {
        e.preventDefault();
        if (!V.loaded) {
            return;
        }
        var p = stagePoint(e);
        var dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        //a trackpad pinch arrives as a wheel with ctrlKey, in smaller steps
        zoomAt(V.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018)), p.x, p.y, false);
    }

    /* ---------- start ---------- */

    function init() {
        stage = $('viewer-stage');
        if (!stage) {
            return;
        }
        layer = $('viewer-layer');
        img = $('fullImage');
        ph = $('compressedImage');
        strip = $('viewer-strip');
        prev = $('prev-btn');
        next = $('next-btn');

        stage.addEventListener('pointerdown', onPointerDown);
        stage.addEventListener('pointermove', onPointerMove);
        stage.addEventListener('pointerup', onPointerEnd);
        stage.addEventListener('pointercancel', onPointerEnd);
        stage.addEventListener('wheel', onWheel, { passive: false });
        stage.addEventListener('dragstart', function (e) { e.preventDefault(); });
        initStrip();

        //window resizes, the info panel and showing the viewer
        new ResizeObserver(function () {
            if (isOpen()) {
                fitImage(false);
            }
        }).observe(stage);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    return {
        begin: begin,
        loaded: loaded,
        opened: opened,
        clear: clear,
        go: go,
        fit: function (animate) { fitImage(animate); },
        zoomBy: zoomBy,
        isZoomed: zoomed
    };
})();
