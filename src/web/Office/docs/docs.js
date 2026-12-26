/*
    ArozOS Office - Docs (word processor)
    =====================================
    Requires (loaded by index.html): jquery, ao_module, ../common/office.js,
    ../common/lib/marked.min.js (Markdown import).

    Envelope "body" schema (what serialize() returns / deserialize() accepts):

    {
        html: "<sanitized editor innerHTML>",       // rich text content
        page: {
            size: "A4" | "Letter" | "Legal",
            orientation: "portrait" | "landscape",
            margins: { top: 20, right: 20, bottom: 20, left: 20 }   // millimetres
        },
        header: "plain text repeated in every page's top margin",
        footer: "plain text repeated in every page's bottom margin",
        hfMode: "all" | "except-first" | "none",   // which pages show them
        pageNumbers: false,     // print page numbers (best-effort @page margin box)
        comments: [ { id, text, at, resolved } ],   // review comments; anchored
                                // in html as <span class="doc-cmt" data-cid>
        trackChanges: false     // "suggest edits" mode; pending suggestions
                                // live in html as ins.doc-ins / del.doc-del
    }

    Notes:
      - html is produced by cleanedHtml(): find/replace highlight spans and
        image-selection classes are stripped before serialisation.
      - Known allowed classes inside html: doc-title (title paragraph),
        of-checklist (on UL), checked (on LI), of-table (on TABLE),
        doc-cmt (comment anchor), doc-ins / doc-del (tracked changes),
        doc-pagebreak (explicit page break block; exports as a real
        <w:br w:type="page"/> and is sized on screen by layoutPageBreaks).
      - The .docx keeps comments and suggestions as Word comments and
        tracked changes (mod/office docx/review.go). Foreign exports
        (odt/html/md/txt) use resolvedHtml(): suggestions applied as if
        accepted, comment anchors unwrapped.
*/

(function () {
    "use strict";

    /* ================= constants ================= */
    var PAGE_SIZES = {
        "A4":     { w: 210,   h: 297 },
        "Letter": { w: 215.9, h: 279.4 },
        "Legal":  { w: 215.9, h: 355.6 }
    };
    // OfficeFonts (common/fonts.js) owns the list so that the families the
    // suite ships with itself are on it - see the note there
    var FONTS = OfficeFonts.MENU;
    var FONT_SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 72];
    var LINE_SPACINGS = ["1", "1.15", "1.5", "2"];
    // which pages carry the header / footer text
    var HF_MODES = ["all", "except-first", "none"];
    var PARA_STYLES = [
        { v: "p",     label: "Normal text" },
        { v: "title", label: "Title" },
        { v: "h1",    label: "Heading 1" },
        { v: "h2",    label: "Heading 2" },
        { v: "h3",    label: "Heading 3" },
        { v: "h4",    label: "Heading 4" }
    ];
    // (a column section and a page spacer are layout, not blocks of the text)
    var BLOCK_SEL = "p,h1,h2,h3,h4,h5,h6,li,blockquote,pre,div:not(.doc-colsec):not(.doc-autobreak)";

    /* Special characters palette - every glyph is generated at runtime from
       code points (never a literal emoji in this source file). */
    var CHAR_TABS = [
        { name: "Smileys", cps: [
            0x1F600, 0x1F601, 0x1F602, 0x1F603, 0x1F604, 0x1F605, 0x1F606, 0x1F607,
            0x1F609, 0x1F60A, 0x1F60B, 0x1F60D, 0x1F60E, 0x1F60F, 0x1F610, 0x1F612,
            0x1F614, 0x1F618, 0x1F61C, 0x1F621, 0x1F622, 0x1F625, 0x1F62D, 0x1F631,
            0x1F634, 0x1F637, 0x1F642, 0x1F643, 0x1F644, 0x1F914, 0x1F917, 0x1F929,
            0x1F970, 0x1F973, 0x1F44D, 0x1F44E, 0x1F44F, 0x1F64F, 0x1F4AA, 0x1F389] },
        { name: "Objects", cps: [
            0x1F4C1, 0x1F4C2, 0x1F4C4, 0x1F4C5, 0x1F4C8, 0x1F4C9, 0x1F4CA, 0x1F4CB,
            0x1F4CC, 0x1F4CD, 0x1F4CE, 0x1F4DD, 0x1F4E6, 0x1F4E7, 0x1F4F1, 0x1F4BB,
            0x1F4BE, 0x1F4BC, 0x1F50D, 0x1F511, 0x1F512, 0x1F513, 0x1F514, 0x1F4A1,
            0x1F527, 0x1F528, 0x2699,  0x23F0,  0x1F3C6, 0x2B50,  0x2764,  0x2705,
            0x274C,  0x26A0,  0x2B55,  0x1F6A9] },
        { name: "Arrows", cps: [
            0x2190, 0x2191, 0x2192, 0x2193, 0x2194, 0x2195, 0x2196, 0x2197,
            0x2198, 0x2199, 0x21A9, 0x21AA, 0x21B5, 0x21C4, 0x21C6, 0x21D0,
            0x21D1, 0x21D2, 0x21D3, 0x21D4, 0x2794, 0x27A1, 0x2B05, 0x2B06,
            0x2B07, 0x2B95, 0x21E7, 0x21E9] },
        { name: "Math", cps: [
            0x00B1, 0x00D7, 0x00F7, 0x2212, 0x2260, 0x2264, 0x2265, 0x2248,
            0x221E, 0x2211, 0x220F, 0x221A, 0x222B, 0x2202, 0x2206, 0x2207,
            0x03C0, 0x03B1, 0x03B2, 0x03B3, 0x03B8, 0x03BB, 0x03BC, 0x03C3,
            0x03C6, 0x03A9, 0x2208, 0x2209, 0x2229, 0x222A, 0x2282, 0x2283,
            0x2200, 0x2203, 0x00B0, 0x00B2, 0x00B3, 0x00BD, 0x00BC, 0x00BE,
            0x2032, 0x2033] },
        { name: "Symbols", cps: [
            0x00A9, 0x00AE, 0x2122, 0x00A7, 0x00B6, 0x2020, 0x2021, 0x2022,
            0x2026, 0x2030, 0x20AC, 0x00A3, 0x00A5, 0x00A2, 0x00A1, 0x00BF,
            0x00AB, 0x00BB, 0x2018, 0x2019, 0x201C, 0x201D, 0x2013, 0x2014,
            0x2713, 0x2717, 0x2605, 0x2606, 0x25CF, 0x25CB, 0x25A0, 0x25A1,
            0x2660, 0x2663, 0x2665, 0x2666, 0x266A, 0x266B] }
    ];

    /* ================= state ================= */
    var editor, headerEl, footerEl, pageEl, workspaceEl;
    var savedRange = null;         // last selection range inside the editor
    var selectedImg = null;        // currently selected <img>
    var imgHandle = null;          // floating resize handle element
    var pageConf = defaultPageConf();
    var undo = null;
    var countTimer = null;
    var stateTimer = null;
    var $fontSel, $sizeSel, $styleSel;
    var findState = { hits: [], cur: -1 };
    var hfClones = [];             // header/footer copies for pages 2..n
    var hfContent = { header: "", footer: "" };   // header/footer HTML
    var footnotes = {};            // footnote id -> HTML (body.footnotes)
    var comments = [];             // review comments [{id,text,at,resolved}]
    var suggesting = false;        // track-changes ("suggest edits") mode

    function defaultPageConf() {
        return {
            size: "A4",
            orientation: "portrait",
            margins: { top: 20, right: 20, bottom: 20, left: 20 },
            headerDist: 12.7,  // header distance from the top edge, mm
            footerDist: 12.7,  // footer distance from the bottom edge, mm
            lineSpacing: 1.15, // multiple of single spacing for paragraphs
                               // that do not state their own (data-ls)
            pageNumbers: false,
            hfMode: "all",     // header/footer on: all | except-first | none
            columns: 1,        // 1-3 text columns (2 = IEEE-style)
            colGap: 8          // gap between columns, mm
        };
    }
    function num(v, def) {
        var n = parseFloat(v);
        return isNaN(n) ? def : n;
    }
    function esc(t) { return OfficeApp.escapeHtml(t); }

    /* ================= selection helpers ================= */
    function trackSelection() {
        document.addEventListener("selectionchange", function () {
            var sel = window.getSelection();
            if (sel && sel.rangeCount > 0) {
                var r = sel.getRangeAt(0);
                if (editor.contains(r.commonAncestorContainer)) {
                    savedRange = r.cloneRange();
                    scheduleToolbarState();
                    scheduleTocOverlay();
                } else if (tocOverlay && tocOverlay.style.display !== "none") {
                    scheduleTocOverlay();
                }
            }
        });
    }
    function restoreSel() {
        editor.focus();
        if (savedRange) {
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(savedRange);
        }
    }
    function placeCaretAtEnd() {
        try {
            var r = document.createRange();
            r.selectNodeContents(editor);
            r.collapse(false);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            savedRange = r.cloneRange();
        } catch (e) { }
    }
    function inHeaderFooter() {
        var ae = document.activeElement;
        return !!(ae && ae.classList && ae.classList.contains("doc-hf"));
    }
    function getSelectedBlocks() {
        var out = [];
        var range = null;
        var sel = window.getSelection();
        if (sel && sel.rangeCount > 0 && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) {
            range = sel.getRangeAt(0);
        } else {
            range = savedRange;
        }
        if (!range) return out;
        if (range.collapsed) {
            var n = range.startContainer;
            while (n && n !== editor) {
                if (n.nodeType === 1 && n.matches && n.matches(BLOCK_SEL)) { out.push(n); break; }
                n = n.parentNode;
            }
            return out;
        }
        var cand = editor.querySelectorAll(BLOCK_SEL);
        for (var i = 0; i < cand.length; i++) {
            try { if (range.intersectsNode(cand[i])) out.push(cand[i]); } catch (e) { }
        }
        // keep only the deepest blocks (drop ancestors of other selected blocks)
        return out.filter(function (b) {
            for (var j = 0; j < out.length; j++) {
                if (out[j] !== b && b.contains(out[j])) return false;
            }
            return true;
        });
    }

    /* ================= sanitizer ================= */
    function sanitizeHtml(html, opts) {
        opts = opts || {};
        var doc;
        try {
            doc = new DOMParser().parseFromString(String(html || ""), "text/html");
        } catch (e) { return ""; }
        var root = doc.body;
        var bad = root.querySelectorAll(
            "script,style,link,meta,base,iframe,frame,frameset,object,embed,applet,form,noscript,title,svg foreignObject");
        var i;
        for (i = bad.length - 1; i >= 0; i--) {
            if (bad[i].parentNode) bad[i].parentNode.removeChild(bad[i]);
        }
        // layout-only pieces copied out of a paginated document
        var layout = root.querySelectorAll(".doc-autobreak");
        for (i = layout.length - 1; i >= 0; i--) {
            if (layout[i].parentNode) layout[i].parentNode.removeChild(layout[i]);
        }
        DocsLayout.restoreParagraphEnds(root);
        DocsLayout.restoreBorderGroups(root);
        var all = root.querySelectorAll("*");
        for (i = 0; i < all.length; i++) {
            var el = all[i];
            el.removeAttribute("data-split");
            el.removeAttribute("data-split-of");
            el.removeAttribute("data-pair");
            // the PNG a save rendered for the writers, not part of the text
            el.removeAttribute("data-export-src");
            el.classList.remove("doc-split-head", "doc-split-tail");
            for (var a = el.attributes.length - 1; a >= 0; a--) {
                var at = el.attributes[a];
                var n = at.name.toLowerCase();
                if (n.indexOf("on") === 0) {
                    el.removeAttribute(at.name);
                } else if ((n === "href" || n === "src" || n === "xlink:href" || n === "action" || n === "formaction") &&
                        /^\s*(javascript|vbscript|data\s*:\s*text\/html)/i.test(at.value)) {
                    el.removeAttribute(at.name);
                } else if (!opts.keepClasses && (n === "class" || n === "id")) {
                    el.removeAttribute(at.name);
                }
            }
        }
        return root.innerHTML;
    }

    /* ================= serialize / deserialize ================= */
    /* Everything the layout engine computes (px line heights, tab widths,
       list markers, spacer elements) is derived from the document and made
       again on load - it is never saved. */
    function stripLayoutArtifacts(root) {
        removeAutoBreaks(root);
        DocsLayout.restoreTablePadding(root);
        DocsLayout.restorePictureLines(root);
        DocsLayout.restoreBorderGroups(root);
        DocsLayout.restoreParagraphEnds(root);
        var styled = root.querySelectorAll("[style]");
        for (var i = 0; i < styled.length; i++) {
            var el = styled[i];
            el.style.lineHeight = "";
            if (el.tagName === "IMG") el.style.aspectRatio = "";   // fitPicture's
            if (el.classList.contains("doc-tab")) {
                el.style.width = "";
                el.style.display = "";
            }
            if (el.classList.contains("doc-pagebreak")) el.style.height = "";
            if (!el.getAttribute("style")) el.removeAttribute("style");
        }
        var marked = root.querySelectorAll("[data-marker],[data-n],[data-leader]");
        for (i = 0; i < marked.length; i++) {
            marked[i].removeAttribute("data-marker");
            marked[i].removeAttribute("data-n");
            marked[i].removeAttribute("data-leader");
        }
    }
    function cleanedHtml() {
        var clone = editor.cloneNode(true);
        // strip layout-only spacers and computed layout values
        stripLayoutArtifacts(clone);
        // strip find highlight spans
        var hits = clone.querySelectorAll("span.of-find-hit");
        for (var i = 0; i < hits.length; i++) {
            var s = hits[i];
            while (s.firstChild) s.parentNode.insertBefore(s.firstChild, s);
            s.parentNode.removeChild(s);
        }
        // strip image selection marker
        var imgs = clone.querySelectorAll("img.of-selimg");
        for (i = 0; i < imgs.length; i++) {
            imgs[i].classList.remove("of-selimg");
            if (!imgs[i].getAttribute("class")) imgs[i].removeAttribute("class");
        }
        // after every style change above: Firefox would drop it again
        imgs = clone.querySelectorAll("img[data-crop]");
        for (i = 0; i < imgs.length; i++) canonicalCrop(imgs[i]);
        clone.normalize();
        return clone.innerHTML;
    }
    function hfText(html) {
        var div = document.createElement("div");
        div.innerHTML = html || "";
        var f = div.querySelectorAll(".doc-field");
        for (var i = 0; i < f.length; i++) f[i].parentNode.removeChild(f[i]);
        return (div.textContent || "").replace(/\s+/g, " ").trim();
    }
    // header/footer HTML worth saving as rich content: anything beyond a
    // single run of plain text
    function hfIsRich(html) {
        return /<(p|div|h\d|img|span|b|i|u|table|ul|ol|br)\b/i.test(html || "");
    }
    function currentBody() {
        return {
            html: cleanedHtml(),
            page: {
                size: pageConf.size,
                orientation: pageConf.orientation,
                margins: {
                    top: pageConf.margins.top, right: pageConf.margins.right,
                    bottom: pageConf.margins.bottom, left: pageConf.margins.left
                },
                columns: pageConf.columns,
                colGap: pageConf.colGap,
                headerDist: pageConf.headerDist,
                footerDist: pageConf.footerDist
            },
            header: hfText(hfContent.header),
            footer: hfText(hfContent.footer),
            headerHtml: hfIsRich(hfContent.header) ? hfContent.header : undefined,
            footerHtml: hfIsRich(hfContent.footer) ? hfContent.footer : undefined,
            footnotes: currentFootnotes(),
            lineSpacing: docLineSpacing(),
            hfMode: pageConf.hfMode,
            pageNumbers: !!pageConf.pageNumbers,
            comments: JSON.parse(JSON.stringify(comments)),
            trackChanges: suggesting
        };
    }
    // the footnotes the text still references, in reference order
    function currentFootnotes() {
        var out = [];
        var seen = {};
        var refs = editor.querySelectorAll("sup.doc-fnref");
        for (var i = 0; i < refs.length; i++) {
            var id = refs[i].getAttribute("data-fn");
            if (seen[id]) continue;
            seen[id] = true;
            out.push({ id: id, html: footnotes[id] || "" });
        }
        return out.length ? out : undefined;
    }
    function loadBody(b) {
        b = b || {};
        dirtyFromY = null;
        lastPages = [];
        closeFind();
        deselectImage();
        editor.innerHTML = sanitizeHtml(b.html || "<p><br></p>", { keepClasses: true }) || "<p><br></p>";
        upgradeCrops(editor);
        fitPictures(editor);
        normalizePageBreaks();
        hfContent.header = b.headerHtml ? sanitizeHtml(b.headerHtml, { keepClasses: true }) : esc(b.header || "");
        hfContent.footer = b.footerHtml ? sanitizeHtml(b.footerHtml, { keepClasses: true }) : esc(b.footer || "");
        headerEl.innerHTML = hfContent.header;
        footerEl.innerHTML = hfContent.footer;
        footnotes = {};
        (Array.isArray(b.footnotes) ? b.footnotes : []).forEach(function (fn) {
            if (fn && fn.id !== undefined) footnotes[String(fn.id)] = sanitizeHtml(fn.html || "", { keepClasses: true });
        });
        var p = b.page || {};
        pageConf.size = PAGE_SIZES[p.size] ? p.size : "A4";
        pageConf.orientation = (p.orientation === "landscape") ? "landscape" : "portrait";
        var m = p.margins || {};
        pageConf.margins = {
            top: num(m.top, 20), right: num(m.right, 20),
            bottom: num(m.bottom, 20), left: num(m.left, 20)
        };
        pageConf.columns = Math.min(3, Math.max(1, Math.round(num(p.columns, 1))));
        pageConf.colGap = Math.min(30, Math.max(2, num(p.colGap, 8)));
        pageConf.headerDist = Math.min(80, Math.max(0, num(p.headerDist, 12.7)));
        pageConf.footerDist = Math.min(80, Math.max(0, num(p.footerDist, 12.7)));
        pageConf.lineSpacing = Math.min(5, Math.max(0.5, num(b.lineSpacing, 1.15)));
        pageConf.pageNumbers = !!b.pageNumbers;
        pageConf.hfMode = (HF_MODES.indexOf(b.hfMode) >= 0) ? b.hfMode : "all";
        comments = Array.isArray(b.comments) ?
            JSON.parse(JSON.stringify(b.comments)) : [];
        suggesting = !!b.trackChanges;
        // fonts the document names that this machine lacks get a stand-in
        // with the original's width and line metrics, so lines and pages
        // break where they did in Word; once it is in, lay out again
        if (window.OfficeFonts && OfficeFonts.substitute) {
            OfficeFonts.substitute(OfficeFonts.familiesIn((b.html || "") + (b.headerHtml || "") +
                (b.footerHtml || "") + JSON.stringify(b.footnotes || []))).then(function (changed) {
                if (!changed) return;
                DocsLayout.clearMetrics();
                scheduleRelayout();
            });
        }
        applyPageSetup();
        updateCounts();
        renderCommentsPanel();
        updateSuggestStatus();
    }

    /* ================= undo / redo ================= */
    function snapshot() {
        return JSON.stringify(currentBody());
    }
    function applySnapshot(s) {
        try {
            loadBody(JSON.parse(s));
        } catch (e) { return; }
        OfficeApp.markDirty();
        placeCaretAtEnd();
        updateToolbarState();
    }
    function doUndo() { undo.flushDebounced(snapshot); undo.undo(); }
    function doRedo() { undo.redo(); }

    /* after any user edit: dirty flag, counters, undo bookkeeping */
    function afterEdit(immediate) {
        upgradeCrops(editor);
        fitPictures(editor);
        OfficeApp.markDirty();
        scheduleCounts();
        scheduleToolbarState();
        if (immediate) undo.push(snapshot());
        else undo.pushDebounced(snapshot, 600);
    }

    /* ================= editing commands ================= */
    var PICTURE_ALIGN = { justifyLeft: "left", justifyCenter: "center", justifyRight: "right", justifyFull: "justify" };
    function exec(cmd, val) {
        if (inHeaderFooter()) return;   // header/footer are plain text only
        // a selected picture is aligned as a picture (see alignPicture)
        if (selectedImg && PICTURE_ALIGN[cmd] && editor.contains(selectedImg)) {
            alignPicture(selectedImg, PICTURE_ALIGN[cmd]);
            return;
        }
        restoreSel();
        try {
            document.execCommand(cmd, false, val === undefined ? null : val);
        } catch (e) { }
        afterEdit(true);
    }
    /* execCommand("fontName") writes <font face="...">, naming one family and
       nothing else - a character that family has no glyph for then falls to
       whatever the machine happens to have. Tag the new nodes, then rewrite
       them to carry the full stack from OfficeFonts, so the shipped faces
       are behind every choice the user makes. */
    var FONT_MARK = "__ofdocfont__";
    function applyFontFamily(name, noCommit) {
        if (inHeaderFooter()) return;
        restoreSel();
        var stack = OfficeFonts.stack(name);
        try {
            // styleWithCSS is on for the editor, which would make this a
            // span whose font-family is the marker instead of a <font face>
            document.execCommand("styleWithCSS", false, false);
            document.execCommand("fontName", false, FONT_MARK);
        } catch (e) { }
        try { document.execCommand("styleWithCSS", false, true); } catch (e) { }
        var tagged = editor.querySelectorAll("font[face], [style*='font-family']");
        for (var i = 0; i < tagged.length; i++) {
            var el = tagged[i];
            var isMark = el.getAttribute("face") === FONT_MARK ||
                (el.style.fontFamily || "").indexOf(FONT_MARK) >= 0;
            if (!isMark) continue;
            el.removeAttribute("face");
            el.style.fontFamily = stack;
            // runs inside that name their own font (imported text) would win
            var inner = el.querySelectorAll("font[face], [style*='font-family']");
            for (var j = 0; j < inner.length; j++) {
                inner[j].removeAttribute("face");
                inner[j].style.removeProperty("font-family");
                if (!inner[j].getAttribute("style")) inner[j].removeAttribute("style");
            }
        }
        if (!noCommit) afterEdit(true);
    }
    /* wrapSelection puts the selected text in spans of its own and hands
       them back: execCommand marks it with the one size nothing else uses,
       in as many pieces as the markup needs, and the marks become spans.
       The selection is left over the new spans. */
    function wrapSelection() {
        try {
            document.execCommand("styleWithCSS", false, false);
            document.execCommand("fontSize", false, "7");
        } catch (e) { }
        try { document.execCommand("styleWithCSS", false, true); } catch (e) { }
        var out = [], i;
        var fonts = editor.querySelectorAll('font[size="7"]');
        for (i = 0; i < fonts.length; i++) {
            var f = fonts[i];
            var span = document.createElement("span");
            while (f.firstChild) span.appendChild(f.firstChild);
            f.parentNode.replaceChild(span, f);
            out.push(span);
        }
        var spans = editor.querySelectorAll("span");
        for (i = 0; i < spans.length; i++) {
            if (spans[i].style && spans[i].style.fontSize === "xxx-large") {
                spans[i].style.fontSize = "";
                out.push(spans[i]);
            }
        }
        if (out.length) {
            var r = document.createRange();
            r.setStartBefore(out[0]);
            r.setEndAfter(out[out.length - 1]);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            savedRange = r.cloneRange();
        }
        return out;
    }
    function applyFontSize(pt, noCommit) {
        if (inHeaderFooter()) return;
        restoreSel();
        var spans = wrapSelection();
        spans.forEach(function (span) { span.style.fontSize = pt + "pt"; });
        // (a preview while the size box is typed in commits nothing; the
        // lines follow at once either way)
        relayoutNow(spans.map(function (sp) { return sp.closest(BLOCK_SEL); }));
        if (!noCommit) afterEdit(true);
    }

    /* A paragraph style applies to whole paragraphs, except when the
       selection is part of one paragraph: then it styles just those
       characters, the way Word's linked styles (Title, Heading 1-4) do. */
    function applyParagraphStyle(v) {
        if (inHeaderFooter()) return;
        restoreSel();
        var sel = window.getSelection();
        var range = sel && sel.rangeCount ? sel.getRangeAt(0) : savedRange;
        var blocks = getSelectedBlocks();
        if (range && !range.collapsed) {
            // a block the selection only touches at its very start is not in it
            blocks = blocks.filter(function (b) { return /\S/.test(partOf(range, b).toString()); });
        }
        var touched = blocks.slice();
        if (range && !range.collapsed && blocks.length === 1 &&
                partOf(range, blocks[0]).toString().trim().length < blocks[0].textContent.trim().length) {
            applyCharStyle(v, blocks[0]);
        } else if (range) {
            var start = [range.startContainer, range.startOffset], end = [range.endContainer, range.endOffset];
            touched = blocks.map(function (b) {
                var nb = restyleBlock(b, v);
                if (start[0] === b) start[0] = nb;
                if (end[0] === b) end[0] = nb;
                return nb;
            });
            // the block's children moved, which resets a live selection
            try {
                var r = document.createRange();
                r.setStart(start[0], start[1]);
                r.setEnd(end[0], end[1]);
                sel.removeAllRanges();
                sel.addRange(r);
                savedRange = r.cloneRange();
            } catch (e) { }
        }
        relayoutNow(touched);
        afterEdit(true);
    }
    // the part of a range that falls inside one block
    function partOf(range, block) {
        var r = document.createRange();
        r.selectNodeContents(block);
        if (range.compareBoundaryPoints(Range.START_TO_START, r) > 0) r.setStart(range.startContainer, range.startOffset);
        if (range.compareBoundaryPoints(Range.END_TO_END, r) < 0) r.setEnd(range.endContainer, range.endOffset);
        return r;
    }
    /* restyleBlock gives a paragraph a style. It is the same paragraph
       afterwards: its spacing (data-ls), alignment, indents and everything
       else it carries move to the new element (execCommand's formatBlock
       makes a bare one, which is how a 1.5-spaced paragraph used to come
       back single-spaced). Returns the block that holds the text now. */
    function restyleBlock(b, v) {
        var tag = v === "title" ? "H1" : v.toUpperCase();
        if (!/^(P|H[1-6])$/.test(b.tagName)) {
            // a list item, quote or cell keeps its own element
            var r = document.createRange();
            r.selectNodeContents(b);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            try { document.execCommand("formatBlock", false, "<" + tag.toLowerCase() + ">"); } catch (e) { }
            var inner = b.querySelector(tag.toLowerCase());
            if (inner) {
                inner.classList.toggle("doc-title", v === "title");
                if (!inner.getAttribute("class")) inner.removeAttribute("class");
            }
            return b;
        }
        var nb = b;
        if (b.tagName !== tag) {
            // the layout's correction of its margin belongs to the old style
            DocsLayout.restoreParagraphEnds(b);
            nb = document.createElement(tag);
            for (var i = 0; i < b.attributes.length; i++) nb.setAttribute(b.attributes[i].name, b.attributes[i].value);
            while (b.firstChild) nb.appendChild(b.firstChild);
            b.parentNode.replaceChild(nb, b);
        }
        nb.classList.toggle("doc-title", v === "title");
        if (!nb.getAttribute("class")) nb.removeAttribute("class");
        return nb;
    }
    /* styleLook reads what a paragraph style looks like from the
       stylesheet: a hidden paragraph of that style, measured in place */
    function styleLook(v) {
        var probe = document.createElement(v === "title" ? "h1" : v);
        if (v === "title") probe.className = "doc-title";
        probe.style.cssText = "position:absolute;left:-10000px;top:0;visibility:hidden;margin:0;";
        probe.textContent = "x";
        editor.appendChild(probe);
        var cs = window.getComputedStyle(probe);
        var look = {
            size: Math.round(parseFloat(cs.fontSize) * 72 / 96 * 10) / 10 + "pt",
            weight: cs.fontWeight,
            style: cs.fontStyle,
            color: cssColorHex(cs.color)
        };
        editor.removeChild(probe);
        return look;
    }
    function cssColorHex(c) {
        var m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(String(c || ""));
        if (!m) return c;
        return "#" + [m[1], m[2], m[3]].map(function (x) {
            return ("0" + parseInt(x, 10).toString(16)).slice(-2);
        }).join("");
    }
    /* applyCharStyle gives the selected characters a style's look - its
       size, weight, slant and colour - as their own formatting, marked
       data-cstyle so the style list can name it again. Inside, the text
       takes the style's size throughout: an earlier style run or a run's
       own size would otherwise poke through. Normal text in a normal
       paragraph is simply the paragraph's own look, so it leaves no span. */
    function applyCharStyle(v, block) {
        var look = styleLook(v);
        var plain = v === "p" && block.tagName === "P" && !block.classList.contains("doc-title");
        wrapSelection().forEach(function (span) {
            var olds = span.querySelectorAll("span[data-cstyle]");
            for (var i = olds.length - 1; i >= 0; i--) unwrapEl(olds[i]);
            var sized = span.querySelectorAll("[style]");
            for (i = 0; i < sized.length; i++) {
                sized[i].style.removeProperty("font-size");
                if (!sized[i].getAttribute("style")) sized[i].removeAttribute("style");
            }
            var outer = span.parentNode && span.parentNode.closest ? span.parentNode.closest("span[data-cstyle]") : null;
            if (plain && !(outer && block.contains(outer))) {
                unwrapEl(span);
                return;
            }
            span.setAttribute("data-cstyle", v);
            span.style.fontSize = look.size;
            span.style.fontWeight = look.weight;
            span.style.fontStyle = look.style;
            span.style.color = look.color;
        });
    }
    function unwrapEl(el) {
        var p = el.parentNode;
        if (!p) return;
        while (el.firstChild) p.insertBefore(el.firstChild, el);
        p.removeChild(el);
    }
    function setLineSpacing(v) {
        if (inHeaderFooter()) return;
        restoreSel();
        var blocks = getSelectedBlocks();
        blocks.forEach(function (b) {
            b.setAttribute("data-ls", v);
            b.removeAttribute("data-lsexact");
            b.removeAttribute("data-lsmin");
        });
        relayoutNow(blocks);
        afterEdit(true);
    }
    function currentLineSpacing() {
        var blocks = getSelectedBlocks();
        if (!blocks.length) return "";
        var v = blocks[0].getAttribute("data-ls");
        return v ? String(parseFloat(v)) : String(docLineSpacing());
    }
    function toggleChecklist() {
        if (inHeaderFooter()) return;
        restoreSel();
        var li = null;
        getSelectedBlocks().forEach(function (b) { if (b.tagName === "LI") li = b; });
        var list = li ? li.closest("ul,ol") : null;
        try {
            if (list && list.tagName === "UL" && list.classList.contains("of-checklist")) {
                // toggle the whole list back off
                document.execCommand("insertUnorderedList");
            } else if (list && list.tagName === "UL") {
                list.classList.add("of-checklist");
            } else {
                document.execCommand("insertUnorderedList");
                var sel = window.getSelection();
                var n = sel.anchorNode;
                while (n && n !== editor) {
                    if (n.nodeType === 1 && n.tagName === "UL") { n.classList.add("of-checklist"); break; }
                    n = n.parentNode;
                }
            }
        } catch (e) { }
        afterEdit(true);
    }
    function clearFormatting() {
        if (inHeaderFooter()) return;
        restoreSel();
        try {
            document.execCommand("removeFormat");
            document.execCommand("formatBlock", false, "<p>");
        } catch (e) { }
        var cleared = getSelectedBlocks();
        cleared.forEach(function (b) {
            b.removeAttribute("style");
            b.classList.remove("doc-title");
            if (!b.getAttribute("class")) b.removeAttribute("class");
        });
        relayoutNow(cleared);
        afterEdit(true);
    }
    function selectAll() {
        editor.focus();
        var r = document.createRange();
        r.selectNodeContents(editor);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        savedRange = r.cloneRange();
    }

    /* ================= ribbon ================= */
    /* The ribbon (common/ribbon.js) holds every command the editor has, in
       the tabs Word puts them in: Home, Insert, Draw, Layout, References,
       Review and View. File stays a menu (office.js). Buttons keep the
       editor's selection (mousedown is swallowed), and each command puts
       the saved range back before it runs (restoreSel). */
    var STYLE_TILES = PARA_STYLES.concat([
        { v: "blockquote", label: "Quote" },
        { v: "pre", label: "Code" }
    ]);
    var currentStyle = "p";
    function buildToolbar() {
        var R = OfficeRibbon;
        var B = R.button, D = R.dropdown;

        // hidden file input for Insert > Pictures > From this device
        $("#deviceImageInput").on("change", function () {
            var files = this.files;
            for (var i = 0; i < files.length; i++) {
                (function (f) {
                    OfficeApp.blobToSrc(f, f.name || "image.png", function (src) {
                        insertImage(src);
                    }, function (msg) {
                        OfficeApp.toast(msg, "error");
                    });
                })(files[i]);
            }
            this.value = "";
        });

        // paragraph style: the styles gallery on a desktop, this select on
        // a phone (where galleries are left out)
        $styleSel = $('<select class="of-tselect tb-style" title="Paragraph style" data-desktop="hide"></select>');
        STYLE_TILES.forEach(function (s) {
            $styleSel.append($("<option></option>").attr("value", s.v).text(s.label));
        });
        $styleSel.on("change", function () { applyParagraphStyle(this.value); });

        $fontSel = $('<select class="of-tselect tb-font" title="Font"></select>');
        FONTS.forEach(function (f) {
            $fontSel.append($("<option></option>").attr("value", f).text(f).css("font-family", OfficeFonts.stack(f)));
        });
        OfficeFonts.fillPicker($fontSel[0]);
        $fontSel.on("change", function () { applyFontFamily(this.value); });

        $sizeSel = $('<select class="of-tselect tb-size" title="Font size (pt)"></select>');
        FONT_SIZES.forEach(function (s) {
            $sizeSel.append($("<option></option>").attr("value", String(s)).text(s));
        });
        $sizeSel.val("11");
        $sizeSel.on("change", function () { applyFontSize(parseInt(this.value, 10)); });

        var cmdBtn = function (icon, title, key, cmd, svg) {
            return B({
                icon: svg ? null : icon, svg: svg, title: title, key: key, cmd: cmd,
                onClick: function () { exec(cmd); }
            });
        };

        /* ---------- Home ---------- */
        var home = R.tab("home", "Home");
        R.clipboardGroup(home, {
            pasteMenu: function () {
                return [
                    { label: "Keep source formatting", icon: "paste", key: "Ctrl+V", action: function () { pasteFromMenu(false); } },
                    { label: "Keep text only", icon: "file alternate outline", key: "Ctrl+Shift+V", action: function () { pasteFromMenu(true); } }
                ];
            },
            copyMenu: function () {
                return [
                    { label: "Copy", icon: "copy", key: "Ctrl+C", action: function () { menuCutCopy(false); } },
                    { label: "Copy as plain text", icon: "file alternate outline", action: copyPlainText }
                ];
            },
            painter: {
                id: "docPainter", title: "Format Painter - click, then select the text to format (double-click to keep it on)",
                active: function () { return !!painter; },
                start: startPainter
            }
        });
        var font = home.group({ id: "font", label: "Font", icon: "font", priority: 9 });
        font.row([$fontSel, $sizeSel,
            B({ svg: "growFont", title: "Increase font size", key: "Ctrl+]", onClick: function () { stepFontSize(1); } }),
            B({ svg: "shrinkFont", title: "Decrease font size", key: "Ctrl+[", onClick: function () { stepFontSize(-1); } }),
            D({ svg: "changeCase", title: "Change case", mobile: false, menu: caseMenuItems }),
            B({ svg: "clearFormat", title: "Clear formatting", onClick: clearFormatting })
        ]);
        font.row([
            cmdBtn("bold", "Bold", "Ctrl+B", "bold"),
            cmdBtn("italic", "Italic", "Ctrl+I", "italic"),
            cmdBtn("underline", "Underline", "Ctrl+U", "underline"),
            cmdBtn("strikethrough", "Strikethrough", "Ctrl+Shift+X", "strikeThrough"),
            cmdBtn(null, "Subscript", "Ctrl+,", "subscript", "subscript"),
            cmdBtn(null, "Superscript", "Ctrl+.", "superscript", "superscript"),
            "|",
            R.colorButton({
                id: "docHilite", svg: "highlighter", title: "Text highlight color", value: "#ffff00",
                allowNone: true, noneLabel: "No highlight", onPick: applyHighlight
            }),
            R.colorButton({
                id: "docFontColor", svg: "fontColor", title: "Font color", value: "#d0342c",
                onPick: applyFontColor
            })
        ]);

        var para = home.group({ id: "paragraph", label: "Paragraph", icon: "paragraph", priority: 8 });
        para.row([
            cmdBtn("list ul", "Bulleted list", "Ctrl+Shift+8", "insertUnorderedList"),
            cmdBtn("list ol", "Numbered list", "Ctrl+Shift+7", "insertOrderedList"),
            B({ icon: "check square outline", title: "Checklist", cmd: "checklist", onClick: toggleChecklist }),
            "|",
            B({ icon: "outdent", title: "Decrease indent", onClick: function () { exec("outdent"); } }),
            B({ icon: "indent", title: "Increase indent", key: "Tab", onClick: function () { exec("indent"); } }),
            "|",
            B({ svg: "sortAZ", title: "Sort the selected paragraphs A to Z", mobile: false, onClick: sortParagraphs }),
            B({ svg: "marks", title: "Show formatting marks", mobile: false, active: marksOn, onClick: toggleMarks })
        ]);
        para.row([
            cmdBtn("align left", "Align left", null, "justifyLeft"),
            cmdBtn("align center", "Center", null, "justifyCenter"),
            cmdBtn("align right", "Align right", null, "justifyRight"),
            cmdBtn("align justify", "Justify", null, "justifyFull"),
            "|",
            D({ svg: "lineSpacing", title: "Line and paragraph spacing", menu: lineSpacingItems }),
            R.colorButton({
                id: "docShading", svg: "fill", title: "Shading", value: "#fff2cc",
                allowNone: true, noneLabel: "No colour", mobile: false, onPick: applyShading
            }),
            D({ svg: "borderBottom", title: "Borders", mobile: false, menu: borderItems })
        ]);

        home.group({ id: "styles", label: "Styles", icon: "paragraph", priority: 4 })
            .add(R.gallery({
                id: "docStyles", cls: "doc-styles", tileW: 80, visible: 6, minVisible: 2,
                moreTitle: "All styles",
                items: STYLE_TILES.map(function (s) {
                    return {
                        key: s.v, label: s.label,
                        html: '<span class="doc-gs-prev doc-gs-' + s.v + '">AaBbCc</span>' +
                            '<span class="doc-gs-name">' + esc(s.label) + "</span>",
                        active: function () { return currentStyle === s.v; },
                        onClick: function () { applyParagraphStyle(s.v); }
                    };
                })
            }))
            .add($styleSel);

        home.group({ id: "editing", label: "Editing", icon: "search", priority: 2 }).stack([
            B({ icon: "search", label: "Find", showLabel: true, key: "Ctrl+F", onClick: function () { openFind(false); } }),
            B({ icon: "exchange", label: "Replace", showLabel: true, key: "Ctrl+H", onClick: function () { openFind(true); } }),
            B({ icon: "i cursor", label: "Select all", showLabel: true, key: "Ctrl+A", onClick: selectAll })
        ]);

        /* ---------- Insert ---------- */
        var ins = R.tab("insert", "Insert");
        ins.group({ id: "pages", label: "Pages", svg: "pageBreak" })
            .add(R.big({ svg: "pageBreak", label: "Page break", key: "Ctrl+Enter", onClick: insertPageBreak }));
        ins.group({ id: "tables", label: "Tables", svg: "table" })
            .add(R.big({ svg: "table", label: "Table", onOpen: openTableGrid, menu: true }));
        ins.group({ id: "illustrations", label: "Illustrations", svg: "picture" })
            .add(R.big({ svg: "picture", label: "Pictures", menu: imageMenuItems }))
            .add(R.big({ svg: "drawing", label: "Drawing", onClick: function () { drawingDialog(); } }));
        ins.group({ id: "links", label: "Links", svg: "link" })
            .add(R.big({ svg: "link", label: "Link", key: "Ctrl+K", onClick: linkDialog }))
            .add(R.big({ svg: "newComment", label: "Comment", key: "Ctrl+Alt+M", onClick: function () { commentDialog(null); } }));
        ins.group({ id: "hf", label: "Header & Footer", svg: "headerFooter" })
            .add(R.big({ svg: "headerFooter", label: "Header & footer", menu: hfMenuItems }))
            .add(R.big({ svg: "pageNumbers", label: "Page numbers", active: function () { return !!pageConf.pageNumbers; }, onClick: togglePageNumbers }));
        ins.group({ id: "text", label: "Text", icon: "font" }).stack([
            B({ svg: "hrule", label: "Horizontal line", showLabel: true, onClick: function () { exec("insertHorizontalRule"); } }),
            B({ icon: "quote left", label: "Quote", showLabel: true, onClick: function () { applyParagraphStyle("blockquote"); } }),
            B({ icon: "code", label: "Code block", showLabel: true, onClick: function () { applyParagraphStyle("pre"); } })
        ]);
        ins.group({ id: "symbols", label: "Symbols", svg: "symbol" })
            .add(R.big({ svg: "symbol", label: "Symbol", title: "Special characters", onClick: specialCharsDialog }))
            .add(R.big({ svg: "footnote", label: "Footnote", key: "Ctrl+Alt+F", onClick: insertFootnote }));

        /* ---------- Draw ---------- */
        var draw = R.tab("draw", "Draw");
        var pens = draw.group({ id: "pens", label: "Pens", svg: "pen" });
        OfficeSketch.PENS.forEach(function (p) {
            pens.add(R.big({
                iconHtml: OfficeSketch.penIcon(p), label: p.label,
                title: "Draw with the " + p.label.toLowerCase(),
                onClick: function () { drawingDialog(p.id); }
            }));
        });
        draw.group({ id: "canvas", label: "Canvas", svg: "drawing" })
            .add(R.big({ svg: "drawing", label: "Drawing canvas", onClick: function () { drawingDialog(); } }));

        /* ---------- Layout ---------- */
        var lay = R.tab("layout", "Layout");
        lay.group({ id: "setup", label: "Page Setup", svg: "margins", priority: 5 })
            .add(R.big({ svg: "margins", label: "Margins", menu: marginItems }))
            .add(R.big({ svg: "orientation", label: "Orientation", menu: orientationItems }))
            .add(R.big({ svg: "pageSize", label: "Size", menu: sizeItems }))
            .add(R.big({ svg: "columns", label: "Columns", menu: layoutMenuItems }))
            .add(R.big({
                svg: "pageBreak", label: "Breaks", menu: function () {
                    return [{ label: "Page break", icon: "file outline", key: "Ctrl+Enter", action: insertPageBreak }];
                }
            }));
        lay.group({ id: "hf", label: "Header & Footer", svg: "headerFooter" })
            .add(R.big({ svg: "headerFooter", label: "Header & footer", menu: hfMenuItems }))
            .add(R.big({ svg: "pageNumbers", label: "Page numbers", active: function () { return !!pageConf.pageNumbers; }, onClick: togglePageNumbers }));
        lay.group({ id: "paragraph", label: "Paragraph", svg: "lineSpacing" }).stack([
            D({ svg: "lineSpacing", label: "Line spacing", showLabel: true, menu: lineSpacingItems }),
            B({ icon: "indent", label: "Increase indent", showLabel: true, onClick: function () { exec("indent"); } }),
            B({ icon: "outdent", label: "Decrease indent", showLabel: true, onClick: function () { exec("outdent"); } })
        ]);
        lay.group({ id: "dialog", label: "Page setup", svg: "pageSetup" })
            .add(R.big({ svg: "pageSetup", label: "Page setup", onClick: pageSetupDialog }));

        /* ---------- References ---------- */
        var refs = R.tab("references", "References");
        refs.group({ id: "toc", label: "Table of Contents", svg: "toc" })
            .add(R.big({ svg: "toc", label: "Table of contents", title: "Insert a table of contents built from the headings", onClick: insertToc }))
            .add(R.big({ svg: "tocUpdate", label: "Update table", enabled: hasToc, onClick: updateToc }));
        refs.group({ id: "footnotes", label: "Footnotes", svg: "footnote" })
            .add(R.big({ svg: "footnote", label: "Insert footnote", key: "Ctrl+Alt+F", onClick: insertFootnote }));

        /* ---------- Review ---------- */
        var rev = R.tab("review", "Review");
        rev.group({ id: "proofing", label: "Proofing", svg: "spelling" })
            .add(R.big({ svg: "spelling", label: "Spelling", title: "Check spelling as you type", active: function () { return editor.spellcheck; }, onClick: toggleSpellcheck }))
            .add(R.big({ svg: "wordCount", label: "Word count", onClick: wordCountDialog }));
        rev.group({ id: "comments", label: "Comments", svg: "comments" })
            .add(R.big({ svg: "newComment", label: "New comment", key: "Ctrl+Alt+M", onClick: function () { commentDialog(null); } }))
            .add(R.big({
                svg: "comments", label: "Show comments", active: commentsPanelVisible,
                onClick: function () { showCommentsPanel(!commentsPanelVisible()); OfficeRibbon.refresh(); }
            }));
        rev.group({ id: "tracking", label: "Tracking", svg: "trackChanges" })
            .add(R.big({
                svg: "trackChanges", label: "Suggest edits", title: "Track changes as suggestions",
                active: function () { return suggesting; },
                onClick: function () { setSuggesting(!suggesting); OfficeRibbon.refresh(); }
            }));
        rev.group({ id: "changes", label: "Changes", svg: "accept" })
            .add(R.big({
                svg: "accept", label: "Accept all", enabled: function () { return allSuggestions().length > 0; },
                onClick: function () { resolveAllSuggestions(true); OfficeRibbon.refresh(); }
            }))
            .add(R.big({
                svg: "reject", label: "Reject all", enabled: function () { return allSuggestions().length > 0; },
                onClick: function () { resolveAllSuggestions(false); OfficeRibbon.refresh(); }
            }));

        /* ---------- View ---------- */
        var view = R.tab("view", "View");
        view.group({ id: "show", label: "Show", svg: "marks" })
            .add(R.big({ svg: "marks", label: "Formatting marks", active: marksOn, onClick: toggleMarks }))
            .add(R.big({
                svg: "layoutBoxes", label: "Layout boxes",
                active: function () { return document.body.classList.contains("doc-show-boxes"); },
                onClick: function () { toggleLayoutBoxes(); OfficeRibbon.refresh(); }
            }))
            .add(R.big({
                svg: "comments", label: "Comments", active: commentsPanelVisible,
                onClick: function () { showCommentsPanel(!commentsPanelVisible()); OfficeRibbon.refresh(); }
            }));
        view.group({ id: "zoom", label: "Zoom", svg: "zoomIn" })
            .add(R.big({ svg: "zoomOut", label: "Zoom out", key: "Ctrl+-", onClick: function () { OfficeApp.zoomOut(); } }))
            .add(R.big({ svg: "zoom100", label: "100%", key: "Ctrl+0", onClick: function () { OfficeApp.setZoom(100); } }))
            .add(R.big({ svg: "zoomIn", label: "Zoom in", key: "Ctrl+=", onClick: function () { OfficeApp.zoomIn(); } }))
            .add(R.big({ svg: "pageWidth", label: "Page width", onClick: function () { fitPageWidth(false); } }));
        view.group({ id: "appearance", label: "Appearance", svg: "darkTheme" })
            .add(R.big({
                svg: "darkTheme", label: "Dark theme", active: function () { return OfficeApp.isDark(); },
                onClick: function () { OfficeApp.toggleTheme(); OfficeRibbon.refresh(); }
            }));

        /* ---------- Picture Format (contextual) ---------- */
        var pf = R.tab("pictureformat", "Picture Format", {
            contextual: true,
            when: function () { return !!selectedImg && editor.contains(selectedImg); }
        });
        pf.group({ id: "adjust", label: "Adjust", svg: "crop" })
            .add(R.big({ svg: "crop", label: "Crop", onClick: function () { cropPictureDialog(selectedImg); } }))
            .add(R.big({ svg: "resetPicture", label: "Reset picture", title: "Remove the crop and border and restore the original size", onClick: function () { resetPicture(selectedImg); } }));
        pf.group({ id: "border", label: "Picture Border", svg: "outline" })
            .add(R.colorButton({ id: "docImgBorder", big: true, svg: "outline", label: "Border", title: "Picture border", value: "#000000", allowNone: true, noneLabel: "No border", onPick: applyPictureBorderColor }))
            .add(R.big({ svg: "lineWeight", label: "Weight", menu: pictureWeightItems }));
        pf.group({ id: "arrange", label: "Arrange", svg: "arrange" })
            .add(R.big({ svg: "wrapText", label: "Wrap text", menu: pictureWrapItems }))
            .add(R.big({ svg: "alignObjects", label: "Align", menu: pictureAlignItems }))
            .add(R.big({ svg: "rotate", label: "Rotate", menu: pictureRotateItems }));
        pf.group({ id: "size", label: "Size", svg: "formatPane" })
            .add(R.big({ svg: "formatPane", label: "Size & properties", onClick: function () { imageSizeDialog(selectedImg); } }));
    }

    /* ---------- Home: font ---------- */
    /* the element the selection's text is set in. A selection that starts
       between nodes is about the node after it - which is how a size or a
       style leaves it (wrapSelection selects from before its first new
       span), so reading the container instead read the size from before
       the change, and Grow font stepped from the old size again: it
       worked once */
    function selectionFontEl() {
        var n = savedRange ? savedRange.startContainer : null;
        if (n && n.nodeType === 1 && !savedRange.collapsed && savedRange.startOffset < n.childNodes.length) {
            n = n.childNodes[savedRange.startOffset];
        }
        if (n && n.nodeType === 3) n = n.parentNode;
        return n && n.nodeType === 1 && editor.contains(n) ? n : null;
    }
    function currentFontPt() {
        var v = parseInt($sizeSel.val(), 10);
        var n = selectionFontEl();
        if (n) {
            var px = parseFloat(window.getComputedStyle(n).fontSize);
            if (px > 0) v = Math.round(px * 72 / 96);
        }
        return v || 11;
    }
    // the next size on the list up or down, as Word's grow / shrink do
    function stepFontSize(dir) {
        var cur = currentFontPt(), next = cur;
        var i;
        if (dir > 0) {
            next = cur + 10;
            for (i = 0; i < FONT_SIZES.length; i++) if (FONT_SIZES[i] > cur) { next = FONT_SIZES[i]; break; }
            next = Math.min(400, next);
        } else {
            next = Math.max(1, cur - 1);
            for (i = FONT_SIZES.length - 1; i >= 0; i--) if (FONT_SIZES[i] < cur) { next = FONT_SIZES[i]; break; }
        }
        if (next === cur) return;
        applyFontSize(next);
        if ($sizeSel.find('option[value="' + next + '"]').length) $sizeSel.val(String(next));
    }
    var CASES = [
        { key: "sentence", label: "Sentence case." },
        { key: "lower", label: "lowercase" },
        { key: "upper", label: "UPPERCASE" },
        { key: "title", label: "Capitalize Each Word" },
        { key: "toggle", label: "tOGGLE cASE" }
    ];
    function caseMenuItems() {
        return CASES.map(function (c) {
            return { label: c.label, action: function () { changeCase(c.key); } };
        });
    }
    /* Change case rewrites the characters of the selected text nodes in
       place, one for one, so the formatting runs, the selection and the
       undo snapshot all stay where they were. A character whose other
       case is longer (German sharp s) is left as it is. */
    function changeCase(mode) {
        if (inHeaderFooter()) return;
        restoreSel();
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        var range = sel.getRangeAt(0);
        if (!editor.contains(range.commonAncestorContainer)) return;
        if (range.collapsed) {
            OfficeApp.setStatus("Select the text to change first", "info", 3000);
            return;
        }
        var rootEl = range.commonAncestorContainer.nodeType === 3 ?
            range.commonAncestorContainer.parentNode : range.commonAncestorContainer;
        var walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, null);
        var nodes = [];
        while (walker.nextNode()) {
            if (range.intersectsNode(walker.currentNode)) nodes.push(walker.currentNode);
        }
        var one = function (c, f) {
            var r = f(c);
            return r.length === 1 ? r : c;
        };
        var up = function (c) { return one(c, function (x) { return x.toUpperCase(); }); };
        var low = function (c) { return one(c, function (x) { return x.toLowerCase(); }); };
        var isLetter = function (c) { return c.toUpperCase() !== c.toLowerCase(); };
        var wordStart = true, sentenceStart = true;
        nodes.forEach(function (tn) {
            var t = tn.nodeValue;
            var a = tn === range.startContainer ? range.startOffset : 0;
            var b = tn === range.endContainer ? range.endOffset : t.length;
            var out = "";
            for (var i = a; i < b; i++) {
                var c = t.charAt(i), r = c;
                if (mode === "lower") r = low(c);
                else if (mode === "upper") r = up(c);
                else if (mode === "toggle") r = (c === up(c)) ? low(c) : up(c);
                else if (mode === "title") r = wordStart ? up(c) : low(c);
                else if (mode === "sentence") r = (sentenceStart && isLetter(c)) ? up(c) : low(c);
                if (isLetter(c)) { wordStart = false; sentenceStart = false; }
                else if (/\s/.test(c)) wordStart = true;
                if (/[.!?]/.test(c)) sentenceStart = true;
                out += r;
            }
            if (out !== t.substring(a, b)) tn.nodeValue = t.substring(0, a) + out + t.substring(b);
        });
        try {
            sel.removeAllRanges();
            sel.addRange(range);
            savedRange = range.cloneRange();
        } catch (e) { }
        afterEdit(true);
    }
    function applyHighlight(v) {
        if (inHeaderFooter()) return;
        restoreSel();
        try {
            if (!document.execCommand("hiliteColor", false, v || "transparent")) {
                document.execCommand("backColor", false, v || "transparent");
            }
        } catch (e) {
            try { document.execCommand("backColor", false, v || "transparent"); } catch (e2) { }
        }
        afterEdit(true);
    }
    function applyFontColor(v) {
        if (inHeaderFooter() || !v) return;
        restoreSel();
        try { document.execCommand("foreColor", false, v); } catch (e) { }
        afterEdit(true);
    }

    /* ---------- Home: paragraph ---------- */
    function lineSpacingItems() {
        var cur = currentLineSpacing();
        return LINE_SPACINGS.map(function (v) {
            return {
                label: v === "1" ? "Single (1.0)" : v,
                checked: cur === v,
                action: function () { setLineSpacing(v); }
            };
        });
    }
    // paragraph shading: the block's background, which the .docx writer
    // turns into the paragraph's w:shd
    function applyShading(v) {
        if (inHeaderFooter()) return;
        restoreSel();
        var blocks = getSelectedBlocks();
        if (!blocks.length) return;
        blocks.forEach(function (b) {
            b.style.backgroundColor = v || "";
            if (!b.getAttribute("style")) b.removeAttribute("style");
        });
        afterEdit(true);
        updatePageGuides();
    }
    /* Paragraph borders as Word draws them: a 0.75pt rule a point away from
       the text (border-* + padding-*, which the .docx writer turns into
       w:pBdr with that w:space). */
    var BORDER_RULE = "0.75pt solid #000000";
    function setBlockBorders(sides) {
        if (inHeaderFooter()) return;
        restoreSel();
        var blocks = getSelectedBlocks();
        if (!blocks.length) return;
        var all = ["top", "right", "bottom", "left"];
        blocks.forEach(function (b, i) {
            all.forEach(function (s) {
                // a box around several paragraphs: no rules between them
                var on = sides.indexOf(s) >= 0;
                if (sides.join() === "top,right,bottom,left" && blocks.length > 1) {
                    if (s === "top" && i > 0) on = false;
                    if (s === "bottom" && i < blocks.length - 1) on = false;
                }
                b.style["border" + s.charAt(0).toUpperCase() + s.substring(1)] = on ? BORDER_RULE : "";
                b.style["padding" + s.charAt(0).toUpperCase() + s.substring(1)] = on ? "1pt" : "";
            });
            if (!b.getAttribute("style")) b.removeAttribute("style");
        });
        afterEdit(true);
        updatePageGuides();
    }
    function borderItems() {
        return [
            { label: "Bottom border", html: OfficeIcons.get("borderBottom") + "<span>Bottom border</span>", action: function () { setBlockBorders(["bottom"]); } },
            { label: "Top border", html: OfficeIcons.get("borderTop") + "<span>Top border</span>", action: function () { setBlockBorders(["top"]); } },
            { label: "Outside borders", html: OfficeIcons.get("borderOutside") + "<span>Outside borders</span>", action: function () { setBlockBorders(["top", "right", "bottom", "left"]); } },
            { label: "No border", html: OfficeIcons.get("borderNone") + "<span>No border</span>", action: function () { setBlockBorders([]); } }
        ];
    }
    function sortParagraphs() {
        if (inHeaderFooter()) return;
        restoreSel();
        var blocks = getSelectedBlocks().filter(function (b) {
            return !b.classList.contains("doc-pagebreak") && b.tagName !== "TABLE";
        });
        if (blocks.length < 2) {
            OfficeApp.setStatus("Select two or more paragraphs to sort", "info", 3000);
            return;
        }
        var parent = blocks[0].parentNode;
        if (!blocks.every(function (b) { return b.parentNode === parent; })) {
            OfficeApp.setStatus("Sort works on paragraphs next to each other", "error", 4000);
            return;
        }
        var anchor = blocks[blocks.length - 1].nextSibling;
        var sorted = blocks.slice().sort(function (a, b) {
            return (a.textContent || "").trim().localeCompare((b.textContent || "").trim(), undefined,
                { numeric: true, sensitivity: "base" });
        });
        sorted.forEach(function (b) { parent.insertBefore(b, anchor); });
        afterEdit(true);
        updatePageGuides();
    }
    function marksOn() { return document.body.classList.contains("doc-show-marks"); }
    function toggleMarks() {
        var on = !marksOn();
        document.body.classList.toggle("doc-show-marks", on);
        OfficeApp.setSetting("marks", on);
        OfficeRibbon.refresh();
    }

    /* ---------- Home: format painter ----------
       Picks up the look of the text at the caret (font, size, colour,
       highlight, bold / italic / underline / strike) and lays it on the
       next selection made in the document. A double-click keeps it on
       until Escape or another click on the button. */
    var painter = null;
    function readCaretFormat() {
        var n = savedRange ? savedRange.startContainer : null;
        if (n && n.nodeType === 3) n = n.parentNode;
        if (!n || n.nodeType !== 1 || !editor.contains(n)) return null;
        var cs = window.getComputedStyle(n);
        var deco = "";
        for (var e = n; e && e !== editor; e = e.parentNode) {
            if (e.nodeType === 1) deco += " " + (window.getComputedStyle(e).textDecorationLine || "");
        }
        var bg = "";
        for (var h = n; h && h !== editor; h = h.parentNode) {
            if (h.nodeType !== 1 || /^(P|H[1-6]|LI|DIV|BLOCKQUOTE|PRE|TD|TH)$/.test(h.tagName)) break;
            var c = window.getComputedStyle(h).backgroundColor;
            if (c && c !== "transparent" && !/rgba\(0, 0, 0, 0\)/.test(c)) { bg = c; break; }
        }
        var fam = String(cs.fontFamily || "").replace(/['"]/g, "").split(",")[0].trim();
        return {
            family: fam,
            pt: Math.round(parseFloat(cs.fontSize) * 72 / 96),
            bold: (parseInt(cs.fontWeight, 10) || 400) >= 600,
            italic: cs.fontStyle === "italic",
            underline: deco.indexOf("underline") >= 0,
            strike: deco.indexOf("line-through") >= 0,
            color: cs.color,
            highlight: bg
        };
    }
    function startPainter(sticky) {
        if (painter && !sticky) { stopPainter(); return; }
        var f = readCaretFormat();
        if (!f) {
            OfficeApp.setStatus("Put the cursor in the text whose format to copy", "info", 3000);
            return;
        }
        painter = { fmt: f, sticky: !!sticky };
        document.body.classList.add("doc-painting");
        OfficeApp.setStatus(sticky ? "Format painter on - select text to format, Esc to stop" :
            "Select the text to format", "info", 4000);
        OfficeRibbon.refresh();
    }
    function stopPainter() {
        painter = null;
        document.body.classList.remove("doc-painting");
        OfficeRibbon.refresh();
    }
    function applyPainter() {
        if (!painter) return;
        var sel = window.getSelection();
        if (!sel || sel.isCollapsed || !sel.rangeCount || !editor.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
        savedRange = sel.getRangeAt(0).cloneRange();
        var f = painter.fmt;
        try {
            document.execCommand("removeFormat");
            if (f.bold) document.execCommand("bold");
            if (f.italic) document.execCommand("italic");
            if (f.underline) document.execCommand("underline");
            if (f.strike) document.execCommand("strikeThrough");
            if (f.color) document.execCommand("foreColor", false, f.color);
            if (f.highlight) document.execCommand("hiliteColor", false, f.highlight);
        } catch (e) { }
        savedRange = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : savedRange;
        if (f.family && OfficeFonts.isOffered(f.family)) applyFontFamily(f.family, true);
        if (f.pt) applyFontSize(f.pt, true);
        afterEdit(true);
        if (!painter.sticky) stopPainter();
    }

    /* ---------- Insert / Layout: page ---------- */
    function togglePageNumbers() {
        pageConf.pageNumbers = !pageConf.pageNumbers;
        applyPageSetup();
        afterEdit(true);
        OfficeRibbon.refresh();
    }
    function hfMenuItems() {
        return [
            { label: "Same on all pages", checked: pageConf.hfMode === "all", action: function () { setHfMode("all"); } },
            { label: "All pages except the first", checked: pageConf.hfMode === "except-first", action: function () { setHfMode("except-first"); } },
            { label: "None", checked: pageConf.hfMode === "none", action: function () { setHfMode("none"); } }
        ];
    }
    // Word's margin presets, in millimetres
    var MARGIN_PRESETS = [
        { label: "Normal", sub: "2.54 cm all round", m: { top: 25.4, right: 25.4, bottom: 25.4, left: 25.4 } },
        { label: "Narrow", sub: "1.27 cm all round", m: { top: 12.7, right: 12.7, bottom: 12.7, left: 12.7 } },
        { label: "Moderate", sub: "2.54 cm top and bottom, 1.91 cm sides", m: { top: 25.4, right: 19.05, bottom: 25.4, left: 19.05 } },
        { label: "Wide", sub: "2.54 cm top and bottom, 5.08 cm sides", m: { top: 25.4, right: 50.8, bottom: 25.4, left: 50.8 } },
        { label: "Compact", sub: "2 cm all round", m: { top: 20, right: 20, bottom: 20, left: 20 } }
    ];
    function marginItems() {
        var m = pageConf.margins;
        var items = MARGIN_PRESETS.map(function (p) {
            var same = Math.abs(m.top - p.m.top) < 0.1 && Math.abs(m.right - p.m.right) < 0.1 &&
                Math.abs(m.bottom - p.m.bottom) < 0.1 && Math.abs(m.left - p.m.left) < 0.1;
            return {
                label: p.label + "  (" + p.sub + ")", checked: same,
                action: function () {
                    pageConf.margins = { top: p.m.top, right: p.m.right, bottom: p.m.bottom, left: p.m.left };
                    applyPageSetup();
                    afterEdit(true);
                }
            };
        });
        items.push({ sep: true });
        items.push({ label: "Custom margins...", icon: "sliders horizontal", action: pageSetupDialog });
        return items;
    }
    function orientationItems() {
        return [["portrait", "Portrait"], ["landscape", "Landscape"]].map(function (o) {
            return {
                label: o[1], checked: pageConf.orientation === o[0],
                action: function () { pageConf.orientation = o[0]; applyPageSetup(); afterEdit(true); }
            };
        });
    }
    function sizeItems() {
        return Object.keys(PAGE_SIZES).map(function (k) {
            var d = PAGE_SIZES[k];
            return {
                label: k + "  (" + d.w + " x " + d.h + " mm)", checked: pageConf.size === k,
                action: function () { pageConf.size = k; applyPageSetup(); afterEdit(true); }
            };
        });
    }

    /* ---------- References ---------- */
    // a footnote: the reference in the text, its note under a rule at the
    // foot of the page (renderFootnoteAreas), where it is typed
    function insertFootnote() {
        if (inHeaderFooter()) return;
        restoreSel();
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount || !editor.contains(sel.getRangeAt(0).startContainer)) return;
        var id = "fn" + Date.now().toString(36) + Math.random().toString(36).substring(2, 5);
        footnotes[id] = "<p><br></p>";
        // placed with a Range, not insertHTML: Chrome lifts a non-editable
        // element out of the paragraph it is inserted into
        var range = sel.getRangeAt(0);
        range.deleteContents();
        var ref = document.createElement("sup");
        ref.className = "doc-fnref";
        ref.setAttribute("data-fn", id);
        ref.setAttribute("contenteditable", "false");
        ref.textContent = "*";
        range.insertNode(ref);
        range.setStartAfter(ref);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        savedRange = range.cloneRange();
        afterEdit(true);
        // lay the pages out now rather than on the counter's timer, which
        // would redraw the note areas - and drop the caret - after it is
        // put in the new note
        clearTimeout(countTimer);
        updateCounts();
        var fn = pageEl.querySelector('.doc-fn-area .doc-fn[data-fn="' + id + '"]');
        if (!fn) return;
        fn.focus();
        try {
            var r = document.createRange();
            r.selectNodeContents(fn.querySelector("p") || fn);
            r.collapse(false);
            var s = window.getSelection();
            s.removeAllRanges();
            s.addRange(r);
        } catch (err) { }
        fn.scrollIntoView({ block: "nearest" });
    }
    /* A table of contents is ordinary paragraphs: a "Contents" title, then
       each heading's text, a right tab with a dot leader at the margin, and
       the page it is on as the layout has it now. That is what Word stores
       once a TOC field is updated, so the layout, the PDF and the writers
       treat it as plain text with real tab stops (the DOCX writer wraps it
       in a TOC field Word can update). The .doc-toc class marks the lines,
       data-toc-level the heading level of an entry and data-toc-max the
       deepest heading the table lists (3 when absent; an imported table
       keeps its own range, Google Docs lists 1-6); a run of them is one
       table, which the editor frames with an "Update table" tab on top
       while the caret or the mouse is in it (tocOverlay, not saved).
       How a table looks is its data-toc-cfg (JSON on every entry, see
       TOC_DEFAULT), set from the options panel the tab's "..." opens; a
       table without one (made before, or imported) gets one read from how
       its lines look (tocCfgOf). */
    var ZWSP = String.fromCharCode(0x200B);
    var TOC_STEP_MM = 6.35;   // a quarter inch per level, as Google Docs
    var TOC_LINK_COLOR = "#1155cc";
    var TOC_DEFAULT = {
        pn: true,          // page numbers
        ld: "dot",         // the leader before them: none | dot | hyphen | underscore
        lk: false,         // entries drawn as links (blue, underlined)
        bd: true,          // the top level present in bold
        lv: [1, 2, 3],     // the heading levels listed
        ind: null          // indent per heading level 1-6, mm (null = steps)
    };
    function tocSelector(levels) {
        if (typeof levels === "number") {
            var n = levels;
            levels = [];
            for (var i = 1; i <= n; i++) levels.push(i);
        }
        return levels.map(function (l) { return l === 1 ? "h1:not(.doc-title)" : "h" + l; }).join(", ") || "h1:not(.doc-title)";
    }
    // the heading levels of a list that the document has
    function tocPresentLevels(levels) {
        return levels.filter(function (l) {
            var hs = editor.querySelectorAll(tocSelector([l]));
            for (var i = 0; i < hs.length; i++) {
                if (!hs[i].closest(".doc-fn-area, .doc-hf") && headingText(hs[i])) return true;
            }
            return false;
        });
    }
    // indents in steps from the top level present: Heading 2 chapters start
    // at the margin
    function tocDefaultIndents(levels) {
        var present = tocPresentLevels(levels);
        if (!present.length) present = levels.slice();
        var ind = [];
        for (var l = 1; l <= 6; l++) {
            // one step per listed level above it
            var rank = present.filter(function (p) { return p < l; }).length;
            ind.push(Math.round(rank * TOC_STEP_MM * 100) / 100);
        }
        return ind;
    }
    function normalizeTocCfg(c) {
        var cfg = {};
        Object.keys(TOC_DEFAULT).forEach(function (k) { cfg[k] = c && c[k] !== undefined ? c[k] : TOC_DEFAULT[k]; });
        cfg.pn = !!cfg.pn;
        cfg.lk = !!cfg.lk;
        cfg.bd = !!cfg.bd;
        if (["none", "dot", "hyphen", "underscore"].indexOf(cfg.ld) < 0) cfg.ld = "dot";
        cfg.lv = (Array.isArray(cfg.lv) ? cfg.lv : [1, 2, 3]).map(Number)
            .filter(function (l, i, a) { return l >= 1 && l <= 6 && a.indexOf(l) === i; })
            .sort();
        if (!cfg.lv.length) cfg.lv = [1];
        if (!Array.isArray(cfg.ind) || cfg.ind.length !== 6) cfg.ind = tocDefaultIndents(cfg.lv);
        cfg.ind = cfg.ind.map(function (v) {
            v = parseFloat(v);
            return isNaN(v) ? 0 : Math.max(0, Math.min(150, v));
        });
        return cfg;
    }
    /* the look of a table: its own data-toc-cfg, else what its lines show
       (a table from before the options, one read from a .docx) */
    function tocCfgOf(lines) {
        lines = lines || [];
        for (var i = 0; i < lines.length; i++) {
            var raw = lines[i].getAttribute("data-toc-cfg");
            if (!raw) continue;
            try { return normalizeTocCfg(JSON.parse(raw)); } catch (e) { }
        }
        var max = tocMaxOf(lines);
        var c = { lv: [] };
        for (var l = 1; l <= max; l++) c.lv.push(l);
        var entries = lines.filter(function (p) { return parseInt(p.getAttribute("data-toc-level"), 10) > 0; });
        if (entries.length) {
            var first = entries[0];
            var m = /right:[^:;]*:(\w+)/.exec(first.getAttribute("data-tabs") || "");
            c.pn = !!first.querySelector(".doc-tab");
            c.ld = m ? m[1] : (c.pn ? "none" : "dot");
            var a = first.querySelector("a");
            c.lk = !!a && !/inherit/.test(a.getAttribute("style") || "");
            var top = 9;
            entries.forEach(function (p) { top = Math.min(top, parseInt(p.getAttribute("data-toc-level"), 10)); });
            c.bd = entries.some(function (p) {
                return parseInt(p.getAttribute("data-toc-level"), 10) === top &&
                    parseInt(window.getComputedStyle(p).fontWeight, 10) >= 600;
            });
        }
        return normalizeTocCfg(c);
    }
    // an id to link to; Word's bookmark names look the same
    function headingAnchor(h) {
        if (!h.id) {
            var id;
            do {
                id = "_Toc" + Math.floor(100000000 + Math.random() * 899999999);
            } while (document.getElementById(id));
            h.id = id;
        }
        return h.id;
    }
    // the deepest heading level a table lists
    function tocMaxOf(lines) {
        var max = 0;
        (lines || []).forEach(function (p) {
            var v = parseInt(p.getAttribute("data-toc-max"), 10);
            if (v > max) max = v;
        });
        return max >= 1 ? Math.min(6, max) : 3;
    }
    function hasToc() { return !!editor.querySelector("p.doc-toc"); }
    // a heading's text, all of it when a page boundary divides it
    function headingText(h) {
        var parts = [];
        var el = h;
        for (var guard = 0; el && guard < 50; guard++) {
            var c = el.cloneNode(true);
            var drop = c.querySelectorAll("sup.doc-fnref, .doc-autobreak");
            for (var i = 0; i < drop.length; i++) drop[i].parentNode.removeChild(drop[i]);
            parts.push(c.textContent || "");
            var tok = el.getAttribute("data-split");
            el = tok ? editor.querySelector('[data-split-of="' + tok + '"]') : null;
        }
        return parts.join("").split(ZWSP).join("").replace(/\s+/g, " ").trim();
    }
    function tocEntries(levels) {
        var heads = editor.querySelectorAll(tocSelector(levels || 3));
        var out = [];
        for (var i = 0; i < heads.length; i++) {
            var h = heads[i];
            if (h.closest(".doc-fn-area, .doc-hf") || h.classList.contains("doc-split-tail")) continue;
            var text = headingText(h);
            if (!text) continue;
            out.push({
                el: h,
                level: parseInt(h.tagName.substring(1), 10),
                text: text,
                page: pageIndexAt(offsetTopInPage(h)) + 1
            });
        }
        return out;
    }
    function listLevels(levels) {
        if (!levels.length) return "1";
        var contiguous = levels[levels.length - 1] - levels[0] === levels.length - 1;
        return contiguous ? levels[0] + (levels.length > 1 ? "-" + levels[levels.length - 1] : "") : levels.join(", ");
    }
    /* the lines of a table: each entry links to its heading (Word's \h; the
       link is drawn as text unless the table shows links), then a right
       tab at the margin with the leader and the page number */
    function tocLinesHtml(entries, cfg) {
        cfg = cfg || normalizeTocCfg(null);
        var geo = pageGeometry();
        var tabPt = Math.round(geo.contentW * 0.75 * 10) / 10;
        var cfgAttr = ' data-toc-cfg="' + esc(JSON.stringify(cfg)) + '"';
        var maxLevel = cfg.lv[cfg.lv.length - 1];
        // what an older reader of the file still understands
        var maxAttr = maxLevel !== 3 ? ' data-toc-max="' + maxLevel + '"' : "";
        if (!entries.length) {
            return '<p class="doc-toc" data-toc-level="0"' + maxAttr + cfgAttr + ' style="margin-bottom:3pt;color:#80868b;">' +
                esc("No headings found - use Heading " + listLevels(cfg.lv) + " for the lines this table should list") + "</p>";
        }
        var top = 9;
        entries.forEach(function (e) { top = Math.min(top, e.level); });
        var linkCss = cfg.lk ? "color:" + TOC_LINK_COLOR + ";text-decoration:underline;" : "color:inherit;text-decoration:inherit;";
        var html = "";
        for (var i = 0; i < entries.length; i++) {
            var e = entries[i];
            var indPt = Math.round(cfg.ind[e.level - 1] * 72 / 25.4 * 100) / 100;
            var css = "margin-left:" + indPt + "pt;margin-bottom:3pt;" + (cfg.bd && e.level === top ? "font-weight:700;" : "");
            html += '<p class="doc-toc" data-toc-level="' + e.level + '"' + maxAttr + cfgAttr +
                (cfg.pn ? ' data-tabs="right:' + tabPt + ":" + cfg.ld + '"' : "") + ' style="' + css + '">' +
                '<a href="#' + esc(headingAnchor(e.el)) + '" style="' + linkCss + '">' + esc(e.text) + "</a>" +
                (cfg.pn ? '<span class="doc-tab"></span>' + e.page : "") + "</p>";
        }
        return html;
    }
    function tocSignature(entries) {
        return entries.map(function (e) { return e.level + "|" + e.page + "|" + e.text; }).join("\n");
    }
    /* the tables in the document: each a run of .doc-toc paragraphs that
       follow one another (a page spacer between two of them is the layout's) */
    function tocGroups() {
        var groups = [];
        var cur = null, last = null;
        var lines = editor.querySelectorAll("p.doc-toc");
        for (var i = 0; i < lines.length; i++) {
            var p = lines[i];
            if (p.closest(".doc-hf")) continue;
            var prev = p.previousElementSibling;
            while (prev && prev.classList.contains("doc-autobreak")) prev = prev.previousElementSibling;
            if (!cur || prev !== last) {
                cur = [];
                groups.push(cur);
            }
            cur.push(p);
            last = p;
        }
        return groups;
    }
    function tocGroupOf(node) {
        var p = node && node.nodeType === 1 ? node : (node ? node.parentNode : null);
        p = p && p.closest ? p.closest("p.doc-toc") : null;
        if (!p || !editor.contains(p)) return null;
        var groups = tocGroups();
        for (var i = 0; i < groups.length; i++) {
            if (groups[i].indexOf(p) >= 0) return groups[i];
        }
        return null;
    }
    function insertToc() {
        if (inHeaderFooter()) return;
        if (hasToc()) { updateToc(); return; }
        var cfg = normalizeTocCfg(null);
        var entries = tocEntries(cfg.lv);
        restoreSel();
        try {
            document.execCommand("insertHTML", false,
                '<p class="doc-toc doc-toc-title" style="font-size:16pt;margin-bottom:6pt;">Contents</p>' +
                tocLinesHtml(entries, cfg) + "<p><br></p>");
        } catch (e) { return; }
        afterEdit(true);
        updatePageGuides();
        // the table itself moved the headings: number it again
        updateToc(true);
        if (!entries.length) OfficeApp.setStatus("Table of contents added - give your headings a Heading 1-3 style, then click Update table", "info", 6000);
    }
    function updateTocQuiet() { updateToc(true); }
    /* updateToc rebuilds every table (or only `only`, one group, then with
       `cfg` as its new look when given) from the headings. The new lines
       can push the headings to other pages, so the numbers are taken
       again until they stop changing. */
    function updateToc(quiet, only, cfg) {
        if (!hasToc()) return;
        var groups = tocGroups();
        if (only) {
            var first = only[0];
            groups = groups.filter(function (g) { return g.indexOf(first) >= 0; });
        }
        if (!groups.length) return;
        // the headings each table lists, from the pages as laid out now
        var cfgs = groups.map(function (g) { return only && cfg ? normalizeTocCfg(cfg) : tocCfgOf(g); });
        var keys = cfgs.map(function (c) { return c.lv.join(","); });
        function entriesByMax() {
            var out = {};
            cfgs.forEach(function (c, i) { if (!out[keys[i]]) out[keys[i]] = tocEntries(c.lv); });
            return out;
        }
        var entries = entriesByMax();
        // then every page split is undone: the lines replaced may be cut in two
        removeAutoBreaks(editor);
        groups = tocGroups();
        if (only) groups = groups.filter(function (g) { return g.indexOf(first) >= 0; });
        if (!groups.length) return;
        // where each table goes once its lines are gone: the first old line
        var anchors = groups.map(function (g, i) {
            var lines = g.filter(function (p) { return !p.classList.contains("doc-toc-title"); });
            var title = g.filter(function (p) { return p.classList.contains("doc-toc-title"); })[0] || null;
            return { lines: lines, after: title, before: lines.length ? lines[0] : null, cfg: cfgs[i], key: keys[i] };
        });
        var caretInside = groups.some(function (g) {
            var sel = window.getSelection();
            return sel && sel.rangeCount && g.some(function (p) { return p.contains(sel.anchorNode); });
        });
        var sig = null;
        for (var pass = 0; pass < 4; pass++) {
            if (pass > 0) entries = entriesByMax();
            var s = Object.keys(entries).sort().map(function (m) { return m + ":" + tocSignature(entries[m]); }).join("\n");
            if (s === sig) break;
            sig = s;
            anchors.forEach(function (a) {
                var holder = document.createElement("div");
                holder.innerHTML = tocLinesHtml(entries[a.key], a.cfg);
                var fresh = Array.prototype.slice.call(holder.children);
                var ref = a.before || (a.after ? a.after.nextSibling : null);
                var parent = (a.before || a.after).parentNode;
                fresh.forEach(function (n) { parent.insertBefore(n, ref); });
                a.lines.forEach(function (p) { if (p.parentNode) p.parentNode.removeChild(p); });
                a.lines = fresh;
                a.before = fresh[0] || null;
            });
            dirtyFromY = null;
            updatePageGuides();
        }
        if (caretInside && anchors[0].lines[0]) {
            // the caret's line is gone: put it at the start of the new table
            try {
                var r = document.createRange();
                r.setStart(anchors[0].lines[0], 0);
                r.collapse(true);
                var sel = window.getSelection();
                sel.removeAllRanges();
                sel.addRange(r);
                savedRange = r.cloneRange();
            } catch (err) { }
        }
        afterEdit(true);
        scheduleTocOverlay();
        if (tocPanel && tocPanel.is(":visible")) syncTocPanel();
        if (quiet !== true) OfficeApp.setStatus("Table of contents updated");
    }
    // Ctrl+click on an entry: go to the heading it lists
    function followTocEntry(p) {
        if (p.classList.contains("doc-toc-title")) return false;
        var level = parseInt(p.getAttribute("data-toc-level"), 10);
        if (level === 0) return false;   // the "no headings" line
        var hit = null;
        // an imported entry links to its heading's bookmark
        var link = p.querySelector('a[href^="#"]');
        if (link) {
            try {
                var target = editor.querySelector("#" + CSS.escape(decodeURIComponent(link.getAttribute("href").substring(1))));
                if (target && /^H[1-6]$/.test(target.tagName)) hit = target;
            } catch (err) { }
        }
        var c = p.cloneNode(true);
        var tabs = c.querySelectorAll(".doc-tab");
        if (tabs.length) {
            // the text before the tab; the page number follows it
            var t = tabs[tabs.length - 1];
            var cut = document.createRange();
            cut.setStartBefore(t);
            cut.setEndAfter(c.lastChild);
            cut.deleteContents();
        }
        var want = (c.textContent || "").split(ZWSP).join("").replace(/\s+/g, " ").trim();
        var heads = editor.querySelectorAll("h1, h2, h3, h4, h5, h6");
        for (var i = 0; i < heads.length && !hit; i++) {
            var h = heads[i];
            if (h.classList.contains("doc-split-tail") || headingText(h) !== want) continue;
            if (!(level > 0) || parseInt(h.tagName.substring(1), 10) === level) hit = h;
        }
        if (!hit) {
            OfficeApp.setStatus("That heading is not in the document any more - update the table", "info", 4000);
            return true;
        }
        try {
            var r = document.createRange();
            r.setStart(hit, 0);
            r.collapse(true);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            savedRange = r.cloneRange();
        } catch (err) { }
        hit.scrollIntoView({ block: "start" });
        return true;
    }

    /* The frame and tab of the table the caret or the mouse is in: drawn
       in #page (layout px, zoomed with it) above the text, one box per
       page the table covers, the tab above the first. Editor chrome only -
       the PDF exporter skips .doc-toc-frame and print hides it. */
    var tocOverlay = null, tocHover = null, tocHoverTimer = null, tocOverlayTimer = null;
    function scheduleTocOverlay() {
        if (tocOverlayTimer) return;
        tocOverlayTimer = setTimeout(function () {
            tocOverlayTimer = null;
            drawTocOverlay();
        }, 0);
    }
    function caretTocGroup() {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) return null;
        return tocGroupOf(sel.anchorNode);
    }
    function drawTocOverlay() {
        if (!pageEl) return;
        var group = caretTocGroup();
        var active = !!group;
        if (!group && tocHover && tocHover[0] && tocHover[0].isConnected) group = tocGroupOf(tocHover[0]);
        if (!group) {
            if (tocOverlay) tocOverlay.style.display = "none";
            return;
        }
        if (!tocOverlay) {
            tocOverlay = document.createElement("div");
            tocOverlay.className = "doc-toc-frame of-noprint";
            tocOverlay.addEventListener("mouseenter", function () { clearTimeout(tocHoverTimer); });
            tocOverlay.addEventListener("mouseleave", leaveTocHover);
            pageEl.appendChild(tocOverlay);
        }
        tocOverlay.style.display = "";
        tocOverlay.classList.toggle("active", active);
        // one box per page the table is on
        var boxes = [];
        group.forEach(function (p) {
            var top = offsetTopInPage(p);
            var pg = pageIndexAt(top);
            var b = boxes.length ? boxes[boxes.length - 1] : null;
            if (!b || b.page !== pg) boxes.push(b = { page: pg, top: top, bottom: top });
            b.bottom = Math.max(b.bottom, top + p.offsetHeight);
        });
        var left = editor.offsetLeft - 6;
        var width = editor.offsetWidth + 12;
        var html = "";
        boxes.forEach(function (b, i) {
            html += '<div class="doc-toc-box" style="left:' + left + "px;top:" + (b.top - 4) + "px;width:" + width +
                "px;height:" + (b.bottom - b.top + 8) + 'px;"></div>';
            if (i === 0) {
                html += '<div class="doc-toc-tab" style="left:' + left + "px;top:" + (b.top - 4) + 'px;">' +
                    '<button type="button" class="doc-toc-update" title="Update the table from the headings (Ctrl+click an entry to go to its heading)">' +
                    '<i class="sync alternate icon"></i>Update table</button>' +
                    '<button type="button" class="doc-toc-more" title="Table of contents options">' +
                    '<i class="ellipsis horizontal icon"></i></button></div>';
            }
        });
        tocOverlay.innerHTML = html;
        function framedGroup() {
            return caretTocGroup() || (tocHover && tocHover[0] && tocHover[0].isConnected ? tocGroupOf(tocHover[0]) : null);
        }
        // keep the caret where it is: the buttons never take the focus
        Array.prototype.forEach.call(tocOverlay.querySelectorAll("button"), function (b) {
            b.addEventListener("mousedown", function (e) { e.preventDefault(); });
        });
        tocOverlay.querySelector(".doc-toc-update").addEventListener("click", function (e) {
            e.preventDefault();
            updateToc(false, framedGroup() || undefined);
        });
        tocOverlay.querySelector(".doc-toc-more").addEventListener("click", function (e) {
            e.preventDefault();
            var g = framedGroup();
            if (g) openTocPanel(g);
        });
    }

    /* ---------- Table of contents options ----------
       A side panel like Google Docs': a format (plain, dotted, links),
       page numbers and their leader, bold top level, and which heading
       levels are listed at which indent. Every change restyles the table
       at once (one undo step each). The panel follows the table by its
       place among the tables, as its lines are made again on every change. */
    var tocPanel = null, tocPanelIdx = -1, tocIndentTimer = null;
    var TOC_FORMATS = [
        { id: "plain", label: "Plain text", cfg: { pn: true, ld: "none", lk: false } },
        { id: "dotted", label: "Dotted", cfg: { pn: true, ld: "dot", lk: false } },
        { id: "links", label: "Links", cfg: { pn: false, lk: true } }
    ];
    function tocFormatOf(cfg) {
        if (cfg.lk && !cfg.pn) return "links";
        if (!cfg.lk && cfg.pn) return cfg.ld === "none" ? "plain" : "dotted";
        return "";
    }
    // the format cards' pictures: lines of a table in miniature
    function tocFormatSvg(id) {
        var lines = [[4, 22], [9, 20], [9, 18], [4, 22]];
        var s = '<svg viewBox="0 0 48 34" width="56" height="40" aria-hidden="true">';
        lines.forEach(function (l, i) {
            var y = 6 + i * 7.5;
            var col = id === "links" ? TOC_LINK_COLOR : "#3c4043";
            s += '<rect x="' + l[0] + '" y="' + (y - 1.2) + '" width="' + l[1] + '" height="2.4" rx="1" fill="' + col + '"/>';
            if (id !== "links") {
                if (id === "dotted") {
                    for (var x = l[0] + l[1] + 2; x < 39; x += 2.6) s += '<rect x="' + x + '" y="' + (y + 0.4) + '" width="1.2" height="1.2" fill="#80868b"/>';
                }
                s += '<rect x="41" y="' + (y - 1.2) + '" width="3" height="2.4" rx="0.6" fill="#3c4043"/>';
            }
        });
        return s + "</svg>";
    }
    function tocPanelGroup() {
        var groups = tocGroups();
        return tocPanelIdx >= 0 && tocPanelIdx < groups.length ? groups[tocPanelIdx] : null;
    }
    function buildTocPanel() {
        var h = '<div id="docTocPanel" class="of-noprint">' +
            '<div class="doc-cmt-head"><i class="list ul icon"></i> Table of contents' +
            '<button type="button" class="of-te-btn doc-cmt-close" title="Close panel"><i class="close icon"></i></button></div>' +
            '<div class="doc-toc-panel-body">' +
            '<div class="doc-toc-sec">Formatting</div><div class="doc-toc-card">' +
            '<div class="doc-toc-formats">';
        TOC_FORMATS.forEach(function (f) {
            h += '<button type="button" class="doc-toc-format" data-fmt="' + f.id + '" title="' + f.label + '">' +
                tocFormatSvg(f.id) + "<span>" + f.label + "</span></button>";
        });
        h += "</div>" +
            '<label class="doc-toc-opt"><input type="checkbox" data-opt="pn"> Show page numbers</label>' +
            '<div class="doc-toc-opt doc-toc-leader"><label><input type="checkbox" data-opt="leader"> Show tab leader</label>' +
            '<select class="of-tselect" data-opt="ld">' +
            '<option value="dot">. . . . . . . .</option><option value="hyphen">- - - - - - -</option>' +
            '<option value="underscore">________</option></select></div>' +
            '<label class="doc-toc-opt"><input type="checkbox" data-opt="lk"> Show as links</label>' +
            '<label class="doc-toc-opt"><input type="checkbox" data-opt="bd"> Bold top level</label>' +
            "</div>" +
            '<div class="doc-toc-sec">Heading levels</div><div class="doc-toc-card">' +
            '<div class="doc-toc-levhead"><span>Heading</span><span>Indent</span></div>';
        for (var l = 1; l <= 6; l++) {
            h += '<div class="doc-toc-level" data-level="' + l + '">' +
                '<label><input type="checkbox" data-lv="' + l + '"> Heading ' + l + "</label>" +
                '<span class="doc-toc-ind"><input type="number" class="of-tinput" min="0" max="150" step="0.05" data-ind="' + l + '"> mm</span></div>';
        }
        h += '<div class="doc-toc-note">Levels the document has no heading of are greyed.</div></div></div></div>';
        tocPanel = $(h);
        tocPanel.find(".doc-cmt-close").on("click", closeTocPanel);
        tocPanel.on("click", ".doc-toc-format", function () {
            var f = TOC_FORMATS.filter(function (x) { return x.id === this.getAttribute("data-fmt"); }, this)[0];
            if (!f) return;
            var cfg = currentPanelCfg();
            Object.keys(f.cfg).forEach(function (k) { cfg[k] = f.cfg[k]; });
            applyTocCfg(cfg);
        });
        tocPanel.on("change", "input[type=checkbox], select", function () {
            var cfg = currentPanelCfg();
            var opt = this.getAttribute("data-opt");
            var lv = this.getAttribute("data-lv");
            if (opt === "pn") cfg.pn = this.checked;
            else if (opt === "leader") cfg.ld = this.checked ? (tocPanel.find("select[data-opt=ld]").val() || "dot") : "none";
            else if (opt === "ld") cfg.ld = this.value;
            else if (opt === "lk") cfg.lk = this.checked;
            else if (opt === "bd") cfg.bd = this.checked;
            else if (lv) {
                var n = parseInt(lv, 10);
                var set = cfg.lv.filter(function (x) { return x !== n; });
                if (this.checked) set.push(n);
                if (!set.length) { this.checked = true; return; }   // a table lists something
                cfg.lv = set.sort();
                // indents step again from the new top level
                cfg.ind = tocDefaultIndents(cfg.lv);
            }
            applyTocCfg(cfg);
        });
        tocPanel.on("input", "input[data-ind]", function () {
            var input = this;
            clearTimeout(tocIndentTimer);
            tocIndentTimer = setTimeout(function () {
                var v = parseFloat(input.value);
                if (isNaN(v)) return;
                var cfg = currentPanelCfg();
                cfg.ind[parseInt(input.getAttribute("data-ind"), 10) - 1] = v;
                applyTocCfg(cfg, true);
            }, 400);
        });
        $("body").append(tocPanel);
    }
    function currentPanelCfg() {
        var g = tocPanelGroup();
        return JSON.parse(JSON.stringify(tocCfgOf(g || [])));
    }
    function applyTocCfg(cfg, keepInputs) {
        var g = tocPanelGroup();
        if (!g) { closeTocPanel(); return; }
        updateToc(true, g, cfg);
        syncTocPanel(keepInputs);
    }
    function openTocPanel(group) {
        if (!tocPanel) buildTocPanel();
        tocPanelIdx = -1;
        tocGroups().forEach(function (g, i) { if (g.indexOf(group[0]) >= 0) tocPanelIdx = i; });
        var bar = document.getElementById("toolbar");
        if (bar) tocPanel.css("top", Math.round(bar.getBoundingClientRect().bottom) + 4 + "px");
        tocPanel.show();
        syncTocPanel();
    }
    function closeTocPanel() {
        if (tocPanel) tocPanel.hide();
        tocPanelIdx = -1;
    }
    // the panel shows the table's look as it is now
    function syncTocPanel(keepInputs) {
        if (!tocPanel) return;
        var g = tocPanelGroup();
        if (!g) { closeTocPanel(); return; }
        var cfg = tocCfgOf(g);
        var fmt = tocFormatOf(cfg);
        tocPanel.find(".doc-toc-format").each(function () {
            this.classList.toggle("active", this.getAttribute("data-fmt") === fmt);
        });
        tocPanel.find("input[data-opt=pn]").prop("checked", cfg.pn);
        tocPanel.find("input[data-opt=leader]").prop("checked", cfg.ld !== "none").prop("disabled", !cfg.pn);
        tocPanel.find("select[data-opt=ld]").val(cfg.ld === "none" ? "dot" : cfg.ld).prop("disabled", !cfg.pn || cfg.ld === "none");
        tocPanel.find(".doc-toc-leader").toggleClass("disabled", !cfg.pn);
        tocPanel.find("input[data-opt=lk]").prop("checked", cfg.lk);
        tocPanel.find("input[data-opt=bd]").prop("checked", cfg.bd);
        var present = tocPresentLevels([1, 2, 3, 4, 5, 6]);
        for (var l = 1; l <= 6; l++) {
            var on = cfg.lv.indexOf(l) >= 0;
            var $row = tocPanel.find('.doc-toc-level[data-level="' + l + '"]');
            $row.toggleClass("absent", present.indexOf(l) < 0);
            $row.find("input[data-lv]").prop("checked", on);
            var $ind = $row.find("input[data-ind]").prop("disabled", !on);
            if (!keepInputs || document.activeElement !== $ind[0]) $ind.val(cfg.ind[l - 1]);
        }
    }
    function leaveTocHover() {
        clearTimeout(tocHoverTimer);
        // time to cross from the lines to the tab above them
        tocHoverTimer = setTimeout(function () {
            tocHover = null;
            scheduleTocOverlay();
        }, 400);
    }
    function trackTocHover(e) {
        var p = e.target && e.target.closest ? e.target.closest("p.doc-toc") : null;
        if (p && editor.contains(p)) {
            clearTimeout(tocHoverTimer);
            if (!tocHover || tocHover.indexOf(p) < 0) {
                tocHover = tocGroupOf(p);
                scheduleTocOverlay();
            }
        } else if (tocHover && !(e.target.closest && e.target.closest(".doc-toc-frame"))) {
            leaveTocHover();
        }
    }

    /* ---------- Review / View ---------- */
    function toggleSpellcheck() {
        editor.spellcheck = !editor.spellcheck;
        OfficeApp.setSetting("spellcheck", editor.spellcheck);
        editor.focus();
        OfficeRibbon.refresh();
    }
    function wordCountDialog() {
        var text = editor.innerText || "";
        var sel = window.getSelection();
        var selText = (sel && !sel.isCollapsed && sel.rangeCount && editor.contains(sel.getRangeAt(0).commonAncestorContainer)) ?
            sel.toString() : "";
        var count = function (t) {
            return {
                words: (t.match(/\S+/g) || []).length,
                chars: t.replace(/\n/g, "").length,
                charsNoSp: t.replace(/\s/g, "").length,
                paras: (t.split(/\n+/).filter(function (x) { return x.trim(); })).length
            };
        };
        var all = count(text);
        var rows = [
            ["Pages", String(lastPages.length || 1)],
            ["Words", all.words],
            ["Characters (no spaces)", all.charsNoSp],
            ["Characters (with spaces)", all.chars],
            ["Paragraphs", all.paras]
        ];
        if (selText) {
            var s = count(selText);
            rows.push(["Words in the selection", s.words]);
        }
        var html = '<table class="doc-wc">' + rows.map(function (r) {
            return "<tr><td>" + esc(r[0]) + "</td><td>" + esc(String(r[1])) + "</td></tr>";
        }).join("") + "</table>";
        OfficeApp.dialog({ title: "Word count", body: html, buttons: [{ label: "Close", primary: true }] });
    }
    // fit the page to the window's width; transient = not the person's
    // chosen zoom (a phone does this by itself)
    function fitPageWidth(transient) {
        var avail = workspaceEl.clientWidth - 28;
        var w = pageEl.offsetWidth;
        if (!(avail > 0 && w > 0)) return;
        var z = Math.floor(avail / w * 100);
        OfficeApp.setZoom(Math.max(25, Math.min(transient ? 100 : 400, z)), { transient: !!transient });
    }

    /* ---------- Insert / Draw: drawings ---------- */
    function drawingDialog(penId) {
        if (inHeaderFooter()) return;
        OfficeSketch.open({
            title: "Drawing", pen: penId,
            onInsert: function (blob, w, h) {
                OfficeApp.blobToSrc(blob, "drawing.png", function (src) {
                    // shown at the size it was drawn, never wider than the text
                    var geo = pageGeometry();
                    var scale = Math.min(1, geo.contentW / w);
                    insertImage(src, w * scale, h * scale);
                }, function (msg) { OfficeApp.toast(msg, "error"); });
            }
        });
    }

    function scheduleToolbarState() {
        clearTimeout(stateTimer);
        stateTimer = setTimeout(updateToolbarState, 90);
    }
    function updateToolbarState() {
        var states = ["bold", "italic", "underline", "strikeThrough", "subscript", "superscript",
            "justifyLeft", "justifyCenter", "justifyRight", "justifyFull",
            "insertUnorderedList", "insertOrderedList"];
        // by class rather than under #toolbar: a folded ribbon group shows
        // its buttons in a popup outside it
        var picAlign = selectedImg && editor.contains(selectedImg) ? pictureAlign(selectedImg) : null;
        states.forEach(function (c) {
            var on = false;
            if (picAlign && PICTURE_ALIGN[c]) {
                $('.of-rb-btn[data-cmd="' + c + '"]').toggleClass("active", PICTURE_ALIGN[c] === picAlign);
                return;
            }
            try { on = document.queryCommandState(c); } catch (e) { }
            $('.of-rb-btn[data-cmd="' + c + '"]').toggleClass("active", !!on);
        });
        // font family
        var fn = "";
        try { fn = document.queryCommandValue("fontName") || ""; } catch (e) { }
        fn = String(fn).replace(/['"]/g, "").split(",")[0].trim();
        if (fn && $fontSel.find('option[value="' + fn + '"]').length) $fontSel.val(fn);
        // font size + paragraph style from the caret position
        var n = selectionFontEl();
        if (n) {
            try {
                var px = parseFloat(window.getComputedStyle(n).fontSize);
                var pt = String(Math.round(px * 72 / 96));
                if ($sizeSel.find('option[value="' + pt + '"]').length) $sizeSel.val(pt);
            } catch (e) { }
            var b = n.closest ? n.closest("h1,h2,h3,h4,p,pre,blockquote,li,div") : null;
            var v = "p";
            if (b && editor.contains(b)) {
                if (b.classList.contains("doc-title")) v = "title";
                else if (/^H[1-4]$/.test(b.tagName)) v = b.tagName.toLowerCase();
                // characters given a style of their own (applyCharStyle)
                var cst = n.closest("span[data-cstyle]");
                if (cst && b.contains(cst)) v = cst.getAttribute("data-cstyle");
            }
            if (b && editor.contains(b)) {
                if (b.tagName === "BLOCKQUOTE" || b.closest("blockquote")) v = v === "p" ? "blockquote" : v;
                if (b.tagName === "PRE") v = "pre";
            }
            $styleSel.val(v);
            currentStyle = v;
            // checklist button state
            var li = n.closest ? n.closest("li") : null;
            var inCheck = !!(li && li.parentElement && li.parentElement.classList.contains("of-checklist"));
            $('.of-rb-btn[data-cmd="checklist"]').toggleClass("active", inCheck);
            if (inCheck) $('.of-rb-btn[data-cmd="insertUnorderedList"]').removeClass("active");
        }
        if (window.OfficeRibbon) OfficeRibbon.refresh();
    }

    /* ================= links ================= */
    // unwrap a link, keeping its text
    function removeLink(a) {
        if (!a || !a.parentNode) return;
        while (a.firstChild) a.parentNode.insertBefore(a.firstChild, a);
        a.parentNode.removeChild(a);
        afterEdit(true);
    }
    function editLink(a) {
        var r = document.createRange();
        r.selectNodeContents(a);
        savedRange = r;
        linkDialog();
    }
    // a web or mail link opens in a new tab, one to a bookmark goes there
    function openLink(a) {
        var href = a.getAttribute("href") || "";
        if (href.charAt(0) === "#") {
            var target = null;
            try { target = editor.querySelector("#" + CSS.escape(decodeURIComponent(href.substring(1)))); } catch (e) { }
            if (target) target.scrollIntoView({ block: "center" });
            return;
        }
        if (!/^(https?:|mailto:)/i.test(href)) return;
        try { window.open(a.href, "_blank", "noopener"); } catch (e) { }
    }
    function linkDialog() {
        if (inHeaderFooter()) return;
        var existing = null;
        var n = savedRange ? savedRange.commonAncestorContainer : null;
        while (n && n !== editor) {
            if (n.nodeType === 1 && n.tagName === "A") { existing = n; break; }
            n = n.parentNode;
        }
        var initText = existing ? existing.textContent : (savedRange ? savedRange.toString() : "");
        var initUrl = existing ? (existing.getAttribute("href") || "") : "";
        var $b = $("<div></div>");
        $b.append("<label>Text to display</label>");
        var $text = $('<input type="text" class="lnk-text">').val(initText);
        $b.append($text);
        $b.append("<label>Link URL</label>");
        var $url = $('<input type="text" class="lnk-url" placeholder="https://example.com">').val(initUrl);
        $b.append($url);

        var buttons = [{ label: "Cancel" }];
        if (existing) {
            buttons.push({
                label: "Remove link", danger: true,
                action: function (close) {
                    close();
                    removeLink(existing);
                }
            });
        }
        buttons.push({
            label: existing ? "Apply" : "Insert", primary: true,
            action: function (close, $body) {
                var text = $body.find(".lnk-text").val().trim();
                var href = $body.find(".lnk-url").val().trim();
                close();
                if (!href) return;
                if (!/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(href)) href = "https://" + href;
                if (existing) {
                    existing.setAttribute("href", href);
                    if (text) existing.textContent = text;
                    afterEdit(true);
                } else {
                    restoreSel();
                    var html = '<a href="' + esc(href) + '">' + esc(text || href) + "</a>";
                    try { document.execCommand("insertHTML", false, html); } catch (e) { }
                    afterEdit(true);
                }
            }
        });
        var d = OfficeApp.dialog({
            title: existing ? "Edit link" : "Insert link",
            body: $b,
            buttons: buttons
        });
        d.body.find(".lnk-url").trigger("focus");
    }

    /* ================= images ================= */
    function imageMenuItems() {
        var items = [];
        // no ArozOS storage to browse in the standalone web edition
        if (OfficePlatform.hasBackend()) {
            items.push({ label: "From ArozOS storage...", icon: "hdd outline", action: insertImageFromStorage });
        }
        items.push({ label: "From this device...", icon: "upload", action: function () { $("#deviceImageInput").trigger("click"); } });
        items.push({ label: "From URL...", icon: "world", action: insertImageFromUrl });
        return items;
    }
    function insertImage(src, w, h) {
        if (!src) return;
        restoreSel();
        // the document states picture sizes in points
        var size = (w > 0 && h > 0) ?
            "width:" + Math.round(w * 0.75 * 10) / 10 + "pt;height:" + Math.round(h * 0.75 * 10) / 10 + "pt;" : "";
        try {
            document.execCommand("insertHTML", false,
                '<img src="' + esc(src) + '" style="' + size + 'max-width:100%;">');
        } catch (e) { }
        afterEdit(true);
    }
    function insertImageFromStorage() {
        try {
            OfficePlatform.pickOpen({
                filter: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"],
                memoryKey: "media"
            }, function (files) {
                // reference the storage file - the server reads it into the
                // saved file, keeping edits and saves lightweight
                insertImage(OfficeApp.mediaUrl(files[0].filepath));
            });
        } catch (e) {
            OfficeApp.toast("File selector unavailable outside ArozOS", "error");
        }
    }
    function insertImageFromUrl() {
        OfficeApp.prompt("Insert image from URL", "Image URL", "", function (v) {
            if (v) insertImage(v.trim());
        });
    }
    /* The selected picture's handles, as Google Docs draws them: eight
       squares to size it - a corner keeps its shape (Shift frees it), a
       side stretches it one way - and a knob above the top edge to turn
       it. One fixed layer over the picture (imgHandle); the squares sit on
       its edges by CSS (docs.css .of-img-handle). */
    var IMG_DIRS = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
    function selectImage(img) {
        deselectImage();
        selectedImg = img;
        img.classList.add("of-selimg");
        // put the caret right after the image so Delete/typing behaves naturally
        try {
            var r = document.createRange();
            r.setStartAfter(img);
            r.collapse(true);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(r);
            savedRange = r.cloneRange();
        } catch (e) { }
        imgHandle = document.createElement("div");
        imgHandle.className = "of-img-handle of-noprint";
        imgHandle.innerHTML = '<span class="of-img-stem"></span>' +
            '<span class="of-img-rot" title="Drag to rotate (Shift: 15&deg; steps)"></span>' +
            IMG_DIRS.map(function (d) {
                var tip = d.length === 2 ? "Drag to resize (Shift: stretch freely)" : "Drag to stretch";
                return '<span class="of-img-h" data-dir="' + d + '" title="' + tip + '"></span>';
            }).join("");
        document.body.appendChild(imgHandle);
        positionImgHandle();
        imgHandle.addEventListener("pointerdown", function (e) {
            var h = e.target.closest(".of-img-h, .of-img-rot");
            if (!h) return;
            if (h.classList.contains("of-img-rot")) startImgRotate(e);
            else startImgResize(e, h.getAttribute("data-dir"));
        });
        if (window.OfficeTextEditBar && OfficeTextEditBar.isVisible()) OfficeTextEditBar.hide();
        // the Picture Format tab comes and goes with the selection
        if (window.OfficeRibbon) OfficeRibbon.refresh();
        scheduleToolbarState();
    }
    function deselectImage() {
        if (selectedImg) {
            selectedImg.classList.remove("of-selimg");
            if (!selectedImg.getAttribute("class")) selectedImg.removeAttribute("class");
            selectedImg = null;
        }
        var had = !!imgHandle;
        if (imgHandle) {
            if (imgHandle.parentNode) imgHandle.parentNode.removeChild(imgHandle);
            imgHandle = null;
        }
        if (had && window.OfficeRibbon) OfficeRibbon.refresh();
    }
    function positionImgHandle() {
        if (!selectedImg || !imgHandle) return;
        var r = selectedImg.getBoundingClientRect();
        imgHandle.style.left = r.left + "px";
        imgHandle.style.top = r.top + "px";
        imgHandle.style.width = r.width + "px";
        imgHandle.style.height = r.height + "px";
    }
    // the picture's frame as laid out (layout px: the content box, after
    // max-width), which is what its width and height style
    function pictureFrame(img) {
        var cs = window.getComputedStyle(img);
        return { w: parseFloat(cs.width) || img.offsetWidth, h: parseFloat(cs.height) || img.offsetHeight };
    }
    function startImgResize(e, dir) {
        var img = selectedImg;
        if (!img) return;
        e.preventDefault();
        e.stopPropagation();
        var z = pictureZoom();
        var x0 = e.clientX, y0 = e.clientY;
        var f = pictureFrame(img), w0 = f.w, h0 = f.h;
        var sx = dir.indexOf("e") >= 0 ? 1 : dir.indexOf("w") >= 0 ? -1 : 0;
        var sy = dir.indexOf("s") >= 0 ? 1 : dir.indexOf("n") >= 0 ? -1 : 0;
        var MIN = 12;
        function move(ev) {
            var w = sx ? Math.max(MIN, w0 + sx * (ev.clientX - x0) / z) : w0;
            var h = sy ? Math.max(MIN, h0 + sy * (ev.clientY - y0) / z) : h0;
            if (sx && sy && !ev.shiftKey && w0 > 0 && h0 > 0) {
                // a corner keeps the frame's shape (a cropped or stretched
                // picture is not the shape of its source): the larger move wins
                var k = Math.abs(w / w0 - 1) > Math.abs(h / h0 - 1) ? w / w0 : h / h0;
                k = Math.max(k, MIN / Math.min(w0, h0));
                w = w0 * k;
                h = h0 * k;
            }
            img.style.width = Math.round(w) + "px";
            img.style.height = Math.round(h) + "px";
            fitPicture(img);
            positionImgHandle();
        }
        var realign = keepPictureAlign(img);
        function up() {
            document.removeEventListener("pointermove", move);
            document.removeEventListener("pointerup", up);
            afterEdit(true);
            realign();
            positionImgHandle();
        }
        document.addEventListener("pointermove", move);
        document.addEventListener("pointerup", up);
    }
    // the knob: the picture turns about its middle as the pointer goes
    // round it, snapping to the quarter turns (Shift: 15 degree steps)
    function startImgRotate(e) {
        var img = selectedImg;
        if (!img) return;
        e.preventDefault();
        e.stopPropagation();
        var r = img.getBoundingClientRect();
        var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        var a0 = Math.atan2(e.clientY - cy, e.clientX - cx);
        var deg = 0;
        imgHandle.classList.add("of-img-turning");
        function move(ev) {
            var d = (Math.atan2(ev.clientY - cy, ev.clientX - cx) - a0) * 180 / Math.PI;
            d = ((d % 360) + 540) % 360 - 180;
            if (ev.shiftKey) {
                d = Math.round(d / 15) * 15;
            } else {
                var q = Math.round(d / 90) * 90;
                if (Math.abs(d - q) < 4) d = q;
            }
            deg = d;
            var t = deg ? "rotate(" + deg + "deg)" : "";
            img.style.transform = t;
            if (imgHandle) imgHandle.style.transform = t;
            OfficeApp.setStatus("Rotate " + Math.round(deg) + "\u00b0", "info", 0);
        }
        function up() {
            document.removeEventListener("pointermove", move);
            document.removeEventListener("pointerup", up);
            img.style.removeProperty("transform");
            if (!img.getAttribute("style")) img.removeAttribute("style");
            if (imgHandle) {
                imgHandle.style.transform = "";
                imgHandle.classList.remove("of-img-turning");
            }
            OfficeApp.setStatus("");
            if (Math.round(deg) % 360 !== 0) turnPicture(img, { rotate: deg });
        }
        document.addEventListener("pointermove", move);
        document.addEventListener("pointerup", up);
    }

    /* ---------- turning and mirroring ----------
       The editor has no turned pictures - a CSS transform would not move
       the text round it - so, as the .docx import does (docx/picture.go),
       a turn or a flip is baked into the bitmap: the picture becomes the
       turned frame, and lays out, prints and saves as it looks. turnSource
       keeps the picture it came from for the session, so turning again
       draws from the first bitmap rather than from a copy of a copy.
       A state is output = rotate(deg) after mirror (f) of the frame w x h
       cut from src by crop. */
    var turnSource = window.WeakMap ? new WeakMap() : null;
    function turnPicture(img, op) {
        if (!img) return;
        var f = pictureFrame(img);
        var st = turnSource ? turnSource.get(img) : null;
        if (st && st.out === img.getAttribute("src") &&
                Math.abs(f.w / st.ow - f.h / st.oh) < 0.01) {
            // resized evenly since the last turn: same source, scaled frame
            var k = f.w / st.ow;
            st = { src: st.src, crop: st.crop, w: st.w * k, h: st.h * k, deg: st.deg, f: st.f };
        } else {
            st = { src: img.getAttribute("src"), crop: pictureCrop(img), w: f.w, h: f.h, deg: 0, f: 0 };
        }
        if (op.rotate) st.deg += op.rotate;
        if (op.flip) {
            st.deg = op.flip === "h" ? -st.deg : 180 - st.deg;
            st.f ^= 1;
        }
        st.deg = ((st.deg % 360) + 360) % 360;
        var im = new Image();
        try {
            var u = new URL(st.src, location.href);
            if (/^https?:$/.test(u.protocol) && u.origin !== location.origin) im.crossOrigin = "anonymous";
        } catch (err) { }
        im.onerror = function () {
            OfficeApp.setStatus("This picture could not be rotated", "error", 4000);
        };
        im.onload = function () {
            var out = drawTurned(im, st);
            if (!out) {
                OfficeApp.setStatus("This picture is on another site and cannot be rotated", "error", 4000);
                return;
            }
            if (!img.isConnected) return;
            var realign = keepPictureAlign(img);
            img.setAttribute("src", out.src);
            setPictureCrop(img, [0, 0, 0, 0]);
            img.style.width = Math.round(out.w * 100) / 100 + "px";
            img.style.height = Math.round(out.h * 100) / 100 + "px";
            fitPicture(img);
            st.out = out.src;
            st.ow = out.w;
            st.oh = out.h;
            if (turnSource) turnSource.set(img, st);
            afterEdit(true);
            realign();
            positionImgHandle();
        };
        im.src = st.src;
    }
    // {src, w, h} - the turned bitmap and its frame (layout px), or null
    // when the canvas may not be read (a picture from another site)
    function drawTurned(im, st) {
        var nw = im.naturalWidth || st.w, nh = im.naturalHeight || st.h;
        var c = st.crop;
        var sx = nw * c[3] / 100, sy = nh * c[0] / 100;
        var sw = nw * (100 - c[1] - c[3]) / 100, sh = nh * (100 - c[0] - c[2]) / 100;
        var rad = st.deg * Math.PI / 180;
        var cos = Math.abs(Math.cos(rad)), sin = Math.abs(Math.sin(rad));
        var quarter = Math.abs(st.deg % 90) < 0.01;
        if (quarter) {
            // no rounding error in a quarter turn: the frame swaps exactly
            cos = Math.round(cos);
            sin = Math.round(sin);
        }
        var W = st.w * cos + st.h * sin, H = st.w * sin + st.h * cos;
        // the source's own detail, up to 4096 a side; a turn that is not a
        // quarter turn becomes a PNG (its corners are see-through), kept to
        // twice the frame
        var k = Math.max(1, sw / st.w, sh / st.h);
        if (!quarter) k = Math.min(k, 2);
        k = Math.min(k, 4096 / Math.max(W, H));
        var cv = document.createElement("canvas");
        cv.width = Math.max(1, Math.round(W * k));
        cv.height = Math.max(1, Math.round(H * k));
        var g = cv.getContext("2d");
        g.imageSmoothingQuality = "high";
        g.translate(cv.width / 2, cv.height / 2);
        g.rotate(rad);
        if (st.f) g.scale(-1, 1);
        g.drawImage(im, sx, sy, sw, sh, -st.w * k / 2, -st.h * k / 2, st.w * k, st.h * k);
        var jpeg = quarter && /^data:image\/jpe?g/i.test(st.src);
        try {
            return { src: cv.toDataURL(jpeg ? "image/jpeg" : "image/png", 0.92), w: W, h: H };
        } catch (err) {
            return null;   // a tainted canvas
        }
    }
    function pictureRotateItems() {
        var it = function (label, icon, op) {
            return { label: label, icon: icon, action: function () { turnPicture(selectedImg, op); } };
        };
        return [
            it("Rotate right 90\u00b0", "redo", { rotate: 90 }),
            it("Rotate left 90\u00b0", "undo", { rotate: -90 }),
            it("Flip vertical", "arrows alternate vertical", { flip: "v" }),
            it("Flip horizontal", "arrows alternate horizontal", { flip: "h" })
        ];
    }

    /* ---------- a picture keeps its shape in a narrow column ----------
       A picture's stated width and height are its size; max-width: 100%
       takes the width down in a column (or a table cell) narrower than
       it, and the stated height would then squash it. fitPicture adds the
       matching aspect-ratio, and docs.css lets the height follow it, so
       the picture scales whole. For show only: stripLayoutArtifacts takes
       it out of what is saved. */
    var PIC_LEN = /^(\d*\.?\d+)(px|pt)$/;
    function fitPicture(img) {
        var w = PIC_LEN.exec(img.style.width || ""), h = PIC_LEN.exec(img.style.height || "");
        var want = 0;
        if (w && h) {
            var pw = parseFloat(w[1]) * (w[2] === "pt" ? 4 / 3 : 1);
            var ph = parseFloat(h[1]) * (h[2] === "pt" ? 4 / 3 : 1);
            if (pw > 0 && ph > 0) want = Math.round(pw / ph * 10000) / 10000;
        }
        // compared as a number: Chrome reads "0.75" back as "0.75 / 1"
        var m = /^([\d.]+)(?:\s*\/\s*([\d.]+))?$/.exec(img.style.aspectRatio || "");
        var cur = m ? parseFloat(m[1]) / (m[2] ? parseFloat(m[2]) : 1) : 0;
        if (Math.abs(cur - want) > 1e-4) img.style.aspectRatio = want ? String(want) : "";
    }
    function fitPictures(root) {
        var list = root.querySelectorAll("img[style]");
        for (var i = 0; i < list.length; i++) fitPicture(list[i]);
    }
    /* settlePictures makes what a narrower column shows of a table's
       pictures their size, as Google Docs does when a column is narrowed:
       the files and the PDF then get the picture as it is on the page */
    function settlePictures(table) {
        var list = table.querySelectorAll("img");
        for (var i = 0; i < list.length; i++) {
            var img = list[i];
            if (img.classList.contains("doc-anchor")) continue;
            var w = PIC_LEN.exec(img.style.width || "");
            if (!w) continue;
            var stated = parseFloat(w[1]) * (w[2] === "pt" ? 4 / 3 : 1);
            fitPicture(img);   // measured whole, not squashed
            var f = pictureFrame(img);
            if (f.w > 0 && f.h > 0 && f.w < stated - 0.5) {
                img.style.width = Math.round(f.w * 100) / 100 + "px";
                img.style.height = Math.round(f.h * 100) / 100 + "px";
                fitPicture(img);
            }
        }
    }
    /* ================= picture format =================
       What the Picture Format tab, the picture context menu and a double
       click work with. Everything is stored the way the .docx reader and
       writer already speak it, so it saves and reopens unchanged:
         size     width / height on the img
         crop     object-fit:fill + object-view-box:inset(t% r% b% l%)
                  (DrawingML srcRect)
         border   border:<w>pt solid <color> (the picture outline)
         wrap     inline (no class), or img.doc-anchor: display:block (top
                  and bottom, placed by margin-left) or float:left/right
                  (square) - see the docx reader's anchor import */
    function pictureZoom() { return (OfficeApp.getZoom() || 100) / 100; }
    /* object-view-box is Chromium only: Firefox and Safari drop it from the
       style, so there the crop lives in data-crop (the same inset() text)
       and is painted as the picture's background instead - the picture's
       own content is pushed out of its box. cleanedHtml turns it back into
       object-view-box, so the saved document is the same in every browser. */
    var NATIVE_CROP = !!(window.CSS && CSS.supports && CSS.supports("object-view-box", "inset(1%)"));
    var CROP_PAINT_PROPS = ["object-fit", "object-position", "background-image", "background-repeat",
        "background-origin", "background-clip", "background-size", "background-position"];
    var INSET_RE = /inset\(\s*([-\d.]+)%?\s*([-\d.]+)?%?\s*([-\d.]+)?%?\s*([-\d.]+)?%?\s*\)/;
    function rawViewBox(img) {
        var m = /object-view-box\s*:\s*(inset\([^)]*\))/i.exec(img.getAttribute("style") || "");
        return m ? m[1] : "";
    }
    function paintCropFallback(img, c) {
        var w = 100 - c[1] - c[3], h = 100 - c[0] - c[2];
        var f = function (v) { return Math.round(v * 1000) / 1000 + "%"; };
        img.style.setProperty("object-fit", "none");
        img.style.setProperty("object-position", "-100000px -100000px");
        img.style.setProperty("background-image", 'url("' + String(img.src).replace(/"/g, "%22") + '")');
        img.style.setProperty("background-repeat", "no-repeat");
        img.style.setProperty("background-origin", "content-box");
        img.style.setProperty("background-clip", "content-box");
        img.style.setProperty("background-size", f(10000 / w) + " " + f(10000 / h));
        img.style.setProperty("background-position",
            f(c[1] + c[3] > 0 ? 100 * c[3] / (c[1] + c[3]) : 0) + " " +
            f(c[0] + c[2] > 0 ? 100 * c[0] / (c[0] + c[2]) : 0));
    }
    // pictures loaded or pasted with an object-view-box crop the browser
    // cannot show get the fallback painting
    function upgradeCrops(root) {
        if (NATIVE_CROP || !root) return;
        var list = root.querySelectorAll('img[style*="object-view-box"]:not([data-crop])');
        for (var i = 0; i < list.length; i++) {
            var v = rawViewBox(list[i]);
            if (!v) continue;
            list[i].setAttribute("data-crop", v);
            paintCropFallback(list[i], pictureCrop(list[i]));
        }
    }
    // the saved form of a fallback-painted crop (on a copy of the picture)
    function canonicalCrop(img) {
        var v = img.getAttribute("data-crop");
        if (v === null) return;
        img.removeAttribute("data-crop");
        CROP_PAINT_PROPS.forEach(function (p) { img.style.removeProperty(p); });
        var st = (img.getAttribute("style") || "").replace(/\s*;?\s*$/, "");
        img.setAttribute("style", (st ? st + "; " : "") + "object-fit: fill; object-view-box: " + v + ";");
    }
    function pictureCrop(img) {
        var m = INSET_RE.exec(img.getAttribute("data-crop") ||
            img.style.getPropertyValue("object-view-box") || rawViewBox(img));
        if (!m) return [0, 0, 0, 0];
        var t = parseFloat(m[1]) || 0;
        var r = m[2] !== undefined ? parseFloat(m[2]) || 0 : t;
        var b = m[3] !== undefined ? parseFloat(m[3]) || 0 : t;
        var l = m[4] !== undefined ? parseFloat(m[4]) || 0 : r;
        return [t, r, b, l];
    }
    function setPictureCrop(img, c) {
        if (c[0] <= 0 && c[1] <= 0 && c[2] <= 0 && c[3] <= 0) {
            img.style.removeProperty("object-view-box");
            img.style.removeProperty("object-fit");
            if (img.hasAttribute("data-crop")) {
                img.removeAttribute("data-crop");
                CROP_PAINT_PROPS.forEach(function (p) { img.style.removeProperty(p); });
            }
            return;
        }
        var f = function (v) { return Math.round(v * 1000) / 1000 + "%"; };
        if (!NATIVE_CROP) {
            img.setAttribute("data-crop", "inset(" + f(c[0]) + " " + f(c[1]) + " " + f(c[2]) + " " + f(c[3]) + ")");
            paintCropFallback(img, c);
            return;
        }
        img.style.setProperty("object-fit", "fill");
        img.style.setProperty("object-view-box", "inset(" + f(c[0]) + " " + f(c[1]) + " " + f(c[2]) + " " + f(c[3]) + ")");
    }
    // the picture's wrapping: "inline", "top" (top and bottom), "left" or
    // "right" (text flows round it)
    function pictureWrap(img) {
        if (!img.classList.contains("doc-anchor")) return "inline";
        var fl = img.style.cssFloat || img.style.float;
        return fl === "left" || fl === "right" ? fl : "top";
    }
    // the width the picture lays out in (layout px, unzoomed)
    function pictureColumnWidth(img) {
        var host = img.parentElement;
        while (host && host !== editor && window.getComputedStyle(host).display.indexOf("inline") === 0) {
            host = host.parentElement;
        }
        host = host || editor;
        var cs = window.getComputedStyle(host);
        return host.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    }
    function pictureAlign(img) {
        var wrap = pictureWrap(img);
        if (wrap === "left" || wrap === "right") return wrap;
        if (wrap === "top") {
            // placed by its margin: compare it with the room beside it
            var mlv = img.style.marginLeft || "";
            var ml = (parseFloat(mlv) || 0) * (/pt$/.test(mlv) ? 4 / 3 : 1);
            var free = pictureColumnWidth(img) - img.offsetWidth;
            if (free <= 3) return "left";
            if (Math.abs(ml - free / 2) < 3) return "center";
            return ml >= free - 3 ? "right" : "left";
        }
        var blk = pictureBlock(img, false);
        var ta = blk ? window.getComputedStyle(blk).textAlign : "left";
        if (ta === "center") return "center";
        if (ta === "right" || ta === "end") return "right";
        return "left";
    }
    // the paragraph an inline picture sits in (made when create is set and
    // the picture has none, e.g. one dropped straight into the body)
    function pictureBlock(img, create) {
        var n = img.parentElement;
        while (n && n !== editor) {
            if (/^(P|DIV|H[1-6]|LI|TD|TH|BLOCKQUOTE|PRE)$/.test(n.tagName)) return n;
            n = n.parentElement;
        }
        if (!create) return null;
        var p = document.createElement("p");
        img.parentNode.insertBefore(p, img);
        p.appendChild(img);
        return p;
    }
    /* Align a picture. An inline one follows its paragraph's alignment; an
       anchored one is its own box, which text-align cannot move (that was
       the bug: Center wrote text-align onto the img and nothing happened),
       so it is placed by its margin - the docx writer's horizontal offset -
       or by the side it floats to. */
    function alignPicture(img, how) {
        if (!img) return;
        var wrap = pictureWrap(img);
        if (wrap === "inline") {
            var blk = pictureBlock(img, true);
            blk.style.textAlign = how === "justify" ? "left" : how;
        } else if (wrap === "left" || wrap === "right") {
            if (how === "center") {
                setPictureWrap(img, "top");
                alignPicture(img, "center");
                return;
            }
            setPictureWrap(img, how === "right" ? "right" : "left");
        } else {
            var free = Math.max(0, pictureColumnWidth(img) - img.offsetWidth);
            var x = how === "center" ? free / 2 : how === "right" ? free : 0;
            if (x > 0) img.style.marginLeft = Math.round(x * 0.75 * 10) / 10 + "pt";
            else img.style.removeProperty("margin-left");
        }
        positionImgHandle();
        afterEdit(true);
        OfficeRibbon.refresh();
    }
    function setPictureWrap(img, wrap) {
        var s = img.style;
        ["float", "display", "margin-left", "margin-right", "margin-top", "max-width"].forEach(function (p) {
            s.removeProperty(p);
        });
        if (wrap === "inline") {
            img.classList.remove("doc-anchor");
        } else {
            img.classList.add("doc-anchor");
            s.maxWidth = "none";
            if (wrap === "left" || wrap === "right") {
                s.cssFloat = wrap;
                s.marginLeft = "9pt";
                s.marginRight = "9pt";
            } else {
                s.display = "block";
            }
        }
    }
    function applyPictureWrap(wrap) {
        var img = selectedImg;
        if (!img) return;
        setPictureWrap(img, wrap);
        positionImgHandle();
        afterEdit(true);
        OfficeRibbon.refresh();
    }
    function pictureBorder(img) {
        var w = parseFloat(img.style.borderTopWidth) || 0;
        if (!w || img.style.borderTopStyle === "none") return null;
        var unitPt = /pt$/.test(img.style.borderTopWidth) ? 1 : 0.75;
        return { w: Math.round(w * unitPt * 100) / 100, color: img.style.borderTopColor || "#000000" };
    }
    function setPictureBorder(img, w, color) {
        if (!w || color === null) {
            img.style.removeProperty("border");
        } else {
            img.style.border = w + "pt solid " + (color || "#000000");
        }
    }
    function applyPictureBorderColor(c) {
        var img = selectedImg;
        if (!img) return;
        var cur = pictureBorder(img);
        setPictureBorder(img, c ? (cur ? cur.w : 1) : 0, c || null);
        afterEdit(true);
        positionImgHandle();
    }
    function pictureWeightItems() {
        return [0.75, 1.5, 2.25, 3, 4.5, 6].map(function (w) {
            return {
                label: w + " pt", checked: function () { var b = selectedImg && pictureBorder(selectedImg); return !!b && Math.abs(b.w - w) < 0.01; },
                action: function () {
                    var img = selectedImg;
                    if (!img) return;
                    var cur = pictureBorder(img);
                    setPictureBorder(img, w, cur ? img.style.borderTopColor : "#000000");
                    afterEdit(true);
                    positionImgHandle();
                }
            };
        }).concat([{ sep: true }, {
            label: "No border", action: function () {
                if (!selectedImg) return;
                setPictureBorder(selectedImg, 0);
                afterEdit(true);
            }
        }]);
    }
    function pictureWrapItems() {
        var opt = function (wrap, label, icon) {
            return {
                label: label, icon: icon,
                checked: function () { return !!selectedImg && pictureWrap(selectedImg) === wrap; },
                action: function () { applyPictureWrap(wrap); }
            };
        };
        return [
            opt("inline", "In line with text", "align left"),
            opt("left", "Square, on the left", "indent"),
            opt("right", "Square, on the right", "outdent"),
            opt("top", "Top and bottom", "bars")
        ];
    }
    function pictureAlignItems() {
        var opt = function (how, label, icon) {
            return {
                label: label, icon: icon,
                checked: function () { return !!selectedImg && pictureAlign(selectedImg) === how; },
                action: function () { alignPicture(selectedImg, how); }
            };
        };
        return [opt("left", "Align left", "align left"), opt("center", "Center", "align center"),
            opt("right", "Align right", "align right")];
    }
    // Reset picture: no crop, no border, its own size (within the column)
    function resetPicture(img) {
        if (!img) return;
        var realign = keepPictureAlign(img);
        setPictureCrop(img, [0, 0, 0, 0]);
        setPictureBorder(img, 0);
        if (img.naturalWidth > 0) {
            img.style.width = Math.round(img.naturalWidth * 0.75 * 10) / 10 + "pt";
            img.style.height = Math.round(img.naturalHeight * 0.75 * 10) / 10 + "pt";
        } else {
            img.style.removeProperty("width");
            img.style.removeProperty("height");
        }
        positionImgHandle();
        afterEdit(true);
        realign();
    }
    // an anchored picture is placed by its margin, so one centred or set
    // right has to be placed again once its width changes
    function keepPictureAlign(img) {
        var al = pictureWrap(img) === "top" ? pictureAlign(img) : null;
        return function () { if (al && al !== "left") alignPicture(img, al); };
    }
    function deleteSelectedPicture() {
        var img = selectedImg;
        if (!img) return;
        deselectImage();
        if (img.parentNode) img.parentNode.removeChild(img);
        afterEdit(true);
    }

    /* Crop: the whole picture in a dialog, with the kept part as a box to
       drag (by its edges, corners or middle) or to type in. The frame on
       the page shrinks with the crop, as Word's does, so what is left keeps
       its scale. */
    function cropPictureDialog(img) {
        if (!img) return;
        var start = pictureCrop(img);
        var crop = start.slice();
        var $b = $('<div class="doc-crop"></div>');
        var $stage = $('<div class="doc-crop-stage"></div>');
        var $pic = $('<img class="doc-crop-img" alt="">').attr("src", img.src);
        var $box = $('<div class="doc-crop-box"></div>');
        ["n", "s", "e", "w", "ne", "nw", "se", "sw"].forEach(function (h) {
            $box.append($('<span class="doc-crop-h"></span>').attr("data-h", h));
        });
        $stage.append($pic, $box);
        var $fields = $('<div class="doc-crop-fields"></div>');
        var names = ["Top", "Right", "Bottom", "Left"];
        names.forEach(function (n, i) {
            $fields.append($("<label></label>").text(n + " %").append(
                $('<input type="number" min="0" max="95" step="0.5">').attr("data-i", i)));
        });
        $b.append($stage, $fields);
        var W = 0, H = 0;
        function layout() {
            var nw = $pic[0].naturalWidth || 400, nh = $pic[0].naturalHeight || 300;
            var k = Math.min(440 / nw, 320 / nh, 1.5);
            W = Math.round(nw * k); H = Math.round(nh * k);
            $stage.css({ width: W + "px", height: H + "px" });
            $pic.css({ width: W + "px", height: H + "px" });
            draw();
        }
        function draw() {
            var bl = crop[3] * W / 100, bt = crop[0] * H / 100;
            // the kept part shows at full strength: the picture as the box's
            // background, shifted back by where the box sits (and its border)
            $box.css({
                left: bl + "px", top: bt + "px",
                right: (crop[1] * W / 100) + "px", bottom: (crop[2] * H / 100) + "px",
                backgroundImage: 'url("' + String(img.src).replace(/"/g, "%22") + '")',
                backgroundSize: W + "px " + H + "px",
                backgroundPosition: (-bl - 2) + "px " + (-bt - 2) + "px"
            });
            $fields.find("input").each(function () {
                var i = +this.getAttribute("data-i");
                if (document.activeElement !== this) this.value = Math.round(crop[i] * 10) / 10;
            });
        }
        // keep at least 5% of the picture each way
        function clampCrop() {
            for (var i = 0; i < 4; i++) crop[i] = Math.max(0, Math.min(95, crop[i]));
            if (crop[0] + crop[2] > 95) crop[2] = 95 - crop[0];
            if (crop[1] + crop[3] > 95) crop[1] = 95 - crop[3];
        }
        $fields.on("input", "input", function () {
            var v = parseFloat(this.value);
            crop[+this.getAttribute("data-i")] = isNaN(v) ? 0 : v;
            clampCrop();
            draw();
        });
        $stage.on("pointerdown", function (e) {
            var h = $(e.target).attr("data-h") || (e.target === $box[0] ? "move" : null);
            if (!h) return;
            e.preventDefault();
            var sx = e.clientX, sy = e.clientY, c0 = crop.slice();
            OfficeApp.beginDrag(e, {
                cursor: window.getComputedStyle(e.target).cursor,
                move: function (ev) {
                    var dx = (ev.clientX - sx) * 100 / W, dy = (ev.clientY - sy) * 100 / H;
                    crop = c0.slice();
                    if (h === "move") {
                        dx = Math.max(-c0[3], Math.min(c0[1], dx));
                        dy = Math.max(-c0[0], Math.min(c0[2], dy));
                        crop[3] = c0[3] + dx; crop[1] = c0[1] - dx;
                        crop[0] = c0[0] + dy; crop[2] = c0[2] - dy;
                    } else {
                        if (h.indexOf("n") >= 0) crop[0] = c0[0] + dy;
                        if (h.indexOf("s") >= 0) crop[2] = c0[2] - dy;
                        if (h.indexOf("w") >= 0) crop[3] = c0[3] + dx;
                        if (h.indexOf("e") >= 0) crop[1] = c0[1] - dx;
                    }
                    clampCrop();
                    draw();
                }
            });
        });
        if ($pic[0].complete) setTimeout(layout, 0); else $pic.on("load", layout);
        OfficeApp.dialog({
            title: "Crop picture",
            body: $b,
            buttons: [
                { label: "Cancel" },
                { label: "Reset", action: function () { crop = [0, 0, 0, 0]; draw(); } },
                {
                    label: "Crop", primary: true, action: function (close) {
                        close();
                        var realign = keepPictureAlign(img);
                        // the frame keeps the picture's scale: it grows or
                        // shrinks by the share of the picture now shown
                        var r = img.getBoundingClientRect(), z = pictureZoom();
                        var w = r.width / z, hgt = r.height / z;
                        var oldW = (100 - start[1] - start[3]) / 100, oldH = (100 - start[0] - start[2]) / 100;
                        var newW = (100 - crop[1] - crop[3]) / 100, newH = (100 - crop[0] - crop[2]) / 100;
                        if (oldW > 0 && oldH > 0 && w > 0 && hgt > 0) {
                            img.style.width = Math.round(w * newW / oldW * 0.75 * 10) / 10 + "pt";
                            img.style.height = Math.round(hgt * newH / oldH * 0.75 * 10) / 10 + "pt";
                        }
                        setPictureCrop(img, crop);
                        positionImgHandle();
                        afterEdit(true);
                        realign();
                    }
                }
            ]
        });
    }

    /* Size & properties: width / height (aspect kept unless unlocked), the
       wrapping, and the alt text screen readers and the .docx carry. */
    function imageSizeDialog(img) {
        if (!img) return;
        var r = img.getBoundingClientRect(), z = pictureZoom();
        var curW = Math.round(r.width / z * 0.75 * 10) / 10, curH = Math.round(r.height / z * 0.75 * 10) / 10;
        var ratio = curW > 0 ? curH / curW : 0.75;
        var $b = $('<div class="doc-picprops"></div>');
        var $w = $('<input type="number" min="6" max="3000" step="0.5" class="img-w">').val(curW);
        var $h = $('<input type="number" min="6" max="3000" step="0.5" class="img-h">').val(curH);
        var $lock = $('<input type="checkbox" class="img-lock" checked>');
        var $row = $('<div class="doc-picprops-row"></div>');
        $row.append($("<label>Width (pt)</label>").append($w), $("<label>Height (pt)</label>").append($h));
        $b.append($row);
        $b.append($('<label class="doc-picprops-check"></label>').append($lock, " Keep the proportions"));
        var $wrap = $('<select class="img-wrap"></select>');
        pictureWrapItems().forEach(function (it, i) {
            $wrap.append($("<option></option>").val(["inline", "left", "right", "top"][i]).text(it.label));
        });
        $wrap.val(pictureWrap(img));
        $b.append($("<label>Text wrapping</label>").append($wrap));
        var $alt = $('<textarea rows="2" class="img-alt" placeholder="Describe the picture for people who cannot see it"></textarea>')
            .val(img.getAttribute("alt") || "");
        $b.append($("<label>Alt text</label>").append($alt));
        $w.on("input", function () { if ($lock.prop("checked")) $h.val(Math.round(this.value * ratio * 10) / 10); });
        $h.on("input", function () { if ($lock.prop("checked") && ratio) $w.val(Math.round(this.value / ratio * 10) / 10); });
        OfficeApp.dialog({
            title: "Picture size & properties",
            body: $b,
            buttons: [
                { label: "Cancel" },
                {
                    label: "Reset size", action: function (close) {
                        close();
                        if (img.naturalWidth > 0) {
                            var c = pictureCrop(img);
                            img.style.width = Math.round(img.naturalWidth * (100 - c[1] - c[3]) / 100 * 0.75 * 10) / 10 + "pt";
                            img.style.height = Math.round(img.naturalHeight * (100 - c[0] - c[2]) / 100 * 0.75 * 10) / 10 + "pt";
                        }
                        positionImgHandle();
                        afterEdit(true);
                    }
                },
                {
                    label: "Apply", primary: true, action: function (close, $body) {
                        var w = parseFloat($body.find(".img-w").val());
                        var h = parseFloat($body.find(".img-h").val());
                        var wrap = $body.find(".img-wrap").val();
                        var alt = $body.find(".img-alt").val().trim();
                        close();
                        var realign = keepPictureAlign(img);
                        if (w >= 6 && h >= 6) {
                            img.style.width = w + "pt";
                            img.style.height = h + "pt";
                        }
                        if (alt) img.setAttribute("alt", alt); else img.removeAttribute("alt");
                        if (wrap !== pictureWrap(img)) setPictureWrap(img, wrap);
                        else realign();
                        positionImgHandle();
                        afterEdit(true);
                        OfficeRibbon.refresh();
                    }
                }
            ]
        });
    }
    function pictureMenuItems(img) {
        return [
            { label: "Crop...", icon: "crop", action: function () { cropPictureDialog(img); } },
            { label: "Size & properties...", icon: "expand", action: function () { imageSizeDialog(img); } },
            { label: "Text wrapping", icon: "align left", sub: pictureWrapItems() },
            { label: "Rotate", icon: "redo", sub: pictureRotateItems() },
            { label: "Reset picture", icon: "undo", action: function () { resetPicture(img); } },
            { sep: true },
            { label: "Delete picture", icon: "trash alternate outline", action: deleteSelectedPicture }
        ];
    }

    /* ================= tables ================= */
    /* Insert > Table drops Word's grid under the button: move over it to
       size the table, click to insert, or "Insert table..." under it for a
       size past the grid's. While it is open the arrow keys move the size
       and Enter inserts. */
    var TGRID_COLS = 10, TGRID_ROWS = 8;
    var tgridPop = null, tgridKeys = null;
    function insertTable(rows, cols) {
        var html = '<table class="of-table"><tbody>';
        for (var r = 0; r < rows; r++) {
            html += "<tr>";
            for (var c = 0; c < cols; c++) html += "<td><br></td>";
            html += "</tr>";
        }
        html += "</tbody></table><p><br></p>";
        restoreSel();
        try { document.execCommand("insertHTML", false, html); } catch (e) { }
        afterEdit(true);
    }
    function closeTableGrid() {
        if (!tgridPop) return;
        tgridPop.remove();
        tgridPop = null;
        document.removeEventListener("keydown", tgridKeys, true);
        $(document).off(".doctgrid");
        $(window).off(".doctgrid");
    }
    function openTableGrid(anchorEl, rect) {
        // the button closes what it opened
        if (tgridPop) { closeTableGrid(); return; }
        OfficeApp.closeAllMenus();
        if (inHeaderFooter()) return;
        var hotR = 0, hotC = 0;
        var $pop = $('<div class="doc-tgrid-pop of-noprint"></div>');
        var $label = $('<div class="doc-tgrid-label"></div>');
        var $grid = $('<div class="doc-tgrid"></div>');
        for (var r = 1; r <= TGRID_ROWS; r++) {
            for (var c = 1; c <= TGRID_COLS; c++) {
                $grid.append($('<button type="button" class="doc-tgrid-cell"></button>')
                    .attr({ "data-r": r, "data-c": c, "aria-label": c + " × " + r + " table" }));
            }
        }
        var $more = $('<button type="button" class="doc-tgrid-more"><i class="table icon"></i><span>Insert table...</span></button>');
        $pop.append($label, $grid, '<div class="doc-tgrid-sep"></div>', $more);
        function paint() {
            $grid.children().each(function () {
                this.classList.toggle("hot", +this.getAttribute("data-r") <= hotR && +this.getAttribute("data-c") <= hotC);
            });
            $label.text(hotR ? hotC + " × " + hotR + " table" : "Insert table");
        }
        function pick(el) {
            hotR = +el.getAttribute("data-r");
            hotC = +el.getAttribute("data-c");
        }
        function insertHot() {
            var rows = hotR, cols = hotC;
            closeTableGrid();
            if (rows && cols) insertTable(rows, cols);
        }
        // nothing in it takes the focus: the caret stays in the document
        $pop.on("mousedown", function (e) { e.preventDefault(); });
        $grid.on("pointerover pointermove", ".doc-tgrid-cell", function () { pick(this); paint(); });
        $grid.on("pointerleave", function () { hotR = hotC = 0; paint(); });
        $grid.on("click", ".doc-tgrid-cell", function () { pick(this); insertHot(); });
        $more.on("click", function () { closeTableGrid(); insertTableSizeDialog(); });
        $("body").append($pop);
        var w = $pop.outerWidth(), h = $pop.outerHeight();
        $pop.css({
            left: Math.max(4, Math.min(rect.left, window.innerWidth - w - 4)) + "px",
            top: Math.max(4, Math.min(rect.bottom + 2, window.innerHeight - h - 4)) + "px"
        });
        paint();
        tgridPop = $pop;
        tgridKeys = function (e) {
            var step = { ArrowRight: [0, 1], ArrowLeft: [0, -1], ArrowDown: [1, 0], ArrowUp: [-1, 0] }[e.key];
            if (step) {
                hotR = Math.min(TGRID_ROWS, Math.max(1, (hotR || 1) + (hotR ? step[0] : 0)));
                hotC = Math.min(TGRID_COLS, Math.max(1, (hotC || 1) + (hotC ? step[1] : 0)));
                paint();
            } else if (e.key === "Enter") {
                insertHot();
            } else if (e.key === "Escape") {
                closeTableGrid();
            } else {
                // typing goes on in the document
                closeTableGrid();
                return;
            }
            e.preventDefault();
            e.stopPropagation();
        };
        document.addEventListener("keydown", tgridKeys, true);
        setTimeout(function () {
            if (!tgridPop) return;
            $(document).on("mousedown.doctgrid", function (e) {
                if (tgridPop && !tgridPop[0].contains(e.target) && !anchorEl.contains(e.target)) closeTableGrid();
            });
        }, 0);
        $(window).on("resize.doctgrid blur.doctgrid", closeTableGrid);
        workspaceEl.addEventListener("scroll", closeTableGrid, { once: true });
    }
    // Insert table... under the grid: any size up to 50 x 20
    function insertTableSizeDialog() {
        if (inHeaderFooter()) return;
        var $b = $('<div class="dlg-two-col"></div>');
        $b.append("<div><label>Number of columns</label><input type='number' min='1' max='20' class='tbl-cols' value='3'></div>");
        $b.append("<div><label>Number of rows</label><input type='number' min='1' max='50' class='tbl-rows' value='3'></div>");
        var d = OfficeApp.dialog({
            title: "Insert table",
            body: $b,
            buttons: [
                { label: "Cancel" },
                {
                    label: "Insert", primary: true, action: function (close, $body) {
                        var rows = Math.min(50, Math.max(1, parseInt($body.find(".tbl-rows").val(), 10) || 3));
                        var cols = Math.min(20, Math.max(1, parseInt($body.find(".tbl-cols").val(), 10) || 3));
                        close();
                        insertTable(rows, cols);
                    }
                }
            ]
        });
        d.body.find(".tbl-cols").trigger("focus").trigger("select");
    }

    /* ---------- table styling (themes / borders / banding) ----------
       The style state lives in data attributes on the <table> so toggles
       know it and re-application after row/column edits keeps banding
       consistent; the rendered look is plain inline CSS (survives the
       native format, HTML export and - for shading - docx). Cells with
       data-cellbg carry a user-picked background that themes/banding
       never overwrite. */
    var TABLE_THEMES = [
        { name: "Plain",       bc: "#b9bec7", headbg: "#eef1f5", bandbg: "#f4f6f9", headfc: "" },
        { name: "Blue",        bc: "#a9c6e8", headbg: "#d9e7f8", bandbg: "#eef4fc", headfc: "" },
        { name: "Green",       bc: "#b2d8b4", headbg: "#d9efdb", bandbg: "#effaf0", headfc: "" },
        { name: "Orange",      bc: "#f0c9a4", headbg: "#fbe3c9", bandbg: "#fdf3e7", headfc: "" },
        { name: "Dark header", bc: "#9aa0a6", headbg: "#3c4043", bandbg: "#f1f3f4", headfc: "#ffffff" }
    ];
    function applyTableStyle(table) {
        var bw = parseFloat(table.getAttribute("data-th-bw")) || 1;
        var bc = table.getAttribute("data-th-bc") || "#b9bec7";
        var headOn = table.getAttribute("data-th-head") === "1";
        var bandOn = table.getAttribute("data-th-band") === "1";
        var headBg = table.getAttribute("data-th-headbg") || "#e8eaed";
        var headFc = table.getAttribute("data-th-headfc") || "";
        var bandBg = table.getAttribute("data-th-bandbg") || "#f4f5f7";
        for (var r = 0; r < table.rows.length; r++) {
            var row = table.rows[r];
            for (var c = 0; c < row.cells.length; c++) {
                var cell = row.cells[c];
                cell.style.border = bw + "px solid " + bc;
                var custom = cell.getAttribute("data-cellbg");
                var isHead = headOn && r === 0;
                var isBand = bandOn && ((r - (headOn ? 1 : 0)) % 2 === 1);
                if (custom) cell.style.backgroundColor = custom;
                else if (isHead) cell.style.backgroundColor = headBg;
                else if (isBand) cell.style.backgroundColor = bandBg;
                else cell.style.backgroundColor = "";
                cell.style.fontWeight = isHead ? "700" : "";
                cell.style.color = (isHead && headFc) ? headFc : "";
            }
        }
        afterEdit(true);
    }
    /* ---------- the cells a table command acts on ----------
       The cell right-clicked, or the block of cells the selection covers:
       Chrome runs one range from text in one cell to text in another,
       Firefox selects whole cells, a range each. The page layout may have
       cut a row in two (docs_layout.js); a cell of the continuation stands
       for the cell it continues, the one left when the cut is undone, and
       rows and columns are counted only when a command runs, after
       unsplitWithin has made the table whole again. */
    function boundaryCell(node, offset, atEnd) {
        var el = node && node.nodeType === 3 ? node.parentNode : node;
        if (!el || el.nodeType !== 1 || !editor.contains(el)) return null;
        if (!el.matches("table, thead, tbody, tfoot, tr")) return el.closest("td,th");
        // a point between cells: the cell after it, or before it at an end
        var kid = node.childNodes[atEnd ? offset - 1 : offset];
        if (!kid || kid.nodeType !== 1) return null;
        if (kid.matches("td,th")) return kid;
        var list = kid.querySelectorAll("td,th");
        return list.length ? list[atEnd ? list.length - 1 : 0] : null;
    }
    function splitHeadCell(cell) {
        for (var guard = 0; guard < 64; guard++) {
            var k = cell.getAttribute("data-split-of"), attr = "data-split";
            if (!k) {
                k = cell.getAttribute("data-rowspan-of");
                attr = "data-rowspan-split";
            }
            if (!k || !/^[\w-]+$/.test(k)) return cell;
            var head = editor.querySelector("[" + attr + '="' + k + '"]');
            if (!head) return cell;
            cell = head;
        }
        return cell;
    }
    // a cell of an editor table, never a layout spacer's
    function tableCell(cell) {
        if (!cell || !editor.contains(cell) || !cell.closest("table.of-table") ||
            cell.closest(".doc-autobreak")) return null;
        return splitHeadCell(cell);
    }
    // the selection as one range (Firefox gives one per selected cell)
    function liveRange() {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return null;
        var r = sel.getRangeAt(0);
        if (sel.rangeCount > 1) {
            var last = sel.getRangeAt(sel.rangeCount - 1);
            r = r.cloneRange();
            try { r.setEnd(last.endContainer, last.endOffset); } catch (e) { }
        }
        return editor.contains(r.commonAncestorContainer) ? r : null;
    }
    function inBlock(cell, a, b) {
        if (cell.closest("table") !== a.closest("table")) return false;
        var r = cell.parentNode.rowIndex, c = cell.cellIndex;
        var ra = a.parentNode.rowIndex, rb = b.parentNode.rowIndex;
        return r >= Math.min(ra, rb) && r <= Math.max(ra, rb) &&
            c >= Math.min(a.cellIndex, b.cellIndex) && c <= Math.max(a.cellIndex, b.cellIndex);
    }
    /* cellBlock: {a, b, rows, cols, multi} - the corner cells of the block
       the selection covers, or the cell clicked when the click is outside
       it; null outside a table */
    function cellBlock(range, clicked) {
        var a = null, b = null;
        if (range) {
            a = tableCell(boundaryCell(range.startContainer, range.startOffset, false));
            b = range.collapsed ? a : tableCell(boundaryCell(range.endContainer, range.endOffset, true));
        }
        if (!a || !b || a.closest("table") !== b.closest("table")) a = b = null;
        if (clicked && !(a && inBlock(clicked, a, b))) a = b = clicked;
        if (!a) return null;
        // the rows the user sees: no spacer rows, no continuations
        var table = a.closest("table");
        var ra = a.parentNode.rowIndex, rb = b.parentNode.rowIndex, rows = 0;
        for (var i = Math.min(ra, rb); i <= Math.max(ra, rb); i++) {
            var tr = table.rows[i];
            if (tr && !tr.classList.contains("doc-autobreak") && !tr.hasAttribute("data-split-of")) rows++;
        }
        return {
            a: a, b: b, multi: a !== b,
            rows: Math.max(1, rows), cols: Math.abs(a.cellIndex - b.cellIndex) + 1
        };
    }
    // run a table command on a block: the table is whole first, and laid
    // out again after it
    function onBlock(blk, fn) {
        var a = blk.a, b = blk.b;
        var table = a.isConnected && b.isConnected ? a.closest("table") : null;
        if (!table || !editor.contains(table)) return;
        DocsLayout.unsplitWithin(editor, table);
        var ra = a.parentNode.rowIndex, rb = b.parentNode.rowIndex;
        var ga = gridCol(a), gb = gridCol(b);
        fn(table, {
            r0: Math.min(ra, rb), r1: Math.max(ra, rb),
            c0: Math.min(a.cellIndex, b.cellIndex), c1: Math.max(a.cellIndex, b.cellIndex),
            // the same columns in the colgroup, merged cells counted
            g0: Math.min(ga, gb), g1: Math.max(ga + a.colSpan, gb + b.colSpan) - 1
        });
        relayoutNow(table.isConnected ? [table] : null);
    }
    function gridCol(cell) {
        var g = 0;
        for (var c = cell.previousElementSibling; c; c = c.previousElementSibling) g += c.colSpan || 1;
        return g;
    }
    function caretInto(el) {
        if (!el || !el.isConnected || !editor.contains(el)) return;
        editor.focus();
        var r = document.createRange();
        r.selectNodeContents(el);
        r.collapse(true);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        savedRange = r.cloneRange();
    }
    function cellAt(table, r, c) {
        var row = table.rows[Math.min(r, table.rows.length - 1)];
        return row && row.cells.length ? row.cells[Math.min(c, row.cells.length - 1)] : null;
    }

    /* ---------- rows and columns ---------- */
    // the columns a table spans: its widest row, merged cells counted
    function tableWidth(table) {
        var w = 1;
        for (var r = 0; r < table.rows.length; r++) {
            var n = 0;
            for (var c = 0; c < table.rows[r].cells.length; c++) n += table.rows[r].cells[c].colSpan || 1;
            w = Math.max(w, n);
        }
        return w;
    }
    function tableAddRows(table, index, count) {
        var cols = tableWidth(table);
        for (var k = 0; k < count; k++) {
            var tr = table.insertRow(index);
            for (var i = 0; i < cols; i++) tr.insertCell(-1).innerHTML = "<br>";
        }
        applyTableStyle(table);
    }
    /* ---------- column widths ----------
       A table that was never resized has no colgroup: the stylesheet
       shares its width out equally, however many columns it has. A
       colgroup (an imported table, or one whose borders were dragged)
       fixes every column, so inserting or deleting columns rewrites it and
       the table stays as wide as it was. Columns that were equal stay
       equal. Columns the user sized keep their proportions when one is
       inserted (it starts as wide as the column it goes next to), and a
       deleted column's width goes to its neighbour - the one after it, or
       the one before at the right edge - so every other border stays put. */
    var COL_W = /^(\d*\.?\d+)(px|pt|%)$/;
    function colgroupOf(table) {
        for (var k = table.firstElementChild; k; k = k.nextElementSibling) {
            if (k.tagName === "COLGROUP" && !k.hasAttribute("data-split-copy")) return k;
        }
        return null;
    }
    function sumOf(list) { return list.reduce(function (s, v) { return s + v; }, 0); }
    /* readCols: {cg, unit, w} - the widths in the colgroup's own unit when
       its columns share one, else in px; null without a colgroup. One that
       does not match the columns (written before columns were added) is
       made again: equal columns, as wide as it was. */
    function readCols(table) {
        var cg = colgroupOf(table);
        if (!cg) return null;
        var n = tableWidth(table);
        var m = Array.prototype.map.call(cg.children, function (c) {
            return COL_W.exec((c.style.width || "").trim());
        });
        var unit = m.length && m[0] ? m[0][2] : "";
        var w;
        if (unit && m.every(function (x) { return x && x[2] === unit; })) {
            w = m.map(function (x) { return parseFloat(x[1]); });
        } else {
            unit = "px";
            w = m.map(function (x) {
                if (!x) return NaN;
                var v = parseFloat(x[1]);
                return x[2] === "pt" ? v * 96 / 72 : x[2] === "%" ? v * table.offsetWidth / 100 : v;
            });
        }
        var ok = w.every(function (v) { return v > 0; });
        if (!ok || w.length !== n) {
            var total = ok && w.length ? sumOf(w) : table.offsetWidth;
            w = [];
            for (var i = 0; i < n; i++) w.push(total / n);
            while (cg.children.length < n) cg.appendChild(document.createElement("col"));
            while (cg.children.length > n) cg.removeChild(cg.lastElementChild);
        }
        return { cg: cg, unit: unit, w: w };
    }
    function writeCols(info, w) {
        for (var i = 0; i < w.length; i++) {
            info.cg.children[i].style.width = Math.round(w[i] * 100) / 100 + info.unit;
        }
    }
    // equal columns, give or take what rounding and a small drag leave
    function evenCols(w) {
        return Math.max.apply(null, w) - Math.min.apply(null, w) <= sumOf(w) / w.length * 0.02;
    }
    function colsInserted(table, g, count, ref) {
        var info = readCols(table);
        if (!info) return;
        var w = info.w, total = sumOf(w), even = evenCols(w);
        var width = w[Math.max(0, Math.min(ref, w.length - 1))];
        for (var k = 0; k < count; k++) {
            w.splice(g, 0, width);
            info.cg.insertBefore(document.createElement("col"), info.cg.children[g] || null);
        }
        var scale = total / sumOf(w);
        writeCols(info, w.map(function (v) { return even ? total / w.length : v * scale; }));
    }
    function colsDeleted(table, g0, g1) {
        var info = readCols(table);
        if (!info) return;
        var w = info.w, total = sumOf(w), even = evenCols(w);
        g1 = Math.min(g1, w.length - 1);
        if (g0 > g1 || g1 - g0 + 1 >= w.length) return;
        var freed = sumOf(w.slice(g0, g1 + 1));
        w.splice(g0, g1 - g0 + 1);
        for (var i = g1; i >= g0; i--) info.cg.removeChild(info.cg.children[i]);
        if (even) w = w.map(function () { return total / w.length; });
        else w[Math.min(g0, w.length - 1)] += freed;
        writeCols(info, w);
    }
    // count new columns before cell `index` (colgroup column g), each as
    // wide as column ref
    function tableAddCols(table, index, count, g, ref) {
        colsInserted(table, g, count, ref);
        for (var i = 0; i < table.rows.length; i++) {
            var row = table.rows[i];
            var at = Math.min(index, row.cells.length);
            for (var k = 0; k < count; k++) row.insertCell(at).innerHTML = "<br>";
        }
        // the narrower columns: their pictures take the size they now show
        settlePictures(table);
        applyTableStyle(table);
    }
    function tableDelRows(table, r0, r1, c) {
        for (var r = Math.min(r1, table.rows.length - 1); r >= r0; r--) table.deleteRow(r);
        if (!table.rows.length) {
            removeTable(table);
            return;
        }
        applyTableStyle(table);
        caretInto(cellAt(table, r0, c));
    }
    // the block's columns (s: onBlock's span)
    function tableDelCols(table, s) {
        colsDeleted(table, s.g0, s.g1);
        var empty = true;
        for (var i = 0; i < table.rows.length; i++) {
            var row = table.rows[i];
            for (var c = Math.min(s.c1, row.cells.length - 1); c >= s.c0; c--) row.deleteCell(c);
            if (row.cells.length) empty = false;
        }
        if (empty) {
            removeTable(table);
            return;
        }
        applyTableStyle(table);
        caretInto(cellAt(table, s.r0, s.c0));
    }
    // the caret goes to what follows the table, or else what is before it
    function removeTable(table) {
        var skip = ".doc-autobreak, .doc-pagebreak";
        var near = table.nextElementSibling, back = table.previousElementSibling;
        while (near && near.matches(skip)) near = near.nextElementSibling;
        while (back && back.matches(skip)) back = back.previousElementSibling;
        if (table.parentNode) table.parentNode.removeChild(table);
        caretInto(near || back);
        afterEdit(true);
    }

    /* ---------- the table part of the right-click menu ----------
       Word's: Insert and Delete, sized to the rows or columns selected,
       then the table's look. Text formatting stays on the floating bar. */
    function tableMenuItems(blk) {
        var table = blk.a.closest("table");
        var R = blk.rows, C = blk.cols;
        function count(n, word) { return n > 1 ? n + " " + word + "s" : word; }
        function isOn(attr) { return table.getAttribute(attr) === "1"; }
        function toggle(attr) {
            onBlock(blk, function (t) {
                t.setAttribute(attr, isOn(attr) ? "" : "1");
                applyTableStyle(t);
            });
        }
        function cmd(fn) { return function () { onBlock(blk, fn); }; }
        return [
            {
                label: "Insert", sub: [
                    {
                        label: "Insert " + count(C, "column") + " to the left", svg: "tableInsertLeft",
                        action: cmd(function (t, s) { tableAddCols(t, s.c0, C, s.g0, s.g0); })
                    },
                    {
                        label: "Insert " + count(C, "column") + " to the right", svg: "tableInsertRight",
                        action: cmd(function (t, s) { tableAddCols(t, s.c1 + 1, C, s.g1 + 1, s.g1); })
                    },
                    {
                        label: "Insert " + count(R, "row") + " above", svg: "tableInsertAbove",
                        action: cmd(function (t, s) { tableAddRows(t, s.r0, R); })
                    },
                    {
                        label: "Insert " + count(R, "row") + " below", svg: "tableInsertBelow",
                        action: cmd(function (t, s) { tableAddRows(t, s.r1 + 1, R); })
                    }
                ]
            },
            {
                label: "Delete", sub: [
                    {
                        label: "Delete " + count(C, "column"), svg: "tableDeleteCols",
                        action: cmd(function (t, s) { tableDelCols(t, s); })
                    },
                    {
                        label: "Delete " + count(R, "row"), svg: "tableDeleteRows",
                        action: cmd(function (t, s) { tableDelRows(t, s.r0, s.r1, s.c0); })
                    },
                    { label: "Delete table", svg: "tableDelete", action: cmd(removeTable) }
                ]
            },
            { sep: true },
            {
                label: "Header row",
                checked: function () { return isOn("data-th-head"); },
                action: function () { toggle("data-th-head"); }
            },
            {
                label: "Banded rows",
                checked: function () { return isOn("data-th-band"); },
                action: function () { toggle("data-th-band"); }
            },
            {
                label: "Table theme", icon: "paint brush",
                sub: TABLE_THEMES.map(function (th) {
                    return {
                        label: th.name,
                        action: cmd(function (t) {
                            t.setAttribute("data-th-bc", th.bc);
                            t.setAttribute("data-th-headbg", th.headbg);
                            t.setAttribute("data-th-headfc", th.headfc);
                            t.setAttribute("data-th-bandbg", th.bandbg);
                            t.setAttribute("data-th-head", "1");
                            t.setAttribute("data-th-band", "1");
                            applyTableStyle(t);
                        })
                    };
                })
            },
            {
                label: "Borders", svg: "borderAll",
                sub: [0.5, 1, 2, 3].map(function (w) {
                    return {
                        label: w + " px",
                        checked: function () { return (parseFloat(table.getAttribute("data-th-bw")) || 1) === w; },
                        action: cmd(function (t) {
                            t.setAttribute("data-th-bw", String(w));
                            applyTableStyle(t);
                        })
                    };
                }).concat([
                    { sep: true },
                    {
                        label: "Border color...", icon: "pencil alternate",
                        action: function () {
                            OfficeColorPicker.open({
                                anchor: blk.a,
                                value: table.getAttribute("data-th-bc") || "#b9bec7",
                                onPick: function (hex) {
                                    if (!hex) return;
                                    onBlock(blk, function (t) {
                                        t.setAttribute("data-th-bc", hex);
                                        applyTableStyle(t);
                                    });
                                }
                            });
                        }
                    }
                ])
            },
            {
                // every selected cell
                label: "Cell background...", icon: "square full",
                action: function () {
                    OfficeColorPicker.open({
                        anchor: blk.a,
                        value: blk.a.getAttribute("data-cellbg") || "#ffffff",
                        allowNone: true, noneLabel: "Clear (use theme)",
                        onPick: function (hex) {
                            onBlock(blk, function (t, s) {
                                for (var r = s.r0; r <= s.r1; r++) {
                                    var row = t.rows[r];
                                    for (var c = s.c0; row && c <= Math.min(s.c1, row.cells.length - 1); c++) {
                                        if (hex) row.cells[c].setAttribute("data-cellbg", hex);
                                        else row.cells[c].removeAttribute("data-cellbg");
                                    }
                                }
                                applyTableStyle(t);
                            });
                        }
                    });
                }
            }
        ];
    }

    /* ================= special characters ================= */
    function specialCharsDialog() {
        if (inHeaderFooter()) return;
        var $b = $("<div></div>");
        var $tabs = $('<div class="sc-tabs"></div>');
        var $grid = $('<div class="sc-grid"></div>');
        function showTab(i) {
            $tabs.children().removeClass("active").eq(i).addClass("active");
            $grid.empty();
            CHAR_TABS[i].cps.forEach(function (cp) {
                var ch = String.fromCodePoint(cp);
                var $c = $('<button type="button" class="sc-char"></button>').text(ch)
                    .attr("title", "U+" + cp.toString(16).toUpperCase());
                $c.on("mousedown", function (e) { e.preventDefault(); });
                $c.on("click", function () {
                    restoreSel();
                    try { document.execCommand("insertText", false, ch); } catch (e) { }
                    afterEdit(true);
                });
                $grid.append($c);
            });
        }
        CHAR_TABS.forEach(function (t, i) {
            var $tb = $('<button type="button" class="sc-tab"></button>').text(t.name);
            $tb.on("click", function () { showTab(i); });
            $tabs.append($tb);
        });
        $b.append($tabs).append($grid);
        showTab(0);
        OfficeApp.dialog({
            title: "Special characters",
            body: $b,
            wide: true,
            buttons: [{ label: "Close" }]
        });
    }

    /* ================= find and replace ================= */
    // the panel hangs from the bottom edge of the ribbon, whose height
    // changes as it is collapsed, expanded or wraps
    function placeFindPanel() {
        var bar = document.getElementById("toolbar");
        if (!bar) return;
        document.getElementById("findPanel").style.top = Math.round(bar.getBoundingClientRect().bottom) + 4 + "px";
    }
    if (window.ResizeObserver) new ResizeObserver(placeFindPanel).observe(document.getElementById("toolbar"));
    window.addEventListener("resize", placeFindPanel);
    function openFind(withReplace) {
        $("#findPanel").show();
        placeFindPanel();
        if (withReplace) $("#replaceRow").show();
        var selTxt = savedRange ? savedRange.toString() : "";
        if (selTxt && selTxt.length <= 80 && selTxt.indexOf("\n") < 0) {
            $("#findInput").val(selTxt);
        }
        $("#findInput").trigger("focus").trigger("select");
        runFind(false);
    }
    function closeFind() {
        $("#findPanel").hide();
        $("#replaceRow").hide();
        clearFindHits();
    }
    function clearFindHits() {
        var hits = editor.querySelectorAll("span.of-find-hit");
        for (var i = 0; i < hits.length; i++) {
            var s = hits[i];
            while (s.firstChild) s.parentNode.insertBefore(s.firstChild, s);
            s.parentNode.removeChild(s);
        }
        if (hits.length) editor.normalize();
        findState.hits = [];
        findState.cur = -1;
        updateFindCount();
    }
    function runFind(keepIndex) {
        var oldCur = keepIndex ? Math.max(findState.cur, 0) : 0;
        clearFindHits();
        var term = $("#findInput").val();
        if (!term) { updateFindCount(); return; }
        var tl = term.toLowerCase();
        var walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, null, false);
        var nodes = [];
        while (walker.nextNode()) nodes.push(walker.currentNode);
        nodes.forEach(function (node) {
            var text = node.nodeValue;
            if (!text) return;
            var lower = text.toLowerCase();
            var idx = lower.indexOf(tl);
            if (idx < 0) return;
            var frag = document.createDocumentFragment();
            var pos = 0;
            while (idx >= 0) {
                if (idx > pos) frag.appendChild(document.createTextNode(text.slice(pos, idx)));
                var sp = document.createElement("span");
                sp.className = "of-find-hit";
                sp.textContent = text.substr(idx, term.length);
                frag.appendChild(sp);
                pos = idx + term.length;
                idx = lower.indexOf(tl, pos);
            }
            if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)));
            node.parentNode.replaceChild(frag, node);
        });
        findState.hits = Array.prototype.slice.call(editor.querySelectorAll("span.of-find-hit"));
        if (findState.hits.length > 0) {
            findState.cur = Math.min(oldCur, findState.hits.length - 1);
            setCurrentHit(findState.cur);
        } else {
            findState.cur = -1;
        }
        updateFindCount();
    }
    function setCurrentHit(i) {
        findState.hits.forEach(function (h) { h.classList.remove("of-find-cur"); });
        var h = findState.hits[i];
        if (h) {
            h.classList.add("of-find-cur");
            try { h.scrollIntoView({ block: "center", behavior: "smooth" }); }
            catch (e) { h.scrollIntoView(); }
        }
    }
    function findStep(dir) {
        var len = findState.hits.length;
        if (!len) { runFind(false); return; }
        findState.cur = (findState.cur + dir + len) % len;
        setCurrentHit(findState.cur);
        updateFindCount();
    }
    function updateFindCount() {
        var len = findState.hits.length;
        $("#findCount").text(len ? (findState.cur + 1) + "/" + len : "0/0");
    }
    function replaceCurrent() {
        if (findState.cur < 0 || !findState.hits.length) { findStep(1); return; }
        var hit = findState.hits[findState.cur];
        var rep = $("#replaceInput").val();
        hit.parentNode.replaceChild(document.createTextNode(rep), hit);
        editor.normalize();
        afterEdit(true);
        runFind(true);   // same index now points at the next match
    }
    function replaceAllMatches() {
        var n = findState.hits.length;
        if (!n) { runFind(false); n = findState.hits.length; }
        if (!n) { OfficeApp.toast("No matches to replace"); return; }
        var rep = $("#replaceInput").val();
        findState.hits.forEach(function (h) {
            h.parentNode.replaceChild(document.createTextNode(rep), h);
        });
        editor.normalize();
        findState.hits = [];
        findState.cur = -1;
        updateFindCount();
        afterEdit(true);
        OfficeApp.toast(n + " occurrence" + (n === 1 ? "" : "s") + " replaced");
    }
    function bindFindPanel() {
        $("#findInput").on("input", function () { runFind(false); });
        $("#findInput, #replaceInput").on("keydown", function (e) {
            if (e.key === "Enter") {
                e.preventDefault();
                if (this.id === "replaceInput") replaceCurrent();
                else findStep(e.shiftKey ? -1 : 1);
            } else if (e.key === "Escape") {
                e.preventDefault();
                closeFind();
                editor.focus();
            }
            e.stopPropagation();
        });
        $("#findNext").on("click", function () { findStep(1); });
        $("#findPrev").on("click", function () { findStep(-1); });
        $("#findClose").on("click", function () { closeFind(); editor.focus(); });
        $("#replaceOne").on("click", replaceCurrent);
        $("#replaceAllBtn").on("click", replaceAllMatches);
    }

    /* ================= page setup / print css ================= */
    function applyPageSetup() {
        var d = PAGE_SIZES[pageConf.size] || PAGE_SIZES.A4;
        var w = (pageConf.orientation === "landscape") ? d.h : d.w;
        var h = (pageConf.orientation === "landscape") ? d.w : d.h;
        var m = pageConf.margins;
        pageEl.style.width = w + "mm";
        pageEl.style.minHeight = h + "mm";
        pageEl.style.padding = m.top + "mm " + m.right + "mm " + m.bottom + "mm " + m.left + "mm";
        // multi-column text layout (2 = IEEE-paper style); blocks marked
        // with .col-span-all (title, authors) stretch across every column
        // the columns themselves are the column sections the paginator
        // wraps the text in (docs_layout.js); they read these
        editor.style.columnCount = "";
        editor.style.columnGap = "";
        editor.style.columnFill = "";
        if (pageConf.columns > 1) {
            editor.style.setProperty("--doc-cols", String(pageConf.columns));
            editor.style.setProperty("--doc-colgap", pageConf.colGap + "mm");
        } else {
            editor.style.removeProperty("--doc-cols");
            editor.style.removeProperty("--doc-colgap");
        }
        updatePrintStyle();
        updatePageGuides();
    }
    function updatePrintStyle() {
        var m = pageConf.margins;
        var sizeKw = { "A4": "A4", "Letter": "letter", "Legal": "legal" }[pageConf.size] || "A4";
        var css = "@page {\n";
        css += "    size: " + sizeKw + " " + pageConf.orientation + ";\n";
        css += "    margin: " + m.top + "mm " + m.right + "mm " + m.bottom + "mm " + m.left + "mm;\n";
        if (pageConf.pageNumbers) {
            /* best effort - @page margin boxes print the page counter in
               engines that support them; ignored elsewhere */
            css += "    @bottom-center { content: counter(page); font-size: 10pt; color: #666; font-family: Arial, sans-serif; }\n";
        }
        css += "}\n";
        css += "@media print {\n";
        css += "    #page { width: auto !important; min-height: 0 !important; padding: 0 !important; }\n";
        /* the screen bands are absolutely placed per simulated page; when the
           printer paginates for real, one fixed pair repeats on every sheet
           (first-page suppression is a PDF-export feature - print engines
           cannot skip it) */
        if (pageConf.hfMode === "none") {
            css += "    .doc-hf { display: none !important; }\n";
        } else {
            css += "    .doc-hf { position: fixed !important; left: 0 !important; right: 0 !important; }\n";
            css += "    #docHeader { top: 0 !important; }\n";
            css += "    #docFooter { top: auto !important; bottom: 0 !important; }\n";
            css += "    .doc-hf:not(#docHeader):not(#docFooter) { display: none !important; }\n";
            css += "    .doc-hf[hidden] { display: block !important; }\n";
        }
        css += "}\n";
        var tag = document.getElementById("pagePrintStyle");
        if (tag) tag.textContent = css;
    }
    /* ---------- pagination (DocsLayout) ----------
       The document is one flow; docs_layout.js decides where every page
       ends, splits what crosses the boundary and pushes the rest onto the
       next sheet with layout-only spacers (.doc-autobreak; splits and
       spacers are undone on save). This section supplies the page geometry
       and draws what sits around the flow: one sheet of paper per page,
       the header and footer bands, the footnote area and the automatic page
       number. Everything it draws is a real
       element in #page, which is what lets the PDF exporter draw the same
       page the editor shows. */
    var MM_PX = 96 / 25.4;
    var PT_PX = 96 / 72;
    var PAGE_GAP_PX = 24;        // visual gap between two sheets
    var HEADER_MIN_PX = 7;       // Google Docs never starts a header higher
    var lastPages = [];          // page records of the current layout
    // element top in layout px relative to #page (CSS zoom safe - unlike
    // getBoundingClientRect, offsetTop is not scaled)
    function offsetTopInPage(el) {
        var y = 0;
        while (el && el !== pageEl) {
            y += el.offsetTop;
            el = el.offsetParent;
        }
        return y;
    }
    function removeAutoBreaks(root) {
        DocsLayout.removeSpacers(root);
    }
    function docLineSpacing() {
        return pageConf.lineSpacing > 0 ? pageConf.lineSpacing : 1.15;
    }
    function pageGeometry() {
        var d = PAGE_SIZES[pageConf.size] || PAGE_SIZES.A4;
        var land = pageConf.orientation === "landscape";
        var m = pageConf.margins;
        var g = {
            sheetW: (land ? d.h : d.w) * MM_PX,
            sheetH: (land ? d.w : d.h) * MM_PX,
            mTop: m.top * MM_PX, mBot: m.bottom * MM_PX,
            mL: m.left * MM_PX, mR: m.right * MM_PX,
            headerDist: (pageConf.headerDist >= 0 ? pageConf.headerDist : 12.7) * MM_PX,
            footerDist: (pageConf.footerDist >= 0 ? pageConf.footerDist : 12.7) * MM_PX
        };
        g.contentW = g.sheetW - g.mL - g.mR;
        return g;
    }
    /* the passes that give a rendered subtree its word-processor layout:
       list markers, exact line heights, tab stops */
    function runLayoutPasses(root) {
        DocsLayout.applyBorderGroups(root);
        DocsLayout.applyNumbering(root);
        DocsLayout.applyLineHeights(root, docLineSpacing());
        DocsLayout.applyTableBorders(root);
        DocsLayout.applyTabs(root);
        DocsLayout.applyParagraphEnds(root);
    }

    /* ---------- header / footer bands ----------
       The editable header/footer is repeated once per page, parked in that
       sheet's margin band at the header/footer distance from the paper
       edge. Every copy is editable and they mirror each other, so it can be
       changed from any page. pageConf.hfMode decides which pages get one,
       and the exporters read the same setting. The content is rich HTML
       (hfContent); a PAGE / NUMPAGES field shows each sheet's own number. */
    function hfPairs() {
        return [{ header: headerEl, footer: footerEl }].concat(hfClones);
    }
    function hfShownOn(pageIndex) {   // pageIndex is 0-based
        if (pageConf.hfMode === "none") return false;
        if (pageConf.hfMode === "except-first" && pageIndex === 0) return false;
        return true;
    }
    // the stored form of a band: fields keep their placeholder, not the
    // number the copy happened to show
    function hfSerialize(el) {
        var clone = el.cloneNode(true);
        var f = clone.querySelectorAll(".doc-field");
        for (var i = 0; i < f.length; i++) f[i].textContent = "1";
        stripLayoutArtifacts(clone);
        return clone.innerHTML;
    }
    // mirror one band into every other copy (never into the one being typed
    // in, so the caret survives)
    function syncHfFrom(el) {
        var kind = el.getAttribute("data-hf");
        hfContent[kind] = hfSerialize(el);
        hfPairs().forEach(function (pair) {
            var other = pair[kind];
            if (other !== el) other.innerHTML = hfContent[kind];
        });
    }
    function bindHfEvents(el) {
        el.addEventListener("input", function () {
            syncHfFrom(el);
            OfficeApp.markDirty();
            undo.pushDebounced(snapshot, 600);
        });
        el.addEventListener("paste", function (e) {
            e.preventDefault();
            var t = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
            if (t) {
                try { document.execCommand("insertText", false, t); } catch (err) { }
            }
        });
    }
    function makeHfCopy(kind) {
        var src = (kind === "header") ? headerEl : footerEl;
        var el = document.createElement("div");
        el.className = "doc-hf doc-hf-" + kind;
        el.setAttribute("contenteditable", "true");
        el.setAttribute("spellcheck", "false");
        el.setAttribute("data-hf", kind);
        el.setAttribute("data-placeholder", src.getAttribute("data-placeholder") || "");
        el.innerHTML = hfContent[kind] || "";
        bindHfEvents(el);
        pageEl.appendChild(el);
        return el;
    }
    function parkHeaderFooters() {
        hfPairs().forEach(function (pair) {
            ["header", "footer"].forEach(function (kind) {
                pair[kind].style.top = "0px";
                pair[kind].hidden = true;
            });
        });
    }
    function layoutHeaderFooters(pages, geo) {
        // one copy per page after the first (page one uses the originals)
        while (hfClones.length < pages.length - 1) {
            hfClones.push({ header: makeHfCopy("header"), footer: makeHfCopy("footer") });
        }
        while (hfClones.length > pages.length - 1) {
            var drop = hfClones.pop();
            if (drop.header.parentNode) drop.header.parentNode.removeChild(drop.header);
            if (drop.footer.parentNode) drop.footer.parentNode.removeChild(drop.footer);
        }
        var lead = true;
        hfPairs().forEach(function (pair, i) {
            var show = hfShownOn(i);
            var sheetTop = pages[i].sheetTop;
            ["header", "footer"].forEach(function (kind) {
                var el = pair[kind];
                el.hidden = !show;
                el.classList.toggle("doc-hf-lead", show && lead);
                if (!show) return;
                if (el !== document.activeElement && el.innerHTML !== hfContent[kind] &&
                        hfSerialize(el) !== hfContent[kind]) {
                    el.innerHTML = hfContent[kind] || "";
                }
                var fields = el.querySelectorAll(".doc-field");
                for (var f = 0; f < fields.length; f++) {
                    var v = fields[f].getAttribute("data-field") === "NUMPAGES" ? pages.length : i + 1;
                    if (fields[f].textContent !== String(v)) fields[f].textContent = String(v);
                }
                el.style.left = geo.mL + "px";
                el.style.width = geo.contentW + "px";
                el.style.right = "auto";
                runLayoutPasses(el);
                var h = el.offsetHeight;
                var top;
                if (kind === "header") {
                    top = sheetTop + Math.max(HEADER_MIN_PX, geo.headerDist);
                } else {
                    top = sheetTop + geo.sheetH - geo.footerDist - h;
                }
                el.style.top = top + "px";
            });
            if (show) lead = false;
        });
        layoutPageNumbers(pages, geo);
    }
    /* "Page numbers" without a PAGE field in the footer: a plain number
       centred in the bottom margin of every page that shows the footer */
    function layoutPageNumbers(pages, geo) {
        var old = pageEl.querySelectorAll(".doc-pagenum");
        for (var i = 0; i < old.length; i++) old[i].parentNode.removeChild(old[i]);
        if (!pageConf.pageNumbers) return;
        if (/data-field="PAGE"/.test(hfContent.footer || "") || /data-field="PAGE"/.test(hfContent.header || "")) return;
        pages.forEach(function (pg, idx) {
            if (pageConf.hfMode === "except-first" && idx === 0) return;
            var n = document.createElement("div");
            n.className = "doc-pagenum";
            n.textContent = String(idx + 1);
            n.style.left = geo.mL + "px";
            n.style.width = geo.contentW + "px";
            pageEl.appendChild(n);
            n.style.top = (pg.sheetTop + geo.sheetH - geo.footerDist / 2 - n.offsetHeight / 2) + "px";
        });
    }

    /* ---------- footnotes ----------
       body.footnotes holds each note's HTML; the text references them with
       sup.doc-fnref[data-fn]. The notes are drawn under a short rule at the
       bottom of the page that references them, numbered in reference
       order, and stay editable there. */
    var fnMeasureEl = null;
    var fnOrder = [];
    function footnoteArea(ids, geo) {
        var area = document.createElement("div");
        area.className = "doc-fn-area";
        area.style.width = geo.contentW + "px";
        area.appendChild(Object.assign(document.createElement("div"), { className: "doc-fn-sep" }));
        ids.forEach(function (id) {
            var fn = document.createElement("div");
            fn.className = "doc-fn";
            fn.setAttribute("data-fn", id);
            fn.innerHTML = footnotes[id] || "<p><br></p>";
            var first = fn.querySelector("p,h1,h2,h3,h4,h5,h6,li") || fn;
            var mark = document.createElement("sup");
            mark.className = "doc-fnnum";
            mark.setAttribute("contenteditable", "false");
            mark.textContent = String(fnOrder.indexOf(id) + 1);
            first.insertBefore(mark, first.firstChild);
            area.appendChild(fn);
        });
        return area;
    }
    function measureFootnotes(ids, geo) {
        if (!fnMeasureEl) {
            fnMeasureEl = document.createElement("div");
            fnMeasureEl.className = "doc-fn-measure";
            pageEl.appendChild(fnMeasureEl);
        }
        fnMeasureEl.innerHTML = "";
        var area = footnoteArea(ids, geo);
        fnMeasureEl.appendChild(area);
        runLayoutPasses(area);
        var h = area.offsetHeight;
        fnMeasureEl.innerHTML = "";
        return h;
    }
    // a note with nothing typed in it but its number
    function footnoteIsEmpty(fn) {
        var clone = fn.cloneNode(true);
        var marks = clone.querySelectorAll(".doc-fnnum");
        for (var m = 0; m < marks.length; m++) marks[m].parentNode.removeChild(marks[m]);
        return !clone.textContent.replace(/[\s​]/g, "") &&
            !clone.querySelector("img,svg,table,hr,video,iframe");
    }
    // Backspace in an empty note deletes it: its references leave the
    // text and the caret goes back to where the first one was
    function removeFootnote(id) {
        var refs = editor.querySelectorAll('sup.doc-fnref[data-fn="' + id + '"]');
        if (!refs.length) return;
        var range = document.createRange();
        range.setStartBefore(refs[0]);
        range.collapse(true);
        for (var i = 0; i < refs.length; i++) refs[i].parentNode.removeChild(refs[i]);
        delete footnotes[id];
        editor.focus();
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        savedRange = range.cloneRange();
        afterEdit(true);
        clearTimeout(countTimer);
        updateCounts();
    }
    function renderFootnoteAreas(pages, geo) {
        var old = pageEl.querySelectorAll(".doc-fn-area");
        for (var i = 0; i < old.length; i++) {
            if (old[i].parentNode === pageEl) old[i].parentNode.removeChild(old[i]);
        }
        pages.forEach(function (pg) {
            if (!pg.footnotes || !pg.footnotes.length) return;
            var area = footnoteArea(pg.footnotes, geo);
            area.style.left = geo.mL + "px";
            area.style.top = pg.footnoteTop + "px";
            area.querySelectorAll(".doc-fn").forEach(function (fn) {
                fn.setAttribute("contenteditable", "true");
                fn.addEventListener("input", function () {
                    var clone = fn.cloneNode(true);
                    var marks = clone.querySelectorAll(".doc-fnnum");
                    for (var m = 0; m < marks.length; m++) marks[m].parentNode.removeChild(marks[m]);
                    stripLayoutArtifacts(clone);
                    footnotes[fn.getAttribute("data-fn")] = clone.innerHTML;
                    OfficeApp.markDirty();
                    undo.pushDebounced(snapshot, 600);
                });
                fn.addEventListener("keydown", function (e) {
                    if (e.key !== "Backspace" || e.ctrlKey || e.metaKey || e.altKey) return;
                    if (!footnoteIsEmpty(fn)) return;
                    e.preventDefault();
                    removeFootnote(fn.getAttribute("data-fn"));
                });
            });
            pageEl.appendChild(area);
            runLayoutPasses(area);
        });
    }

    /* ---------- the sheets ----------
       One sheet of paper per page, behind the flow. Between two sheets
       there is nothing at all, which is what makes the pages really
       separate: the flow has no content there (a split puts the rest of a
       paragraph or a table row on the next sheet), so no border or shading
       can show in the gap. */
    function renderSheets(pages, geo) {
        var holder = document.getElementById("pageSheets");
        if (!holder) {
            holder = document.createElement("div");
            holder.id = "pageSheets";
            holder.className = "of-noprint";
            holder.setAttribute("aria-hidden", "true");
            pageEl.insertBefore(holder, pageEl.firstChild);
        }
        var want = pages.map(function (pg) { return { top: pg.sheetTop, h: geo.sheetH }; });
        while (holder.children.length > want.length) holder.removeChild(holder.lastChild);
        while (holder.children.length < want.length) {
            var sheet = document.createElement("div");
            sheet.className = "doc-sheet";
            holder.appendChild(sheet);
        }
        want.forEach(function (w, i) {
            var el = holder.children[i];
            var top = w.top + "px", h = w.h + "px";
            if (el.style.top !== top) el.style.top = top;
            if (el.style.height !== h) el.style.height = h;
        });
    }

    /* ---------- deferred relayout ----------
       Pictures in a document that was just opened are still decoding while
       loadBody() paginates: they measure zero tall, so the page tops - and
       with them the header/footer bands and the automatic breaks - come out
       for a much shorter document than the one that ends up on screen.
       Anything that changes the flow height without an edit (an image
       finishing, a web font, a window resize) re-runs the pagination. */
    var relayoutTimer = null;
    var relayoutH = -1;        // editor height the current layout was made for
    var relayouting = false;
    function scheduleRelayout() {
        clearTimeout(relayoutTimer);
        relayoutTimer = setTimeout(function () {
            updatePageGuides();
        }, 80);
    }
    function watchContentSize() {
        // load does not bubble, but it is seen in the capture phase
        var onLoad = function (e) {
            if (e.target && e.target.tagName === "IMG") scheduleRelayout();
        };
        editor.addEventListener("load", onLoad, true);
        editor.addEventListener("error", onLoad, true);
        if (window.ResizeObserver) {
            new ResizeObserver(function () {
                if (relayouting) return;
                if (Math.abs(editor.offsetHeight - relayoutH) <= 1) return;
                scheduleRelayout();
            }).observe(editor);
        }
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(scheduleRelayout).catch(function () { });
        }
        watchLineHeights();
    }

    /* ---------- line heights follow every edit ----------
       A run has line-height 0 (docs.css) until the line-height pass gives a
       bigger run its own px height, so text the pass has not reached yet
       sits crammed on its block's line. The pass came with the layout, and
       an edit that does not lay out by itself - the first word typed in a
       new size or font, the selection bar's font and size - waited for the
       debounced one (updateCounts, 300ms after the last keystroke), its
       lines on top of each other until then. This observer runs the pass on
       the blocks an edit touched before the browser paints: mutation
       records arrive at the end of the task that made them, whatever made
       them. Its own writes, and the full layout's, are dropped
       (takeRecords) rather than seen again. */
    var lineObserver = null;
    function blockOfNode(n) {
        if (n && n.nodeType !== 1) n = n.parentNode;
        var b = n && n.closest ? n.closest(BLOCK_SEL) : null;
        return b && b !== editor && editor.contains(b) ? b : null;
    }
    function watchLineHeights() {
        if (lineObserver || !window.MutationObserver) return;
        lineObserver = new MutationObserver(function (records) {
            var blocks = [];
            var add = function (b) { if (b && blocks.indexOf(b) < 0) blocks.push(b); };
            records.forEach(function (rec) {
                add(blockOfNode(rec.target));
                // a block put in whole (Enter, paste) is its own block
                for (var i = 0; i < rec.addedNodes.length; i++) {
                    var a = rec.addedNodes[i];
                    if (a.nodeType === 1 && a.matches && a.matches(BLOCK_SEL)) add(a);
                }
            });
            if (!blocks.length) return;
            var ls = docLineSpacing();
            blocks.forEach(function (b) {
                if (b.isConnected) DocsLayout.applyLineHeights(b, ls);
            });
            lineObserver.takeRecords();
        });
        lineObserver.observe(editor, {
            subtree: true, childList: true, characterData: true,
            attributes: true, attributeFilter: ["style", "class", "face", "size"]
        });
    }

    function setHfMode(mode) {
        if (HF_MODES.indexOf(mode) < 0) return;
        pageConf.hfMode = mode;
        updatePrintStyle();
        updatePageGuides();
        afterEdit(true);
        OfficeApp.setStatus({
            "all": "Header and footer shown on every page",
            "except-first": "Header and footer shown on every page except the first",
            "none": "Header and footer turned off"
        }[mode]);
    }

    /* The earliest point an edit touched since the last layout (#page
       coordinates), or null when the whole document has to be laid out
       again - a newly opened document, page setup, anything that is not
       typing at a caret. */
    var dirtyFromY = null;
    var lastGeoKey = "";
    function geoKey(geo) {
        return [geo.sheetW, geo.sheetH, geo.mTop, geo.mBot, geo.mL, geo.mR, docLineSpacing(),
            OfficeApp.getZoom()].join(",");
    }
    // a viewport y as a #page layout y (the framework zooms #page)
    function pageYOf(clientY) {
        var pr = pageEl.getBoundingClientRect();
        var scale = pageEl.offsetHeight ? pr.height / pageEl.offsetHeight : 1;
        return (clientY - pr.top) / (scale || 1);
    }
    // where the caret is, in #page layout px; null when it is not in the text
    function caretPageY() {
        try {
            var sel = window.getSelection();
            if (!sel || !sel.rangeCount) return null;
            var r = sel.getRangeAt(0);
            if (!pageEl.contains(r.startContainer)) return null;
            var rects = r.getClientRects();
            var rect = rects.length ? rects[0] : null;
            if (!rect || !rect.height) {
                var n = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
                rect = n.getBoundingClientRect();
            }
            return Math.max(0, pageYOf(rect.top));
        } catch (e) {
            return null;
        }
    }
    /* relayoutNow lays an edit that changes how tall its lines are (a
       style, a size, a spacing) out before the browser paints again. Left
       to the resize observer, the new size showed for a moment with the old
       line heights - its lines stacked on top of each other - until the
       layout caught up. The pages are redone from the first edited block. */
    function relayoutNow(blocks) {
        var y = null;
        (blocks || []).forEach(function (b) {
            if (!b || !b.isConnected || !editor.contains(b)) return;
            var t = pageYOf(b.getBoundingClientRect().top);
            y = y === null ? t : Math.min(y, t);
        });
        if (y === null) y = caretPageY();
        if (y !== null) {
            y = Math.max(0, y);
            dirtyFromY = dirtyFromY === null ? y : Math.min(dirtyFromY, y);
        }
        clearTimeout(relayoutTimer);
        updatePageGuides();
    }
    function noteEditAtCaret() {
        var y = editor.contains((window.getSelection() || {}).anchorNode || null) ? caretPageY() : null;
        if (y === null) y = 0;
        dirtyFromY = dirtyFromY === null ? y : Math.min(dirtyFromY, y);
    }

    /* ---------- "Page 3 of 12" in the status bar ----------
       The page the caret is on after a click or a keystroke, the page in
       the middle of the view after a scroll - whichever happened last. */
    var pageShownBy = "caret";
    var pageIndicatorTimer = null;
    function pageIndexAt(y) {
        var n = 0;
        for (var i = 0; i < lastPages.length; i++) {
            if (lastPages[i].sheetTop <= y + 0.5) n = i;
        }
        return n;
    }
    function updatePageIndicator(by) {
        if (by) pageShownBy = by;
        var total = Math.max(1, lastPages.length);
        var y = null;
        if (pageShownBy === "caret") y = caretPageY();
        if (y === null && workspaceEl) {
            var wr = workspaceEl.getBoundingClientRect();
            y = pageYOf(wr.top + wr.height / 2);
        }
        var n = Math.min(total, pageIndexAt(y || 0) + 1);
        OfficeApp.updateStatusItem("pg", "Page " + n + " of " + total);
    }
    function schedulePageIndicator(by) {
        if (by) pageShownBy = by;
        if (pageIndicatorTimer) return;
        pageIndicatorTimer = setTimeout(function () {
            pageIndicatorTimer = null;
            updatePageIndicator();
        }, 120);
    }
    function updatePageGuides() {
        if (relayouting) return lastPages.length || 1;
        relayouting = true;
        try {
            return layoutPages();
        } finally {
            // the layout ran the line-height pass over everything already
            if (lineObserver) lineObserver.takeRecords();
            relayoutH = editor.offsetHeight;
            relayouting = false;
            if (tocOverlay || tocHover) scheduleTocOverlay();
        }
    }
    function layoutPages() {
        var geo = pageGeometry();
        // park the bands first: a copy still sitting at the bottom of a
        // longer previous layout would stretch #page and conjure a phantom
        // page below
        parkHeaderFooters();
        pageEl.style.minHeight = geo.sheetH + "px";
        // an edit only needs the pages from where it happened
        var fromY = dirtyFromY;
        dirtyFromY = null;
        var incremental = fromY !== null && lastPages.length > 2 && pageConf.columns <= 1 &&
            lastGeoKey === geoKey(geo);
        lastGeoKey = geoKey(geo);
        if (!incremental) removeAutoBreaks(editor);
        normalizePageBreaks();
        runLayoutPasses(editor);
        fnOrder = DocsLayout.numberFootnotes(editor);

        var refs = editor.querySelectorAll("sup.doc-fnref");
        var pages = DocsLayout.paginate({
            editor: editor, pageEl: pageEl,
            sheetH: geo.sheetH, gap: PAGE_GAP_PX, mTop: geo.mTop, mBot: geo.mBot,
            columns: pageConf.columns > 1 ? pageConf.columns : 1,
            fnRefs: refs,
            measureFootnotes: refs.length ? function (ids) { return measureFootnotes(ids, geo); } : null,
            fromY: incremental ? fromY : undefined,
            prevPages: incremental ? lastPages : null
        });
        lastPages = pages;
        var last = pages[pages.length - 1];
        pageEl.style.minHeight = (last.sheetTop + geo.sheetH + pageEl.clientTop * 2) + "px";
        renderSheets(pages, geo);
        renderFootnoteAreas(pages, geo);
        layoutHeaderFooters(pages, geo);
        updatePageIndicator();
        return pages.length;
    }
    /* ---------- explicit page breaks ---------- */
    function pageBreakHtml() {
        return '<div class="doc-pagebreak" contenteditable="false"></div>';
    }
    // imported / restored breaks may carry old gap markup or lack the guard
    function normalizePageBreaks() {
        var list = editor.querySelectorAll(".doc-pagebreak");
        for (var i = 0; i < list.length; i++) {
            list[i].setAttribute("contenteditable", "false");
            if (list[i].firstChild) list[i].innerHTML = "";
        }
    }
    function insertPageBreak() {
        if (inHeaderFooter()) return;
        restoreSel();
        // the text after the caret moves to the new page; with nothing after
        // it, a blank paragraph goes there instead, so there is always
        // somewhere to type
        var trailing = !textFollowsCaret();
        try {
            document.execCommand("insertHTML", false, pageBreakHtml() + (trailing ? "<p><br></p>" : ""));
        } catch (e) { return; }
        normalizePageBreaks();
        caretIntoText();
        afterEdit(true);
        updatePageGuides();
        var at = window.getSelection().anchorNode;
        at = at && (at.nodeType === 1 ? at : at.parentNode);
        if (at && editor.contains(at) && at !== editor) at.scrollIntoView({ block: "nearest" });
        OfficeApp.setStatus("Page break inserted");
    }
    function textFollowsCaret() {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return false;
        var r = sel.getRangeAt(0);
        if (!editor.contains(r.endContainer)) return false;
        var el = (r.endContainer.nodeType === 1 ? r.endContainer : r.endContainer.parentNode).closest(BLOCK_SEL);
        return !!el && el !== editor && editor.contains(el) && !caretAtEdge(el, r.endContainer, r.endOffset, false);
    }
    // a caret the browser left between two blocks goes into the text: the
    // start of the block after it, else the end of the block before
    function caretIntoText() {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        var r = sel.getRangeAt(0);
        var node = r.startContainer;
        if (node.nodeType !== 1 || !editor.contains(node)) return;
        var holder = node.closest(BLOCK_SEL + ",td,th");
        if (holder && holder !== editor) return;
        var textBlock = function (n) { return !!n && n.nodeType === 1 && n.matches(BLOCK_SEL) && !isPageBreak(n); };
        var after = siblingBlock(node.childNodes[r.startOffset], false);
        var before = siblingBlock(node.childNodes[r.startOffset - 1], true);
        r = document.createRange();
        if (textBlock(after)) {
            var walker = document.createTreeWalker(after, NodeFilter.SHOW_TEXT, null);
            var t = walker.nextNode();
            while (t && !t.nodeValue.length) t = walker.nextNode();
            if (t) r.setStart(t, 0);
            else r.setStart(after, 0);
        } else if (textBlock(before)) {
            r.selectNodeContents(before);
            r.collapse(false);
        } else {
            return;
        }
        sel.removeAllRanges();
        sel.addRange(r);
    }
    /* Backspace right after a page break, or Delete right before one,
       removes the break. The browser's own handling of the non-editable
       block is unreliable: it may only step the caret over the break, or
       delete it and leave the caret between two blocks. */
    function isPageBreak(n) {
        return !!n && n.nodeType === 1 && n.classList.contains("doc-pagebreak");
    }
    function siblingBlock(n, backward) {
        while (n && n.nodeType !== 1 && !/\S/.test(n.nodeValue || "")) n = backward ? n.previousSibling : n.nextSibling;
        return n;
    }
    // nothing the reader sees lies between the caret and the start (end) of el
    function caretAtEdge(el, node, offset, atStart) {
        var r = document.createRange();
        try {
            if (atStart) {
                r.setStart(el, 0);
                r.setEnd(node, offset);
            } else {
                r.setStart(node, offset);
                r.setEnd(el, el.childNodes.length);
            }
        } catch (e) { return false; }
        if (r.toString().split(String.fromCharCode(0x200B)).join("") !== "") return false;
        return !r.cloneContents().querySelector("img,table,hr,video,iframe");
    }
    function pageBreakAtCaret(backward) {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return null;
        var r = sel.getRangeAt(0);
        if (!r.collapsed || !editor.contains(r.startContainer)) return null;
        var node = r.startContainer, off = r.startOffset;
        // the caret between two blocks, next to the break
        if (node.nodeType === 1) {
            var kid = siblingBlock(node.childNodes[backward ? off - 1 : off], backward);
            if (isPageBreak(kid)) return kid;
        }
        // the caret at the start (end) of the block after (before) it, which
        // may open (close) a column section
        var el = (node.nodeType === 1 ? node : node.parentNode).closest(BLOCK_SEL + ",.doc-colsec");
        if (!el || el === editor || !editor.contains(el) || !caretAtEdge(el, node, off, backward)) return null;
        while (el) {
            var sib = siblingBlock(backward ? el.previousSibling : el.nextSibling, backward);
            if (sib) return isPageBreak(sib) ? sib : null;
            el = el.parentNode.classList.contains("doc-colsec") ? el.parentNode : null;
        }
        return null;
    }
    function deletePageBreakAtCaret(backward) {
        var br = pageBreakAtCaret(backward);
        if (!br) return false;
        undo.flushDebounced(snapshot);
        br.parentNode.removeChild(br);
        caretIntoText();
        noteEditAtCaret();
        afterEdit(true);
        updatePageGuides();
        return true;
    }
    function toggleLayoutBoxes() {
        var on = !document.body.classList.contains("doc-show-boxes");
        document.body.classList.toggle("doc-show-boxes", on);
        OfficeApp.setSetting("layoutBoxes", on);
        OfficeApp.setStatus(on
            ? "Layout boxes on - orange = full width (spans all columns), blue = column text"
            : "Layout boxes off");
    }

    /* ---------- layout presets ---------- */
    function setColumns(count, gap) {
        pageConf.columns = Math.min(3, Math.max(1, count));
        if (gap !== undefined) pageConf.colGap = gap;
        applyPageSetup();
        afterEdit(true);
        OfficeApp.setStatus(count > 1 ? count + "-column layout applied" : "Single column layout");
    }
    function applyIeeePreset() {
        // IEEE conference paper geometry: US Letter, 0.75in top, 1in bottom,
        // 0.625in sides, two columns with a 0.17in gap
        pageConf.size = "Letter";
        pageConf.orientation = "portrait";
        pageConf.margins = { top: 19, right: 16, bottom: 25, left: 16 };
        pageConf.columns = 2;
        pageConf.colGap = 5;
        applyPageSetup();
        afterEdit(true);
        OfficeApp.setStatus("IEEE paper layout applied - mark the title block with Format > Page layout > Span all columns");
    }
    function toggleSpanAll() {
        var blocks = getSelectedBlocks();
        if (!blocks.length) {
            OfficeApp.setStatus("Place the cursor in the paragraph(s) to span first", "error");
            return;
        }
        var on = !blocks[0].classList.contains("col-span-all");
        blocks.forEach(function (b) { b.classList.toggle("col-span-all", on); });
        afterEdit(true);
    }
    function layoutMenuItems() {
        return [
            {
                label: "Single column",
                checked: function () { return pageConf.columns === 1; },
                action: function () { setColumns(1); }
            },
            {
                label: "Two columns",
                checked: function () { return pageConf.columns === 2; },
                action: function () { setColumns(2); }
            },
            {
                label: "Three columns",
                checked: function () { return pageConf.columns === 3; },
                action: function () { setColumns(3); }
            },
            { sep: true },
            { label: "IEEE paper preset", icon: "graduation cap", action: applyIeeePreset },
            { sep: true },
            {
                label: "Span all columns",
                checked: function () {
                    var b = getSelectedBlocks();
                    return b.length > 0 && b[0].classList.contains("col-span-all");
                },
                action: toggleSpanAll
            }
        ];
    }

    function pageSetupDialog() {
        var $b = $("<div></div>");
        var $grid = $('<div class="ps-grid"></div>');
        var $size = $('<select class="ps-size"></select>');
        Object.keys(PAGE_SIZES).forEach(function (k) {
            var d = PAGE_SIZES[k];
            $size.append($("<option></option>").attr("value", k)
                .text(k + " (" + d.w + " × " + d.h + " mm)"));
        });
        $size.val(pageConf.size);
        var $ori = $('<select class="ps-ori"></select>')
            .append('<option value="portrait">Portrait</option>')
            .append('<option value="landscape">Landscape</option>');
        $ori.val(pageConf.orientation);
        $grid.append($("<div></div>").append("<label>Paper size</label>").append($size));
        $grid.append($("<div></div>").append("<label>Orientation</label>").append($ori));
        var m = pageConf.margins;
        [["top", "Top margin (mm)", m.top], ["bottom", "Bottom margin (mm)", m.bottom],
         ["left", "Left margin (mm)", m.left], ["right", "Right margin (mm)", m.right]].forEach(function (f) {
            var $in = $('<input type="number" min="0" max="80" step="1">')
                .addClass("ps-m-" + f[0]).val(f[2]);
            $grid.append($("<div></div>").append("<label>" + f[1] + "</label>").append($in));
        });
        var $cols = $('<select class="ps-cols"><option value="1">1 (single)</option><option value="2">2 (IEEE style)</option><option value="3">3</option></select>');
        $cols.val(String(pageConf.columns));
        $grid.append($("<div></div>").append("<label>Text columns</label>").append($cols));
        var $gap = $('<input type="number" min="2" max="30" step="1" class="ps-gap">').val(pageConf.colGap);
        $grid.append($("<div></div>").append("<label>Column gap (mm)</label>").append($gap));
        $b.append($grid);
        var $chk = $('<label class="ps-check"><input type="checkbox" class="ps-pn"> Print page numbers (bottom center, browser support permitting)</label>');
        $chk.find("input").prop("checked", pageConf.pageNumbers);
        $b.append($chk);
        OfficeApp.dialog({
            title: "Page setup",
            body: $b,
            buttons: [
                { label: "Cancel" },
                { label: "Apply", primary: true, action: function (close, $body) {
                    pageConf.size = $body.find(".ps-size").val();
                    pageConf.orientation = $body.find(".ps-ori").val();
                    pageConf.margins = {
                        top: clampMm($body.find(".ps-m-top").val()),
                        right: clampMm($body.find(".ps-m-right").val()),
                        bottom: clampMm($body.find(".ps-m-bottom").val()),
                        left: clampMm($body.find(".ps-m-left").val())
                    };
                    pageConf.columns = Math.min(3, Math.max(1, parseInt($body.find(".ps-cols").val(), 10) || 1));
                    pageConf.colGap = Math.min(30, Math.max(2, num($body.find(".ps-gap").val(), 8)));
                    pageConf.pageNumbers = $body.find(".ps-pn").prop("checked");
                    close();
                    applyPageSetup();
                    afterEdit(true);
                } }
            ]
        });
    }
    function clampMm(v) {
        return Math.min(80, Math.max(0, num(v, 20)));
    }

    /* ================= word / character count ================= */
    function scheduleCounts() {
        clearTimeout(countTimer);
        countTimer = setTimeout(updateCounts, 300);
    }
    function updateCounts() {
        var text = editor.innerText || "";
        var words = (text.match(/\S+/g) || []).length;
        var chars = text.replace(/\n/g, "").length;
        var pages = updatePageGuides();
        OfficeApp.updateStatusItem("wc",
            words + " word" + (words === 1 ? "" : "s") + " · " +
            chars + " character" + (chars === 1 ? "" : "s") + " · " +
            pages + " page" + (pages === 1 ? "" : "s"));
        updateSuggestStatus();
    }

    /* ================= review: comments ================= */
    /* Comments live in body.comments [{id, text, at, resolved}] and are
       anchored in the content as <span class="doc-cmt" data-cid="...">.
       Resolving/deleting unwraps the anchor; anchors whose text was
       edited away show as orphaned cards. */
    function genCmtId() {
        return "cm-" + Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
    }
    function cmtSpan(id) {
        return editor.querySelector('span.doc-cmt[data-cid="' + id + '"]');
    }
    function unwrapEl(el) {
        while (el.firstChild) el.parentNode.insertBefore(el.firstChild, el);
        el.parentNode.removeChild(el);
    }
    function commentDialog(existing) {
        restoreSel();
        var range = null;
        if (!existing) {
            var sel = window.getSelection();
            if (savedRange && !savedRange.collapsed && editor.contains(savedRange.commonAncestorContainer)) {
                range = savedRange.cloneRange();
            } else if (sel && sel.rangeCount && !sel.getRangeAt(0).collapsed &&
                editor.contains(sel.getRangeAt(0).commonAncestorContainer)) {
                range = sel.getRangeAt(0).cloneRange();
            }
            if (!range) {
                OfficeApp.setStatus("Select the text to comment on first", "error");
                return;
            }
        }
        var $b = $('<label>Comment</label>' +
            '<textarea id="docCmtText" rows="4" style="width:100%;resize:vertical;"></textarea>');
        if (existing) $b.filter("textarea").val(existing.text);
        OfficeApp.dialog({
            title: existing ? "Edit comment" : "Add comment",
            body: $b,
            buttons: [
                { label: "Cancel" },
                {
                    label: existing ? "Save" : "Comment", primary: true,
                    action: function (close, $bd) {
                        var text = String($bd.find("#docCmtText").val() || "").trim();
                        close();
                        if (!text) return;
                        if (existing) {
                            existing.text = text;
                        } else {
                            var id = genCmtId();
                            var span = document.createElement("span");
                            span.className = "doc-cmt";
                            span.setAttribute("data-cid", id);
                            try {
                                range.surroundContents(span);
                            } catch (e) {
                                // selection crosses element boundaries
                                span.appendChild(range.extractContents());
                                range.insertNode(span);
                            }
                            comments.push({ id: id, text: text, at: Date.now(), resolved: false });
                        }
                        afterEdit(true);
                        renderCommentsPanel();
                        showCommentsPanel(true);
                    }
                }
            ]
        });
        setTimeout(function () { $("#docCmtText").focus(); }, 50);
    }
    function commentById(id) {
        for (var i = 0; i < comments.length; i++) if (comments[i].id === id) return comments[i];
        return null;
    }
    function resolveComment(id, remove) {
        var span = cmtSpan(id);
        if (span) unwrapEl(span);
        if (remove) {
            comments = comments.filter(function (c) { return c.id !== id; });
        } else {
            var c = commentById(id);
            if (c) c.resolved = true;
        }
        editor.normalize();
        afterEdit(true);
        renderCommentsPanel();
    }
    function openComments() { return comments.filter(function (c) { return !c.resolved; }); }
    function showCommentsPanel(show) {
        $("#docCmtPanel").toggle(show);
        OfficeApp.setSetting("cmtPanel", show);
    }
    function commentsPanelVisible() { return $("#docCmtPanel").is(":visible"); }
    function renderCommentsPanel(activeId) {
        var $p = $("#docCmtPanel");
        if (!$p.length) return;
        var $list = $p.find(".doc-cmt-list").empty();
        var open = openComments();
        $p.find(".doc-cmt-count").text(open.length ? open.length : "");
        if (!open.length) {
            $list.append('<div class="doc-cmt-empty">No comments. Select some text and use ' +
                'Insert &gt; Comment (Ctrl+Alt+M).</div>');
            return;
        }
        open.forEach(function (c) {
            var span = cmtSpan(c.id);
            var quote = span ? span.textContent : "";
            if (quote.length > 60) quote = quote.substring(0, 60) + "…";
            var $card = $('<div class="doc-cmt-card' + (c.id === activeId ? " active" : "") + '"></div>');
            $card.append($('<div class="doc-cmt-quote"></div>')
                .text(quote || "(commented text was removed)"));
            $card.append($('<div class="doc-cmt-body"></div>').text(c.text));
            $card.append('<div class="doc-cmt-when">' +
                new Date(c.at).toLocaleString() + "</div>");
            var $acts = $('<div class="doc-cmt-actions"></div>');
            var act = function (icon, title, fn) {
                var $a = $('<button type="button" class="of-te-btn" title="' + title + '">' +
                    '<i class="' + icon + ' icon"></i></button>');
                $a.on("click", function (e) { e.stopPropagation(); fn(); });
                return $a;
            };
            $acts.append(act("check", "Resolve (remove the highlight)", function () { resolveComment(c.id, false); }));
            $acts.append(act("pencil alternate", "Edit comment", function () { commentDialog(c); renderCommentsPanel(c.id); }));
            $acts.append(act("trash alternate outline", "Delete comment", function () { resolveComment(c.id, true); }));
            $card.append($acts);
            $card.on("click", function () {
                var sp = cmtSpan(c.id);
                if (sp) {
                    sp.scrollIntoView({ block: "center", behavior: "smooth" });
                    $(".doc-cmt.flash").removeClass("flash");
                    sp.classList.add("flash");
                    setTimeout(function () { sp.classList.remove("flash"); }, 1600);
                }
                renderCommentsPanel(c.id);
            });
            $list.append($card);
        });
    }
    function buildCommentsPanel() {
        var $p = $('<div id="docCmtPanel" class="of-noprint">' +
            '<div class="doc-cmt-head"><i class="comments outline icon"></i> Comments ' +
            '<span class="doc-cmt-count"></span>' +
            '<button type="button" class="of-te-btn doc-cmt-close" title="Close panel">' +
            '<i class="close icon"></i></button></div>' +
            '<div class="doc-cmt-list"></div></div>');
        $p.find(".doc-cmt-close").on("click", function () { showCommentsPanel(false); });
        $("body").append($p);
        $p.hide();
    }

    /* ================= review: track changes (suggest mode) ================= */
    /* While "Suggest edits" is on, typing becomes <ins class="doc-ins"> and
       deleting wraps content in <del class="doc-del"> instead of removing
       it. Every suggestion can be accepted or rejected (context menu or
       Edit menu); foreign exports (docx/html/md/txt) behave as if all
       suggestions were accepted. Paragraph splits/merges are not tracked. */
    function tagOf(node, selector) {
        if (!node) return null;
        if (node.nodeType === 3) node = node.parentNode;
        return node && node.closest ? node.closest(selector) : null;
    }
    function suggestInsert(text) {
        if (!text) return;
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        var range = sel.getRangeAt(0);
        if (!range.collapsed) {
            suggestDeleteRange(range);
            sel = window.getSelection();
            range = sel.getRangeAt(0);
        }
        var tn = document.createTextNode(text);
        var insHost = tagOf(range.startContainer, "ins.doc-ins");
        var delHost = tagOf(range.startContainer, "del.doc-del");
        if (insHost && !delHost) {
            range.insertNode(tn);            // grow the existing suggestion
        } else {
            var ins = document.createElement("ins");
            ins.className = "doc-ins";
            ins.appendChild(tn);
            if (delHost) {
                // typing at a suggested deletion: the insertion goes after it
                delHost.parentNode.insertBefore(ins, delHost.nextSibling);
            } else {
                range.insertNode(ins);
            }
        }
        var r2 = document.createRange();
        r2.setStart(tn, tn.nodeValue.length);
        r2.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r2);
        afterEdit(false);
    }
    function suggestDeleteRange(range) {
        var texts = [];
        if (range.commonAncestorContainer.nodeType === 3) {
            texts = [range.commonAncestorContainer];
        } else {
            var walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT, null);
            var n;
            while ((n = walker.nextNode())) {
                if (n.nodeValue !== "" && range.intersectsNode(n)) texts.push(n);
            }
        }
        var caret = document.createRange();
        caret.setStart(range.startContainer, range.startOffset);
        caret.collapse(true);
        texts.forEach(function (tn) {
            var s = tn === range.startContainer ? range.startOffset : 0;
            var e2 = tn === range.endContainer ? range.endOffset : tn.nodeValue.length;
            if (e2 <= s) return;
            if (tagOf(tn, "del.doc-del")) return;          // already marked deleted
            var mid = tn;
            if (s > 0) mid = mid.splitText(s);
            if (e2 - s < mid.nodeValue.length) mid.splitText(e2 - s);
            if (tagOf(mid, "ins.doc-ins")) {
                // deleting our own suggestion: really remove it
                mid.parentNode.removeChild(mid);
                return;
            }
            var del = document.createElement("del");
            del.className = "doc-del";
            mid.parentNode.insertBefore(del, mid);
            del.appendChild(mid);
        });
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(caret);
    }
    function suggestDeleteCollapsed(forward) {
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount || !sel.modify) return;
        sel.modify("extend", forward ? "forward" : "backward", "character");
        if (!sel.rangeCount) return;
        var r = sel.getRangeAt(0);
        if (r.collapsed) return;
        var probe = forward ? r.endContainer : r.startContainer;
        if (tagOf(probe, "ins.doc-ins") && !tagOf(probe, "del.doc-del")) {
            // deleting inside our own insertion: real delete
            try { document.execCommand(forward ? "forwardDelete" : "delete"); } catch (e) { }
            return;
        }
        if (tagOf(probe, "del.doc-del")) {
            // already suggested deleted: just step over it
            if (forward) sel.collapse(r.endContainer, r.endOffset);
            else sel.collapse(r.startContainer, r.startOffset);
            return;
        }
        suggestDeleteRange(r);
    }
    function onEditorBeforeInput(e) {
        if (!suggesting || inHeaderFooter()) return;
        var t = e.inputType || "";
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount) return;
        if (!editor.contains(sel.getRangeAt(0).commonAncestorContainer)) return;
        if (t === "insertText") {
            // insertCompositionText is NOT handled: it is not cancelable, so
            // intercepting it would double-insert IME (e.g. CJK) input -
            // composed text stays untracked instead
            if (e.data === null || e.data === undefined) return;
            e.preventDefault();
            suggestInsert(e.data);
        } else if (t.indexOf("delete") === 0) {
            e.preventDefault();
            var r = sel.getRangeAt(0);
            if (!r.collapsed) suggestDeleteRange(r);
            else suggestDeleteCollapsed(t === "deleteContentForward" || t === "deleteWordForward");
            afterEdit(false);
        }
        // insertParagraph / formatting / drops stay untracked (limitation)
    }
    function allSuggestions() {
        return editor.querySelectorAll("ins.doc-ins, del.doc-del");
    }
    function resolveSuggestion(el, accept) {
        var isIns = el.tagName === "INS";
        if (isIns === accept) unwrapEl(el);    // keep the content
        else el.parentNode.removeChild(el);    // drop it
        editor.normalize();
        afterEdit(true);
    }
    function resolveAllSuggestions(accept) {
        var list = allSuggestions();
        if (!list.length) return;
        for (var i = 0; i < list.length; i++) {
            var el = list[i];
            if (el.tagName === "INS" === accept) unwrapEl(el);
            else if (el.parentNode) el.parentNode.removeChild(el);
        }
        editor.normalize();
        afterEdit(true);
        OfficeApp.setStatus((accept ? "Accepted " : "Rejected ") + list.length + " suggestion(s)");
    }
    function setSuggesting(on) {
        suggesting = !!on;
        OfficeApp.markDirty();
        updateSuggestStatus();
    }
    function updateSuggestStatus() {
        var pending = allSuggestions().length;
        var html = "";
        if (suggesting) {
            html = '<i class="pencil alternate icon"></i>Suggesting' +
                (pending ? " · " + pending + " pending" : "");
        } else if (pending) {
            html = pending + " suggestion(s) pending";
        }
        OfficeApp.updateStatusItem("suggest", html);
    }
    /* content with every suggestion accepted and comment anchors unwrapped -
       what foreign exports (docx/html/md/txt) should contain */
    function resolvedHtml() {
        var div = document.createElement("div");
        div.innerHTML = cleanedHtml();
        var list = div.querySelectorAll("ins.doc-ins, del.doc-del, span.doc-cmt");
        for (var i = 0; i < list.length; i++) {
            var el = list[i];
            if (el.tagName === "DEL") el.parentNode.removeChild(el);
            else unwrapEl(el);
        }
        div.normalize();
        return div.innerHTML;
    }

    /* ================= copy / cut of a selected image =================
       Image selection is app-level (selectImage), not a DOM range, so the
       browser's native copy has nothing to grab. Put the image on the
       system clipboard as HTML - handleEditorPaste's text/html branch
       (and other apps) take it from there. */
    function handleImageCopyCut(e, isCut) {
        if (!selectedImg) return;
        if (!e.clipboardData) return;
        var clone = selectedImg.cloneNode(false);
        clone.classList.remove("of-selimg");
        if (!clone.getAttribute("class")) clone.removeAttribute("class");
        // absolute URL so the image also resolves outside this page
        try { clone.src = selectedImg.src; } catch (err) { }
        canonicalCrop(clone);
        e.clipboardData.setData("text/html", clone.outerHTML);
        e.clipboardData.setData("text/plain", "");
        e.preventDefault();
        if (isCut) {
            var img = selectedImg;
            deselectImage();
            if (img.parentNode) img.parentNode.removeChild(img);
            afterEdit(true);
        } else {
            OfficeApp.setStatus("Image copied");
        }
    }

    /* ================= menu-driven clipboard =================
       Ctrl+X/C/V go through the native events; menu clicks have no event,
       so use the async clipboard API (image > html > plain text, mirroring
       handleEditorPaste, including suggest-mode wrapping). */
    function menuCutCopy(isCut) {
        if (selectedImg) {
            // image selection is app-level - write it as HTML ourselves
            var clone = selectedImg.cloneNode(false);
            clone.classList.remove("of-selimg");
            if (!clone.getAttribute("class")) clone.removeAttribute("class");
            try { clone.src = selectedImg.src; } catch (e) { }
            canonicalCrop(clone);
            OfficeClipboard.writeAsync({ html: clone.outerHTML, text: "" }).catch(function () { });
            if (isCut) {
                var img = selectedImg;
                deselectImage();
                if (img.parentNode) img.parentNode.removeChild(img);
                afterEdit(true);
            } else {
                OfficeApp.setStatus("Image copied");
            }
            return;
        }
        restoreSel();
        try { document.execCommand(isCut ? "cut" : "copy"); } catch (e) { }
        if (isCut) afterEdit(true);
    }
    // Home > Copy > Copy as plain text: the selected text without its formatting
    function copyPlainText() {
        restoreSel();
        var s = window.getSelection ? window.getSelection().toString() : "";
        if (!s) { OfficeApp.setStatus("Select some text to copy", "error"); return; }
        OfficeClipboard.writeAsync({ text: s }).then(function () {
            OfficeApp.setStatus("Copied as plain text");
        }, function () {
            OfficeApp.setStatus("Copy blocked by the browser - use Ctrl+C instead", "error");
        });
    }
    function pasteFromMenu(plainOnly) {
        var fallbackText = function () {
            if (navigator.clipboard && navigator.clipboard.readText) {
                navigator.clipboard.readText().then(function (t) {
                    if (!t) return;
                    restoreSel();
                    if (suggesting && !inHeaderFooter()) suggestInsert(t);
                    else { try { document.execCommand("insertText", false, t); } catch (e) { } }
                    afterEdit(true);
                }).catch(function () {
                    OfficeApp.setStatus("Paste blocked by the browser - use Ctrl+V instead", "error");
                });
            } else {
                OfficeApp.setStatus("Use Ctrl+V to paste here", "error");
            }
        };
        if (plainOnly || !(navigator.clipboard && navigator.clipboard.read)) {
            fallbackText();
            return;
        }
        navigator.clipboard.read().then(function (cbItems) {
            var img = null, htmlIt = null;
            cbItems.forEach(function (it) {
                it.types.forEach(function (ty) {
                    if (!img && ty.indexOf("image/") === 0) img = { it: it, ty: ty };
                    if (!htmlIt && ty === "text/html") htmlIt = it;
                });
            });
            if (img) {
                img.it.getType(img.ty).then(function (blob) {
                    OfficeApp.blobToSrc(blob, "pasted.png", function (src) {
                        restoreSel();
                        insertImage(src);
                    }, function (msg) { OfficeApp.toast(msg, "error"); });
                }).catch(fallbackText);
                return;
            }
            if (htmlIt) {
                htmlIt.getType("text/html").then(function (blob) {
                    return blob.text();
                }).then(function (html) {
                    var clean = sanitizeHtml(html, { keepClasses: false });
                    if (!clean) { fallbackText(); return; }
                    if (suggesting && !inHeaderFooter()) {
                        clean = '<ins class="doc-ins">' + clean + "</ins>";
                    }
                    restoreSel();
                    try { document.execCommand("insertHTML", false, clean); } catch (e) { }
                    afterEdit(true);
                    adoptPastedImages();
                }).catch(fallbackText);
                return;
            }
            fallbackText();
        }).catch(fallbackText);
    }

    /* Pictures pasted from another window link into that window's working
       copies, which go when it closes: make them this window's own. */
    function adoptPastedImages() {
        var imgs = editor.querySelectorAll("img");
        Array.prototype.forEach.call(imgs, function (img) {
            ["src", "data-export-src"].forEach(function (attr) {
                var v = img.getAttribute(attr);
                if (!v || !OfficePlatform.isForeignWorkingCopy(v)) return;
                OfficePlatform.adoptSrc(v, function (nv) {
                    if (nv === v || img.getAttribute(attr) !== v) return;
                    img.setAttribute(attr, nv);
                    OfficeApp.markDirty();
                });
            });
        });
    }

    /* ================= paste ================= */
    function handleEditorPaste(e) {
        var cd = e.clipboardData;
        if (!cd) return;   // let the browser do its default thing
        e.preventDefault();
        // 1. image from clipboard -> dataURL <img>
        var items = cd.items || [];
        for (var i = 0; i < items.length; i++) {
            if (items[i].kind === "file" && items[i].type.indexOf("image/") === 0) {
                var f = items[i].getAsFile();
                if (f) {
                    // small images inline; big ones upload to the workdir
                    OfficeApp.blobToSrc(f, f.name || "pasted.png", function (src) {
                        insertImage(src);
                    }, function (msg) {
                        OfficeApp.toast(msg, "error");
                    });
                    return;
                }
            }
        }
        // 2. HTML clipboard -> sanitized (scripts/styles/classes/ids stripped)
        var html = cd.getData("text/html");
        if (html) {
            var clean = sanitizeHtml(html, { keepClasses: false });
            if (clean) {
                if (suggesting && !inHeaderFooter()) {
                    // pasted content is a suggestion too
                    clean = '<ins class="doc-ins">' + clean + "</ins>";
                }
                try { document.execCommand("insertHTML", false, clean); } catch (err) { }
                afterEdit(true);
                adoptPastedImages();
                return;
            }
        }
        // 3. plain text (ignore another app's raw marker JSON - its rich
        //    text/html form was handled above)
        var t = cd.getData("text/plain");
        if (t && !(window.OfficeClipboard && OfficeClipboard.isMarker(t))) {
            if (suggesting && !inHeaderFooter()) {
                suggestInsert(t);
                afterEdit(true);
                return;
            }
            try { document.execCommand("insertText", false, t); } catch (err) { }
            afterEdit(true);
        }
    }

    /* ================= exporters ================= */
    function exportBaseName() {
        return OfficeApp.stripExt(OfficeApp.getFileName() || "document") || "document";
    }
    /* ================= PDF =================
       Drawn in the browser from the pages the editor shows (docs_pdf.js),
       so the export paginates exactly like the preview, carries real
       selectable text, embeds the shipped CJK faces, and needs no server -
       it works in the standalone web edition too.

       The page is held only while it is measured, in its export state:
       100% zoom (a zoomed layout rounds borders to different pixels), no
       selection chrome, and review marks shown as resolved - suggestions
       accepted, comment highlights off - which is what the other exports
       write too. Everything after that (fonts, pictures, compression) runs
       from the measured snapshot in a Web Worker, and the document can be
       edited meanwhile without changing the file that comes out. */
    function canExportPdf() {
        return typeof PDFLib !== "undefined" && !!window.DocsPdf;
    }
    /* the PDF's outline (bookmarks): every heading the table of contents
       would list at all six levels, whether or not the document has one,
       and where it sits in #page */
    function pdfOutline() {
        return tocEntries([1, 2, 3, 4, 5, 6]).map(function (e) {
            return { title: e.text, level: e.level, y: offsetTopInPage(e.el) };
        });
    }
    function renderPdf(onProgress) {
        var prevZoom = 100;
        var relaid = false;
        var geo = pageGeometry();
        return DocsPdf.build({
            pageEl: pageEl,
            pages: function () { return lastPages; },
            sheetW: geo.sheetW, sheetH: geo.sheetH,
            title: exportBaseName(),
            outline: pdfOutline,
            onProgress: onProgress,
            enter: function () {
                clearFindHits();
                deselectImage();
                prevZoom = OfficeApp.getZoom() || 100;
                if (prevZoom !== 100) OfficeApp.setZoom(100);
                document.body.classList.add("doc-exporting");
                // hiding pending deletions changes the text flow; everything
                // else the export state does is paint only
                if (prevZoom !== 100 || editor.querySelector("del.doc-del")) {
                    updatePageGuides();
                    relaid = true;
                }
            },
            leave: function () {
                document.body.classList.remove("doc-exporting");
                if (prevZoom !== 100) OfficeApp.setZoom(prevZoom);
                if (relaid) updatePageGuides();
            }
        });
    }
    // how far along an export is, in words and as a fraction
    function pdfProgressText(done, total, stage) {
        if (stage === "measure") return { f: 0.02, msg: "Reading the pages..." };
        if (stage === "prepare") return { f: 0.06, msg: "Preparing fonts and pictures..." };
        if (stage === "save") return { f: 0.95, msg: "Writing the file..." };
        return {
            f: 0.1 + 0.85 * (total ? done / total : 0),
            msg: "Exporting " + done + " / " + total + (total === 1 ? " page" : " pages")
        };
    }
    /* savePdfTo renders and writes the bytes; shared by File > Export and by
       the .pdf entry in SAVE_FORMATS. prog is an optional progress panel. */
    function savePdfTo(fp, done, fail, prog) {
        if (!canExportPdf()) { fail("the PDF library failed to load"); return; }
        renderPdf(function (n, total, stage) {
            var p = pdfProgressText(n, total, stage);
            if (prog) prog.set(p.f * 100, 100, p.msg);
            else OfficeApp.setStatus("PDF: " + p.msg);
        }).then(function (bytes) {
            if (prog) prog.message("Writing " + OfficeApp.basename(fp) + "...");
            OfficePlatform.writeBytes(fp, bytes, done, fail);
        }).catch(function (err) {
            fail(err && err.message ? err.message : "render error");
        });
    }
    function exportPdf() {
        if (!canExportPdf()) {
            OfficeApp.toast("The PDF library failed to load", "error");
            return;
        }
        OfficePlatform.pickSave({ defaultName: exportBaseName() + ".pdf", ext: ".pdf", memoryKey: "export" }, function (file) {
            var fp = file.filepath;
            // the export does not hold the document: a panel in the corner
            // reports it while editing goes on
            var prog = OfficeApp.showProgress({ title: "Exporting PDF", anchor: "#workspace" });
            prog.set(0, 100, "Reading the pages...");
            savePdfTo(fp, function () {
                prog.close();
                OfficeApp.setStatus("Exported " + OfficeApp.basename(fp));
                OfficeApp.toast("Exported " + OfficeApp.basename(fp));
            }, function (msg) {
                prog.close();
                OfficeApp.toast("Export failed: " + msg, "error");
            }, prog);
        });
    }
    var EXPORT_CSS =
        "body{font-family:Arial,Helvetica,sans-serif;font-size:11pt;line-height:1.5;" +
        "color:#1f2328;max-width:820px;margin:24px auto;padding:0 18px;}" +
        "h1{font-size:20pt;}h2{font-size:16pt;}h3{font-size:13pt;}h4{font-size:11pt;font-style:italic;}" +
        ".doc-title{font-size:26pt;font-weight:400;}" +
        "a{color:#1a58c2;}" +
        "table{border-collapse:collapse;width:100%;}td,th{border:1px solid #b9bec7;padding:4px 8px;vertical-align:top;}" +
        "pre{background:#f1f3f4;border:1px solid #e2e5e9;border-radius:6px;padding:10px 12px;" +
        "font-family:Consolas,'Courier New',monospace;font-size:10pt;overflow-x:auto;white-space:pre-wrap;}" +
        "blockquote{border-left:3px solid #c3c7cc;margin-left:0;padding-left:12px;color:#5f6368;}" +
        "img{max-width:100%;height:auto;}" +
        "hr{border:none;border-top:1px solid #c9cdd3;}" +
        "ul.of-checklist{list-style:none;padding-left:1.4em;}" +
        "ul.of-checklist li::before{content:\"\\2610  \";}" +
        "ul.of-checklist li.checked::before{content:\"\\2611  \";}" +
        "ul.of-checklist li.checked{text-decoration:line-through;color:#888;}" +
        ".hf{color:#777;font-size:9pt;margin:10px 0;}";
    /* The three text renderings, written by their saveFormats entries: a
       copy from File > Export, and the file a document opened from .html /
       .txt / .md is saved back into. */
    function buildHTML() {
        var body = currentBody();
        var title = exportBaseName();
        var out = "<!DOCTYPE html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n" +
            "<title>" + esc(title) + "</title>\n<style>" + EXPORT_CSS + "</style>\n</head>\n<body>\n";
        // a web page has no pages to repeat them on: one copy top and bottom,
        // and nothing at all when the header/footer are turned off
        var hf = body.hfMode !== "none";
        if (hf && body.header) out += '<div class="hf">' + esc(body.header) + "</div>\n";
        out += resolvedHtml() + "\n";
        if (hf && body.footer) out += '<div class="hf">' + esc(body.footer) + "</div>\n";
        out += "</body>\n</html>\n";
        return out;
    }
    function buildText() {
        var div = document.createElement("div");
        div.innerHTML = resolvedHtml();
        return div.innerText || "";
    }
    function buildMarkdown() {
        var div = document.createElement("div");
        div.innerHTML = resolvedHtml();
        return htmlToMarkdown(div).replace(/\n{3,}/g, "\n\n").trim() + "\n";
    }

    /* --- basic HTML -> Markdown conversion (hand-written, MVP scope) --- */
    function htmlToMarkdown(rootEl) {
        function wrapMark(t, mark) {
            var m = t.match(/^(\s*)([\s\S]*?)(\s*)$/);
            if (!m || !m[2]) return "";
            return m[1] + mark + m[2] + mark + m[3];
        }
        function inline(node) {
            var out = "";
            var kids = node.childNodes;
            for (var i = 0; i < kids.length; i++) {
                var k = kids[i];
                if (k.nodeType === 3) { out += k.nodeValue.replace(/[ \t\r\n]+/g, " "); continue; }
                if (k.nodeType !== 1) continue;
                var tag = k.tagName;
                if (tag === "BR") { out += "  \n"; continue; }
                if (tag === "IMG") {
                    out += "![" + (k.getAttribute("alt") || "") + "](" + (k.getAttribute("src") || "") + ")";
                    continue;
                }
                var inner = inline(k);
                switch (tag) {
                    case "B": case "STRONG": out += wrapMark(inner, "**"); break;
                    case "I": case "EM": out += wrapMark(inner, "*"); break;
                    case "S": case "DEL": case "STRIKE": out += wrapMark(inner, "~~"); break;
                    case "CODE": out += inner.trim() ? "`" + inner.trim() + "`" : ""; break;
                    case "A":
                        out += "[" + (inner.trim() || k.getAttribute("href") || "") +
                            "](" + (k.getAttribute("href") || "") + ")";
                        break;
                    case "UL": case "OL": case "TABLE": case "PRE":
                    case "BLOCKQUOTE": case "P": case "DIV":
                        out += "\n" + block(k, "");
                        break;
                    default: out += inner;
                }
            }
            return out;
        }
        function list(el, indent) {
            var out = "";
            var isOl = el.tagName === "OL";
            var isCheck = el.classList.contains("of-checklist");
            var n = 0;
            for (var i = 0; i < el.children.length; i++) {
                var li = el.children[i];
                if (li.tagName !== "LI") continue;
                n++;
                var marker = isOl ? (n + ". ")
                    : (isCheck ? (li.classList.contains("checked") ? "- [x] " : "- [ ] ") : "- ");
                var liClone = li.cloneNode(true);
                var nested = liClone.querySelectorAll("ul,ol");
                for (var j = nested.length - 1; j >= 0; j--) {
                    if (nested[j].parentNode) nested[j].parentNode.removeChild(nested[j]);
                }
                out += indent + marker + inline(liClone).trim() + "\n";
                for (j = 0; j < li.children.length; j++) {
                    var c = li.children[j];
                    if (c.tagName === "UL" || c.tagName === "OL") out += list(c, indent + "    ");
                }
            }
            return out;
        }
        function mdTable(el) {
            if (!el.rows || !el.rows.length) return "";
            var out = "";
            for (var i = 0; i < el.rows.length; i++) {
                var cells = el.rows[i].cells;
                var line = "|";
                for (var j = 0; j < cells.length; j++) {
                    line += " " + inline(cells[j]).trim().replace(/\|/g, "\\|") + " |";
                }
                out += line + "\n";
                if (i === 0) {
                    var sepLine = "|";
                    for (j = 0; j < cells.length; j++) sepLine += " --- |";
                    out += sepLine + "\n";
                }
            }
            return out;
        }
        function block(node, indent) {
            var out = "";
            var kids = node.childNodes;
            for (var i = 0; i < kids.length; i++) {
                var k = kids[i];
                if (k.nodeType === 3) {
                    var raw = k.nodeValue.trim();
                    if (raw) out += raw + "\n\n";
                    continue;
                }
                if (k.nodeType !== 1) continue;
                var tag = k.tagName;
                if (/^H[1-6]$/.test(tag)) {
                    var lvl = k.classList.contains("doc-title") ? 1 : parseInt(tag.substring(1), 10);
                    out += new Array(lvl + 1).join("#") + " " + inline(k).trim() + "\n\n";
                } else if (tag === "UL" || tag === "OL") {
                    out += list(k, indent) + "\n";
                } else if (tag === "BLOCKQUOTE") {
                    var q = block(k, "").trim().split("\n").map(function (l) { return "> " + l; }).join("\n");
                    out += q + "\n\n";
                } else if (tag === "PRE") {
                    out += "```\n" + k.textContent.replace(/\n$/, "") + "\n```\n\n";
                } else if (tag === "HR") {
                    out += "---\n\n";
                } else if (tag === "TABLE") {
                    out += mdTable(k) + "\n";
                } else if (tag === "P" || tag === "DIV") {
                    if (tag === "DIV" && k.querySelector("ul,ol,table,pre,blockquote,h1,h2,h3,h4,p,div,hr")) {
                        out += block(k, indent);
                    } else {
                        var t = inline(k).trim();
                        if (t) out += t + "\n\n";
                    }
                } else {
                    var t2 = inline(k).trim();
                    if (t2) out += t2 + "\n\n";
                }
            }
            return out;
        }
        return block(rootEl, "");
    }

    /* ================= importers ================= */
    function setImportedContent(html) {
        pageConf = defaultPageConf();
        loadBody({ html: html, page: pageConf, header: "", footer: "", pageNumbers: false });
        undo.reset(snapshot());
    }
    function importTxt(text) {
        var paras = String(text).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split(/\n{2,}/);
        var html = paras.map(function (p) {
            return "<p>" + (p.trim() ? esc(p).replace(/\n/g, "<br>") : "<br>") + "</p>";
        }).join("");
        setImportedContent(html);
    }
    function importMd(text) {
        var html = "";
        try {
            if (typeof marked !== "undefined") {
                html = (typeof marked.parse === "function") ? marked.parse(text) : marked(text);
            }
        } catch (e) { html = ""; }
        if (!html) {
            importTxt(text);
            return;
        }
        // Markdown says nothing about how a table looks: give it the lines a
        // table made here has
        setImportedContent(sanitizeHtml(html, { keepClasses: false }).replace(/<table>/g, '<table class="of-table">'));
    }
    function importHtml(text) {
        setImportedContent(sanitizeHtml(text, { keepClasses: false }));
    }

    /* ================= ODT import / export =================
       The document's own format, .docx, is opened and saved by the framework
       (OfficePlatform.documentLoad / documentSave). OpenDocument goes
       through the same Go converters either way: the office AGI library in
       ArozOS, the WebAssembly build of it (src/wasm/office) in the
       standalone web edition. One descriptor names both, and OfficePlatform
       picks. */
    var CONVERT_BACKEND = "Office/docs/backend/convert.agi";
    var CONVERT = {
        "import-odf": { agi: CONVERT_BACKEND, action: "import-odf", wasm: "odtToDocument" },
        "export-odf": { agi: CONVERT_BACKEND, action: "export-odf", wasm: "documentToOdt" }
    };

    function importDocFile(fp, fn, action) {
        OfficeApp.showBusy("Importing " + fn + "...");
        OfficePlatform.convertIn(CONVERT[action], fp, function (body) {
            OfficeApp.hideBusy();
            var b = body;
            if (typeof b === "string") {
                try { b = JSON.parse(b); } catch (e) { b = null; }
            }
            if (!b || typeof b.html !== "string") {
                OfficeApp.toast("Import failed: unexpected response", "error");
                return;
            }
            OfficeApp.splashStep("Laying out the pages...", function () {
                loadBody(b);
                undo.reset(snapshot());
                // the framework kept us attached to the source file, so Save
                // writes straight back to it in its own format
                OfficeApp.setStatus("Opened " + fn);
                OfficeApp.documentLoaded();
            });
        }, function (msg) {
            OfficeApp.hideBusy();
            OfficeApp.toast("Import failed: " + msg, "error");
        });
    }
    function importOdt(fp, fn) { importDocFile(fp, fn, "import-odf"); }

    /* ================= PDF import =================
       File > Import > PDF (cfg.importFormats): docs_pdfimport.js rebuilds
       the PDF as an editable document - text, lists, tables, pictures -
       entirely in the browser (common/pdfread.js over pdf.js), so it works
       in both hosts. The framework makes the result a new document named
       after the PDF: Save asks where to put the .docx and never touches the
       PDF. Pictures go to this window's working copies like any dropped in
       (OfficePlatform.blobToSrc). */
    function importPdf(fp, fn, done, fail, progress) {
        if (!window.DocsPdfImport || !window.OfficePdfRead) { fail("the PDF reader is not available"); return; }
        OfficePlatform.readBytes(fp, function (bytes) {
            DocsPdfImport.convert(bytes, {
                name: fn,
                storeImage: function (blob, name) {
                    return new Promise(function (resolve) {
                        OfficePlatform.blobToSrc(blob, name, resolve, function () { resolve(null); });
                    });
                },
                progress: function (msg) { progress(msg + "..."); },
                password: function (retry, cb) { askPdfPassword(fn, retry, cb, progress); }
            }).then(function (body) { done(body); }, function (err) {
                fail((err && err.message) || String(err));
            });
        }, function (msg) { fail("could not read the file (" + msg + ")"); });
    }
    function askPdfPassword(fn, retry, cb, progress) {
        OfficeApp.hideBusy();
        var $b = $('<div><p></p><input type="password" class="of-prompt-input" autocomplete="off"></div>');
        $b.find("p").text(retry ? "That password did not open " + fn + ". Try again:" :
            fn + " is protected with a password:");
        var answered = false;
        var answer = function (v) {
            if (answered) return;
            answered = true;
            if (v !== null) progress("Opening " + fn + "...");
            cb(v);
        };
        var d = OfficeApp.dialog({
            title: "Password required", body: $b,
            onDismiss: function () { answer(null); },
            buttons: [
                { label: "Cancel", action: function (close) { close(); answer(null); } },
                {
                    label: "Open", primary: true, action: function (close, $body) {
                        var v = $body.find("input").val();
                        close();
                        answer(v);
                    }
                }
            ]
        });
        var $in = d.body.find("input");
        $in.trigger("focus");
        $in.on("keydown", function (e) {
            if (e.key === "Enter") { var v = $in.val(); d.close(); answer(v); }
        });
    }

    /* ================= pictures Word cannot hold =================
       Word and the OpenDocument writers embed PNG, JPEG and GIF. A picture
       in anything else (an SVG chart pasted from Sheets or Slides, WebP,
       BMP) is rendered to PNG at 2x its display size before saving, and the
       PNG rides along in data-export-src - the writers prefer it, the
       editor keeps showing the original.

       Pictures are otherwise left alone: a storage picture stays a
       media?file= link and the server reads it, so a save never downloads
       and re-uploads them. The PNG renders are kept for the session and, in
       ArozOS, uploaded once (OfficePlatform.cacheBlob), so an unchanged
       chart costs nothing on the next save. */
    var exportPngCache = {};   // src + "|" + width -> PNG src
    function needsPngForExport(src) {
        if (/^data:image\/(svg|webp|bmp)/i.test(src)) return true;
        var path = String(src).split("#")[0];
        try { path = decodeURIComponent(path); } catch (e) { }
        return /\.(svg|webp|bmp)(\?|&|$)/i.test(path);
    }
    function rasterizeToPngSrc(src, w) {
        var key = src + "|" + w;
        if (exportPngCache[key]) return Promise.resolve(exportPngCache[key]);
        return new Promise(function (resolve) {
            var probe = new Image();
            probe.onload = function () {
                var cw = w || probe.naturalWidth || 400;
                var ch = cw * (probe.naturalHeight || 300) / (probe.naturalWidth || 400);
                var cv = document.createElement("canvas");
                cv.width = Math.max(1, Math.round(cw * 2));
                cv.height = Math.max(1, Math.round(ch * 2));
                var ctx = cv.getContext("2d");
                ctx.fillStyle = "#ffffff";
                ctx.fillRect(0, 0, cv.width, cv.height);
                try {
                    ctx.drawImage(probe, 0, 0, cv.width, cv.height);
                } catch (e) { resolve(null); return; }
                cv.toBlob(function (blob) {
                    if (!blob) { resolve(null); return; }
                    OfficePlatform.cacheBlob(blob, "picture.png", function (out) {
                        exportPngCache[key] = { src: out, w: cw, h: ch };
                        resolve(exportPngCache[key]);
                    }, function () { resolve(null); });
                }, "image/png");
            };
            probe.onerror = function () { resolve(null); };
            probe.src = src;
        });
    }
    // an img's display width in CSS px, from its style or width attribute
    function imgDisplayWidth(im) {
        var w = parseFloat((im.getAttribute("style") || "").replace(/^(?:.*;)?\s*width:\s*([\d.]+)px.*$/, "$1"));
        if (!(w > 0)) w = parseInt(im.getAttribute("width"), 10);
        return w > 0 ? w : 0;
    }
    /* html -> Promise(html) with data-export-src on every picture that needs
       one, and a stale one dropped from a picture that no longer does */
    function withExportPictures(html) {
        if (!html || html.indexOf("<img") < 0) return Promise.resolve(html);
        var div = document.createElement("div");
        div.innerHTML = html;
        var jobs = Array.prototype.slice.call(div.querySelectorAll("img")).map(function (im) {
            var src = im.getAttribute("src") || "";
            if (!needsPngForExport(src)) {
                im.removeAttribute("data-export-src");
                return null;
            }
            var w = imgDisplayWidth(im);
            var sized = w > 0 || /(^|;)\s*width\s*:/i.test(im.getAttribute("style") || "");
            return rasterizeToPngSrc(src, w).then(function (png) {
                if (!png) { im.removeAttribute("data-export-src"); return; }
                im.setAttribute("data-export-src", png.src);
                // the PNG is drawn at 2x: without a stated size the writer
                // would take its pixels for the picture's size
                if (!sized) {
                    im.setAttribute("width", String(Math.round(png.w)));
                    im.setAttribute("height", String(Math.round(png.h)));
                }
            });
        });
        return Promise.all(jobs).then(function () { return div.innerHTML; });
    }
    // the ODF writer reads src itself: swap the PNG in
    function exportSrcAsSrc(html) {
        if (!html || html.indexOf("data-export-src") < 0) return html;
        var div = document.createElement("div");
        div.innerHTML = html;
        var imgs = div.querySelectorAll("img[data-export-src]");
        for (var i = 0; i < imgs.length; i++) {
            imgs[i].setAttribute("src", imgs[i].getAttribute("data-export-src"));
            imgs[i].removeAttribute("data-export-src");
        }
        return div.innerHTML;
    }
    // what the framework calls before writing the .docx: body is its own copy
    function prepareNative(body) {
        var parts = ["html", "headerHtml", "footerHtml"];
        var jobs = parts.map(function (k) {
            if (typeof body[k] !== "string") return null;
            return withExportPictures(body[k]).then(function (h) { body[k] = h; });
        });
        (body.footnotes || []).forEach(function (fn) {
            jobs.push(withExportPictures(fn.html).then(function (h) { fn.html = h; }));
        });
        return Promise.all(jobs);
    }
    /* a body for the ODF writer: suggestions applied, comment anchors
       unwrapped (ODF does not get review markup), pictures as PNG */
    function odfBody() {
        var b = currentBody();
        b.html = resolvedHtml();
        return prepareNative(b).then(function () {
            ["html", "headerHtml", "footerHtml"].forEach(function (k) {
                if (typeof b[k] === "string") b[k] = exportSrcAsSrc(b[k]);
            });
            (b.footnotes || []).forEach(function (fn) { fn.html = exportSrcAsSrc(fn.html); });
            return b;
        });
    }
    /* ================= saving back into a foreign format =================
       A document opened from .odt / .html / .md / .txt goes on living in
       that file: the framework keeps filepath/filename pointing at it and
       Ctrl+S comes back here instead of forcing a Save As to .docx. These
       are the same renderings the Export menu produces, reporting through
       the framework's save callbacks rather than a toast of their own. */
    function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
    function saveOdt(fp, done, fail) {
        odfBody().then(function (b) {
            OfficePlatform.convertOut(CONVERT["export-odf"], fp, JSON.stringify(b),
                function () { done(); }, fail);
        }).catch(function (err) {
            fail((err && err.message) ? err.message : "could not prepare the document");
        });
    }
    function saveTextFile(build, fp, done, fail) {
        var content;
        try { content = build(); }
        catch (e) { fail(e.message || "could not render the document"); return; }
        OfficeApp.vfsSave(fp, content, done, fail);
    }
    /*
        Comments and pending suggestions live in the .docx as Word's own
        comments and tracked changes; every other writer is fed
        resolvedHtml(), which unwraps the comment anchors, keeps insertions
        and drops deletions. That is a change to the text itself, so it is a
        veto rather than a quiet loss. Formatting a format merely renders
        differently is deliberately not listed - it would fire on nearly
        every save.
    */
    function reviewUnsupported() {
        var out = [];
        var c = (comments || []).length;
        if (c) out.push(plural(c, "comment", "comments"));
        var s = allSuggestions().length;
        if (s) {
            out.push(plural(s, "pending suggestion", "pending suggestions") +
                " - insertions would be accepted and deletions applied");
        }
        return out;
    }
    // .txt holds no pictures and no table structure at all
    function textUnsupported() {
        var out = reviewUnsupported();
        var imgs = editor.querySelectorAll("img").length;
        if (imgs) out.push(plural(imgs, "image", "images"));
        var tables = editor.querySelectorAll("table").length;
        if (tables) {
            out.push(plural(tables, "table", "tables") +
                " - only " + (tables === 1 ? "its" : "their") + " text would be kept");
        }
        return out;
    }
    /*
        The formats Docs writes besides .docx, and the ones a document opened
        from one of them is saved back into. needsConvert marks the writers
        that go through the Office format converters and needsBackend the
        ones that need a server outright (the real-text PDF renderer);
        OfficeApp drops whichever the running host cannot do, leaving the
        three text renderings - built right here in the browser - always
        available. PDF is oneWay: it is a rendering, so writing one leaves
        the document on its own file. File > Save as offers only .odt: the
        text renderings are exportOnly, written from File > Export
        (OfficeApp.exportFormat), and still the format a document opened
        from one of them is saved back into.
    */
    var SAVE_FORMATS = [
        {
            ext: ".odt", label: "OpenDocument text (.odt)", icon: "file alternate outline",
            needsConvert: true, noAutosave: true,
            unsupported: reviewUnsupported,
            save: function (fp, fn, done, fail) { saveOdt(fp, done, fail); }
        },
        {
            ext: ".pdf", label: "PDF document (.pdf)", icon: "file pdf outline",
            oneWay: true,
            save: function (fp, fn, done, fail) { savePdfTo(fp, done, fail); }
        },
        {
            ext: ".html", label: "Web page (.html)", icon: "file code outline",
            exportOnly: true,
            unsupported: reviewUnsupported,
            save: function (fp, fn, done, fail) { saveTextFile(buildHTML, fp, done, fail); }
        },
        {
            // the same writer under the other extension a web page may carry:
            // save-back only, so Save as does not offer it twice
            ext: ".htm", label: "Web page (.htm)", icon: "file code outline",
            hidden: true,
            unsupported: reviewUnsupported,
            save: function (fp, fn, done, fail) { saveTextFile(buildHTML, fp, done, fail); }
        },
        {
            ext: ".md", label: "Markdown (.md)", icon: "file alternate outline",
            exportOnly: true,
            unsupported: reviewUnsupported,
            save: function (fp, fn, done, fail) { saveTextFile(buildMarkdown, fp, done, fail); }
        },
        {
            ext: ".txt", label: "Plain text (.txt)", icon: "file outline",
            exportOnly: true,
            unsupported: textUnsupported,
            save: function (fp, fn, done, fail) { saveTextFile(buildText, fp, done, fail); }
        }
    ];

    /* ================= floating selection format bar ================= */
    /* PowerPoint-style mini toolbar (shared OfficeTextEditBar) floating
       above the current text selection inside the editor. */
    function initSelectionBar() {
        if (!window.OfficeTextEditBar) return;
        var barTimer = null;
        function selRect() {
            var sel = window.getSelection();
            if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
            // a selected picture is not text: right-clicking one makes the
            // browser select the <img> node, which must not bring the bar up
            if (selectedImg && editor.contains(selectedImg)) return null;
            var range = sel.getRangeAt(0);
            if (!editor.contains(range.commonAncestorContainer)) return null;
            if (!/\S/.test(range.toString())) return null;
            var r = range.getBoundingClientRect();
            if (!r || (r.width === 0 && r.height === 0)) return null;
            return r;
        }
        function currentSelFontPx() {
            var n = window.getSelection().anchorNode;
            if (n && n.nodeType === 3) n = n.parentNode;
            if (!n || !editor.contains(n)) return 15;
            var fs = parseFloat(getComputedStyle(n).fontSize);
            return isNaN(fs) ? 15 : Math.round(fs);
        }
        document.addEventListener("selectionchange", function () {
            clearTimeout(barTimer);
            barTimer = setTimeout(function () {
                if ($(".of-dialog-overlay").length) return;
                var r = selRect();
                if (r) {
                    // text commands only: the table ones are on the
                    // right-click menu, as in Word and Google Docs
                    if (!OfficeTextEditBar.isVisible()) {
                        OfficeTextEditBar.show({
                            anchor: editor,
                            getRect: selRect,
                            fontSize: currentSelFontPx(),
                            onFontSize: function (px) { applyFontSize(Math.round(px * 0.75)); }
                        });
                    }
                } else if (OfficeTextEditBar.isVisible() &&
                    !OfficeTextEditBar.contains(document.activeElement)) {
                    OfficeTextEditBar.hide();
                }
            }, 180);
        });
        // keep the bar glued to the text when the document scrolls
        workspaceEl.addEventListener("scroll", function () {
            if (OfficeTextEditBar.isVisible()) OfficeTextEditBar.reposition();
        });
    }

    /* ================= table column / row resizing ================= */
    /* Drag a cell's right border to resize its column (Word-style: the
       neighbour column compensates; the table's outer edge grows the
       table). Drag a bottom border to change the row height. */
    var tblDrag = null;
    function zoomFactor() { return (OfficeApp.getZoom() || 100) / 100; }
    function tableBorderHit(e) {
        if (inHeaderFooter()) return null;
        var cell = e.target.closest ? e.target.closest("td,th") : null;
        if (!cell || !editor.contains(cell)) return null;
        var r = cell.getBoundingClientRect();
        var HOT = 5;
        if (e.clientX >= r.right - HOT && e.clientX <= r.right + HOT) return { cell: cell, type: "col" };
        if (e.clientY >= r.bottom - HOT && e.clientY <= r.bottom + HOT) return { cell: cell, type: "row" };
        return null;
    }
    function cellColIndex(cell) {
        var i = 0;
        var n = cell;
        while (n.previousElementSibling) { n = n.previousElementSibling; i++; }
        return i;
    }
    /* give the table an explicit colgroup in px so column widths stick */
    function ensureColgroup(table) {
        var firstRow = table.rows.length ? table.rows[0] : null;
        if (!firstRow) return null;
        var info = readCols(table);
        if (info) {
            // the drag works in px: an imported table's pt, or a share of
            // the table, becomes px first, or the column jumps
            var f = info.unit === "pt" ? 96 / 72 : info.unit === "%" ? table.offsetWidth / sumOf(info.w) : 1;
            info.unit = "px";
            writeCols(info, info.w.map(function (v) { return v * f; }));
            if (f !== 1) {
                table.style.tableLayout = "fixed";
                table.style.width = Math.round(sumOf(info.w) * f) + "px";
            }
            return info.cg;
        }
        var cg = document.createElement("colgroup");
        for (var i = 0; i < firstRow.cells.length; i++) {
            var col = document.createElement("col");
            col.style.width = firstRow.cells[i].offsetWidth + "px";
            cg.appendChild(col);
        }
        table.insertBefore(cg, table.firstChild);
        table.style.tableLayout = "fixed";
        table.style.width = table.offsetWidth + "px";
        return cg;
    }
    function onTblPointerMove(e) {
        if (tblDrag) {
            var z = zoomFactor();
            if (tblDrag.type === "col") {
                var dx = (e.clientX - tblDrag.startX) / z;
                var cols = tblDrag.cg.children;
                var i = tblDrag.idx;
                if (i < cols.length - 1) {
                    // inner border: this column grows, the neighbour shrinks
                    var wA = Math.max(24, tblDrag.wA + dx);
                    var give = wA - tblDrag.wA;
                    var wB = Math.max(24, tblDrag.wB - give);
                    cols[i].style.width = Math.round(tblDrag.wA + tblDrag.wB - wB) + "px";
                    cols[i + 1].style.width = Math.round(wB) + "px";
                } else {
                    // outer border: the whole table grows/shrinks
                    var w = Math.max(24, tblDrag.wA + dx);
                    cols[i].style.width = Math.round(w) + "px";
                    tblDrag.table.style.width = Math.round(tblDrag.tw + (w - tblDrag.wA)) + "px";
                }
            } else {
                var dy = (e.clientY - tblDrag.startY) / z;
                tblDrag.row.style.height = Math.max(18, Math.round(tblDrag.h + dy)) + "px";
            }
            e.preventDefault();
            return;
        }
        var hit = tableBorderHit(e);
        editor.style.cursor = hit ? (hit.type === "col" ? "col-resize" : "row-resize") : "";
    }
    function onTblPointerDown(e) {
        var hit = tableBorderHit(e);
        if (!hit) return;
        var table = hit.cell.closest("table");
        if (!table) return;
        e.preventDefault();   // keep the caret where it is
        if (hit.type === "col") {
            var cg = ensureColgroup(table);
            if (!cg) return;
            var idx = cellColIndex(hit.cell);
            if (idx >= cg.children.length) idx = cg.children.length - 1;
            tblDrag = {
                type: "col", table: table, cg: cg, idx: idx,
                startX: e.clientX,
                wA: parseFloat(cg.children[idx].style.width) || hit.cell.offsetWidth,
                wB: (idx < cg.children.length - 1)
                    ? (parseFloat(cg.children[idx + 1].style.width) || 0)
                    : 0,
                tw: table.offsetWidth
            };
        } else {
            var row = hit.cell.parentElement;
            tblDrag = { type: "row", row: row, startY: e.clientY, h: row.offsetHeight };
        }
        document.addEventListener("pointermove", onTblPointerMove);
        document.addEventListener("pointerup", onTblPointerUp);
        document.body.style.userSelect = "none";
    }
    function onTblPointerUp() {
        document.removeEventListener("pointermove", onTblPointerMove);
        document.removeEventListener("pointerup", onTblPointerUp);
        document.body.style.userSelect = "";
        if (tblDrag) {
            if (tblDrag.type === "col") settlePictures(tblDrag.table);
            tblDrag = null;
            afterEdit(true);
        }
    }
    function initTableResize() {
        editor.addEventListener("pointermove", onTblPointerMove);
        editor.addEventListener("pointerdown", onTblPointerDown);
    }

    /* ================= editor events ================= */
    // keys that change the text: Backspace/Delete at the caret, and anything
    // typed, cut or pasted over a selection
    function editsAcrossPages(e) {
        if (e.key === "Backspace" || e.key === "Delete") return true;
        var sel = window.getSelection();
        if (!sel || !sel.rangeCount || sel.getRangeAt(0).collapsed) return false;
        if (e.key === "Enter" || e.key === "Tab") return true;
        if ((e.ctrlKey || e.metaKey) && !e.altKey) return /^[xv]$/i.test(e.key);
        return e.key.length === 1;
    }
    function bindEditorEvents() {
        editor.addEventListener("input", function () {
            noteEditAtCaret();
            OfficeApp.markDirty();
            scheduleCounts();
            undo.pushDebounced(snapshot, 600);
        });
        editor.addEventListener("paste", handleEditorPaste);
        document.addEventListener("copy", function (e) { handleImageCopyCut(e, false); });
        document.addEventListener("cut", function (e) { handleImageCopyCut(e, true); });
        // track changes: intercept typing/deleting while suggesting
        editor.addEventListener("beforeinput", onEditorBeforeInput);
        editor.addEventListener("click", function (e) {
            var t = e.target;
            // checklist checkbox toggle (click lands in the ::before gutter)
            if (t.tagName === "LI" && t.parentElement &&
                    t.parentElement.classList.contains("of-checklist")) {
                var r = t.getBoundingClientRect();
                if (e.clientX < r.left) {
                    t.classList.toggle("checked");
                    afterEdit(true);
                    e.preventDefault();
                    return;
                }
            }
            if (t.tagName === "IMG") {
                selectImage(t);
                e.preventDefault();
                return;
            }
            if (selectedImg) deselectImage();
            var cmtHit = t.closest ? t.closest("span.doc-cmt") : null;
            if (cmtHit && editor.contains(cmtHit)) {
                showCommentsPanel(true);
                renderCommentsPanel(cmtHit.getAttribute("data-cid"));
            }
            var tocLine = (e.ctrlKey || e.metaKey) && t.closest ? t.closest("p.doc-toc") : null;
            if (tocLine && editor.contains(tocLine) && followTocEntry(tocLine)) {
                e.preventDefault();
                return;
            }
            var a = t.closest ? t.closest("a") : null;
            if (a && editor.contains(a)) {
                e.preventDefault();
                if (e.ctrlKey || e.metaKey) {
                    openLink(a);
                } else {
                    OfficeApp.setStatus("Ctrl+Click to open link: " + (a.getAttribute("href") || ""), "info", 4000);
                }
            }
        });
        pageEl.addEventListener("mousemove", trackTocHover);
        pageEl.addEventListener("mouseleave", function () { if (tocHover) leaveTocHover(); });
        editor.addEventListener("dblclick", function (e) {
            if (e.target.tagName === "IMG") {
                selectImage(e.target);
                imageSizeDialog(e.target);
            }
        });
        editor.addEventListener("keydown", function (e) {
            // a page boundary in the way of the edit is taken out first, so
            // the key acts on the text on both sides of it
            if (!selectedImg && !e.isComposing && editsAcrossPages(e)) {
                if (DocsLayout.unsplitAtCaret(editor, e.key !== "Delete")) noteEditAtCaret();
            }
            if ((e.key === "Backspace" || e.key === "Delete") && !e.altKey && !e.metaKey &&
                    !selectedImg && !suggesting && !e.isComposing &&
                    deletePageBreakAtCaret(e.key === "Backspace")) {
                e.preventDefault();
                return;
            }
            if ((e.key === "Delete" || e.key === "Backspace") && selectedImg) {
                e.preventDefault();
                var img = selectedImg;
                deselectImage();
                if (img.parentNode) img.parentNode.removeChild(img);
                afterEdit(true);
                return;
            }
            if (e.key === "Tab") {
                e.preventDefault();
                try { document.execCommand(e.shiftKey ? "outdent" : "indent"); } catch (err) { }
                afterEdit(false);
            }
        });
        /* editor context menu: only what fits what was clicked and what is
           selected. A picture gets its commands and the clipboard; a table
           its rows, columns and look (the floating bar has the text
           formatting); a link Edit / Open / Remove; selected text a comment
           and a link; a caret in running text the formatting, a page break
           and Select all. */
        editor.addEventListener("contextmenu", function (e) {
            var t = e.target.nodeType === 1 ? e.target : e.target.parentNode;
            var img = t.tagName === "IMG" && editor.contains(t) ? t : null;
            if (img && selectedImg !== img) selectImage(img);
            var range = img ? null : liveRange();
            var selected = !!range && !range.collapsed;
            // text, not cells: a comment or a link cannot wrap part of a table
            var textSel = selected && /\S/.test(range.toString()) &&
                !range.cloneContents().querySelector("table, tr, td, th");
            var blk = img ? null : cellBlock(range, tableCell(t.closest("td,th")));
            // a table of contents is made again on every update: no links
            // or comments of the user's own in it
            var toc = img || blk ? null : tocGroupOf(t);
            if (toc) textSel = false;
            var sections = [];
            var list;

            // review: accept/reject the suggestion under the pointer
            var sug = t.closest("ins.doc-ins, del.doc-del");
            if (sug && editor.contains(sug)) {
                var what = sug.tagName === "INS" ? "insertion" : "deletion";
                sections.push([
                    { label: "Accept " + what, icon: "check", action: function () { resolveSuggestion(sug, true); } },
                    { label: "Reject " + what, icon: "times", action: function () { resolveSuggestion(sug, false); } }
                ]);
            }
            // review: the comment under the pointer, or a new one on the text
            var cmtEl = t.closest("span.doc-cmt");
            if (cmtEl && editor.contains(cmtEl)) {
                var cm = commentById(cmtEl.getAttribute("data-cid"));
                if (cm) {
                    sections.push([
                        {
                            label: "View comment", icon: "comment outline",
                            action: function () {
                                showCommentsPanel(true);
                                renderCommentsPanel(cm.id);
                            }
                        },
                        { label: "Resolve comment", icon: "check", action: function () { resolveComment(cm.id, false); } }
                    ]);
                }
            } else if (textSel) {
                sections.push([{
                    label: "Comment...", icon: "comment outline", key: "Ctrl+Alt+M",
                    action: function () { commentDialog(null); }
                }]);
            }
            // a table of contents: Word's Update field
            if (toc) {
                sections.push([
                    { label: "Update table", svg: "tocUpdate", action: function () { updateToc(false, toc); } },
                    { label: "Table of contents options...", icon: "sliders horizontal", action: function () { openTocPanel(toc); } }
                ]);
            }
            if (img) sections.push(pictureMenuItems(img));

            // the clipboard (like Google Docs / Word): Cut and Copy need
            // something selected
            list = [];
            if (img || selected) {
                list.push({ label: "Cut", icon: "cut", key: "Ctrl+X", action: function () { menuCutCopy(true); } });
                list.push({ label: "Copy", icon: "copy", key: "Ctrl+C", action: function () { menuCutCopy(false); } });
            }
            list.push({ label: "Paste", icon: "paste", key: "Ctrl+V", action: function () { pasteFromMenu(false); } });
            list.push({ label: "Paste without formatting", icon: "clipboard outline", action: function () { pasteFromMenu(true); } });
            sections.push(list);

            // on a link the link's own commands, over selected text a new one
            var linkHit = img || toc ? null : t.closest("a[href]");
            if (linkHit && editor.contains(linkHit)) {
                sections.push([
                    { label: "Edit link...", icon: "linkify", action: function () { editLink(linkHit); } },
                    { label: "Open link", icon: "external alternate", action: function () { openLink(linkHit); } },
                    { label: "Remove link", icon: "unlinkify", action: function () { removeLink(linkHit); } }
                ]);
            } else if (textSel) {
                sections.push([{ label: "Insert link...", icon: "linkify", key: "Ctrl+K", action: linkDialog }]);
            }

            if (blk) {
                sections.push(tableMenuItems(blk));
            } else if (!img && !toc) {
                // running text. Selected text has the floating bar for its
                // formatting; a caret has these, and the page break
                if (!selected) {
                    sections.push([
                        { label: "Bold", icon: "bold", key: "Ctrl+B", action: function () { exec("bold"); } },
                        { label: "Italic", icon: "italic", key: "Ctrl+I", action: function () { exec("italic"); } },
                        { label: "Underline", icon: "underline", key: "Ctrl+U", action: function () { exec("underline"); } },
                        { label: "Clear formatting", icon: "eraser", action: clearFormatting }
                    ]);
                }
                // let the user pick which region spans the full page width
                var block = pageConf.columns > 1 ? t.closest(BLOCK_SEL) : null;
                if (block && editor.contains(block)) {
                    sections.push([
                        {
                            label: "Full width (span all columns)", icon: "columns",
                            checked: function () { return block.classList.contains("col-span-all"); },
                            action: function () {
                                block.classList.toggle("col-span-all");
                                afterEdit(true);
                            }
                        },
                        {
                            label: "Show layout boxes",
                            checked: function () { return document.body.classList.contains("doc-show-boxes"); },
                            action: toggleLayoutBoxes
                        }
                    ]);
                }
                list = [];
                if (!selected) list.push({ label: "Insert page break", icon: "file outline", key: "Ctrl+Enter", action: insertPageBreak });
                list.push({ label: "Select all", icon: "i cursor", key: "Ctrl+A", action: selectAll });
                sections.push(list);
            }

            var items = [];
            sections.forEach(function (s, i) {
                if (i) items.push({ sep: true });
                items = items.concat(s);
            });
            e.preventDefault();
            OfficeApp.showContextMenu(e.clientX, e.clientY, items);
        });
        // deselect image when clicking anywhere else / typing starts elsewhere;
        // app chrome (ribbon, menus, dialogs, popups) keeps it selected, or
        // the Picture Format tab would vanish under the click that opens it
        document.addEventListener("mousedown", function (e) {
            if (selectedImg && e.target !== selectedImg && !(imgHandle && imgHandle.contains(e.target)) &&
                    !$(e.target).closest(".of-ribbon, .of-rb-tab, .of-rb-popup, .of-rb-gpop, " +
                        ".of-menubar, .of-context-menu, .of-float-menu, .of-cp-panel, .of-dialog-overlay").length) {
                deselectImage();
            }
        });
        workspaceEl.addEventListener("scroll", positionImgHandle);
        window.addEventListener("resize", positionImgHandle);

        // header / footer: plain single-line text only, kept in sync across
        // every page's copy (bindHfEvents also runs for the copies)
        bindHfEvents(headerEl);
        bindHfEvents(footerEl);

        // re-paginate when the flow grows on its own (pictures decoding after
        // a document is opened, web fonts, a resize)
        watchContentSize();
    }

    /* ================= shortcuts ================= */
    function bindShortcuts() {
        OfficeApp.registerShortcut("Ctrl+B", function () { exec("bold"); }, { description: "Bold", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+I", function () { exec("italic"); }, { description: "Italic", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+U", function () { exec("underline"); }, { description: "Underline", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+Shift+X", function () { exec("strikeThrough"); }, { description: "Strikethrough", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+K", linkDialog, { description: "Insert link", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+Alt+M", function () { commentDialog(null); },
            { description: "Add comment", group: "Review" });
        OfficeApp.registerShortcut("Ctrl+Enter", insertPageBreak,
            { description: "Insert page break", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+F", function () { openFind(false); }, { description: "Find" });
        OfficeApp.registerShortcut("Ctrl+]", function () { stepFontSize(1); }, { description: "Increase font size", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+[", function () { stepFontSize(-1); }, { description: "Decrease font size", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+,", function () { exec("subscript"); }, { description: "Subscript", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+.", function () { exec("superscript"); }, { description: "Superscript", group: "Text" });
        OfficeApp.registerShortcut("Ctrl+Alt+F", insertFootnote, { description: "Insert footnote", group: "Text" });
        // Escape puts the format painter down (and falls through)
        OfficeHotkeys.register("Escape", function () {
            if (painter) stopPainter();
            return false;
        }, { id: "docs.painteresc", allowInInput: true });
        OfficeApp.registerShortcut("Ctrl+H", function () { openFind(true); }, { description: "Find and replace" });
        // lists - register both the digit and the shifted symbol (layout dependent)
        OfficeApp.registerShortcut("Ctrl+Shift+7", function () { exec("insertOrderedList"); });
        OfficeApp.registerShortcut("Ctrl+Shift+&", function () { exec("insertOrderedList"); });
        OfficeApp.registerShortcut("Ctrl+Shift+8", function () { exec("insertUnorderedList"); });
        OfficeApp.registerShortcut("Ctrl+Shift+*", function () { exec("insertUnorderedList"); });
    }

    /* ================= boot ================= */
    /* the few entry points other scripts (and automated checks) use - the
       counterpart of SlidesApp */
    window.DocsApp = {
        currentBody: function () { return currentBody(); },
        loadBody: function (b) { loadBody(b); },
        renderPdf: renderPdf,
        pages: function () { return lastPages.slice(); }
    };

    $(document).ready(function () {
        editor = document.getElementById("editor");
        headerEl = document.getElementById("docHeader");
        footerEl = document.getElementById("docFooter");
        pageEl = document.getElementById("page");
        workspaceEl = document.getElementById("workspace");

        undo = new OfficeUndoStack({
            limit: 100,
            apply: function (s) { applySnapshot(s); }
        });

        buildToolbar();
        trackSelection();
        bindEditorEvents();
        bindFindPanel();

        try { document.execCommand("styleWithCSS", false, true); } catch (e) { }
        try { document.execCommand("defaultParagraphSeparator", false, "p"); } catch (e) { }

        OfficeApp.init({
            appName: "Docs",
            appType: "document",
            appIcon: "../img/docs.svg",
            extension: ".docx",
            nativeLabel: "Word document (.docx)",
            fileTypeName: "Document",
            defaultFileName: "New Document",
            // pictures Word cannot hold get a PNG beside them before a save
            prepareNative: prepareNative,

            serialize: function () { return currentBody(); },
            deserialize: function (body) {
                loadBody(body);
                undo.reset(snapshot());
            },
            create: function () {
                pageConf = defaultPageConf();
                loadBody({ html: "<p><br></p>", page: pageConf, header: "", footer: "", pageNumbers: false });
                undo.reset(snapshot());
            },

            importers: {
                ".txt": function (text) { importTxt(text); },
                ".md": function (text) { importMd(text); },
                ".html": function (text) { importHtml(text); },
                ".htm": function (text) { importHtml(text); }
            },
            // Word 97-2003 documents open by conversion (mod/office/doc),
            // as imports: Save writes the app's own format
            legacyExtensions: [".doc", ".dot"],
            binaryImporters: {
                ".odt": importOdt
            },
            // File > Import: converted into a new document, never written back
            importFormats: [
                { ext: ".pdf", label: "PDF document (.pdf)", icon: "file pdf outline", load: importPdf }
            ],
            saveFormats: SAVE_FORMATS,

            onUndo: doUndo,
            onRedo: doRedo,
            canUndo: function () { return undo.canUndo(); },
            canRedo: function () { return undo.canRedo(); },

            // Edit menubar clipboard shares the context-menu implementations
            // (image-aware copy, async rich paste)
            // the ribbon (buildToolbar) carries Insert, Format and View; File
            // and Edit stay menus
            ribbon: true,
            editMenuExtras: [
                { label: "Paste without formatting", icon: "file alternate outline", key: "Ctrl+Shift+V", action: function () { pasteFromMenu(true); } },
                { sep: true },
                { label: "Select all", icon: "i cursor", key: "Ctrl+A", action: selectAll },
                {
                    label: "Format painter", icon: "paint brush",
                    action: function () { startPainter(false); }
                },
                { sep: true },
                { label: "Find...", icon: "search", key: "Ctrl+F", action: function () { openFind(false); } },
                { label: "Find and replace...", icon: "exchange", key: "Ctrl+H", action: function () { openFind(true); } }
            ],
            onCut: function () { menuCutCopy(true); },
            onCopy: function () { menuCutCopy(false); },
            onPaste: function () { pasteFromMenu(false); },

            /*
                File > Save as holds the formats Docs edits (.docx, .odt);
                Export the ones it only writes: .pdf, .html, .md and .txt,
                rendered right here and always available.
            */
            fileMenuExtras: [
                { label: "Page setup...", icon: "file alternate outline", action: pageSetupDialog },
                {
                    label: "Export", icon: "external alternate",
                    sub: function () {
                        var copy = function (ext) { return function () { OfficeApp.exportFormat(ext); }; };
                        return [
                            { label: "PDF document (.pdf)", icon: "file pdf outline", action: exportPdf },
                            { label: "Web page (.html)", icon: "file code outline", action: copy(".html") },
                            { label: "Markdown (.md)", icon: "file alternate outline", action: copy(".md") },
                            { label: "Plain text (.txt)", icon: "file outline", action: copy(".txt") }
                        ];
                    }
                }
            ],
            zoomTarget: "#page",
            onZoomChanged: function () { positionImgHandle(); },
            onBeforePrint: function () {
                closeFind();
                deselectImage();
                OfficeApp.closeAllMenus();
            },
            onBeforeSave: function () {
                clearFindHits();
                deselectImage();
            }
        });

        bindShortcuts();
        initSelectionBar();
        initTableResize();
        buildCommentsPanel();
        OfficeApp.addStatusItem("suggest", "");
        OfficeApp.addStatusItem("pg", "Page 1 of 1");
        OfficeApp.addStatusItem("wc", "0 words · 0 characters");
        document.addEventListener("selectionchange", function () {
            var sel = window.getSelection();
            if (sel && sel.anchorNode && pageEl.contains(sel.anchorNode)) schedulePageIndicator("caret");
        });
        workspaceEl.addEventListener("scroll", function () { schedulePageIndicator("scroll"); }, { passive: true });
        if (OfficeApp.getSetting("cmtPanel", false)) showCommentsPanel(true);
        updateSuggestStatus();
        if (OfficeApp.getSetting("layoutBoxes", false)) {
            document.body.classList.add("doc-show-boxes");
        }
        if (OfficeApp.getSetting("marks", false)) document.body.classList.add("doc-show-marks");
        // the format painter lays its format on the selection a drag ends
        editor.addEventListener("mouseup", function () {
            if (painter) setTimeout(applyPainter, 0);
        });
        // a phone shows the page fitted to its width (not saved as the zoom);
        // a narrow desktop window (the float window opens small) keeps 100%
        var onPhone = Math.min(window.screen.width || 9999, window.screen.height || 9999) < 768 &&
            !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
        var fitNarrow = function () {
            if (onPhone && OfficeRibbon.isNarrow()) fitPageWidth(true);
        };
        setTimeout(fitNarrow, 60);
        var fitTimer = null;
        $(window).on("resize", function () {
            clearTimeout(fitTimer);
            fitTimer = setTimeout(fitNarrow, 150);
        });
        editor.spellcheck = OfficeApp.getSetting("spellcheck", true);
        updateCounts();
        editor.focus();
    });
})();
