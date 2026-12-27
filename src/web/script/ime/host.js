/*
    ArozOS input methods - host

    Lives in the page that holds the apps (the web desktop, Drive) and puts
    input methods between the keyboard and every text field in it, also those
    in the windows of apps, which are same origin frames:

        var host = new ArozIME.Host({ theme, text, onchange });
        host.reload()       reads the user's input methods from the server
        host.select(id)     switches to one, "" for English
        host.next()         the next one, what the hotkey does
        host.methods()      what can be switched to
        host.active()       whether there is anything to switch between

    An input method is loaded when it is first switched to. Nothing listens to
    the keyboard while only English is turned on. See README.md.
*/

(function (global) {
    "use strict";

    var IME = global.ArozIME;
    var script = document.currentScript ? document.currentScript.src : "";
    //The web root, also when ArozOS is served below a path
    var ROOT = new URL("../../", script || location.href).href;
    var VERSION = (/[?&]v=([^&]*)/.exec(script) || [])[1] || "";
    var SHIFT_TAP = 400;            //ms Shift may be held to count as a tap
    var LOOK_BACK = 40;             //characters before the caret an input method can see
    var SETTLE = 600;               //ms an editor may take to move its field after new text
    var SAVE_AFTER = 4000;          //ms after which picked words are saved

    var HOST_TEXT = {
        english: "English", englishLabel: "ENG", loading: "Loading ...", failed: "This input method could not be loaded",
        suggest: "Tab to choose", previous: "Previous page", next: "Next page", more: "Show more"
    };

    /*
        Text fields
    */

    //Kinds of input that hold ordinary text
    var TEXT_INPUTS = /^(text|search|url|)$/;

    //The focused element of a document, also inside shadow roots
    function focused(doc) {
        var el = doc.activeElement;
        while (el && el.shadowRoot && el.shadowRoot.activeElement) {
            el = el.shadowRoot.activeElement;
        }
        return el;
    }

    //A page with a host of its own, like the guide of an input method
    function hasOwnHost(el) {
        return !!(el && el.closest && el.closest("[data-ime='own']")) && el.ownerDocument.defaultView !== global;
    }

    //{el, kind: "field" | "rich", doc, win} where text would go, or null
    function textTarget(win) {
        var doc = win.document, el = focused(doc);
        if (!el || el.nodeType !== 1 || (el.closest && el.closest("[data-ime='off']")) || hasOwnHost(el)) {
            return null;
        }
        var kind = "";
        if (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && TEXT_INPUTS.test(el.getAttribute("type") || ""))) {
            if (!el.readOnly && !el.disabled && !/^(none|numeric|decimal|tel|email)$/.test(el.inputMode || "")) {
                kind = "field";
            }
        } else if (el.isContentEditable || (doc.designMode === "on" && el.tagName !== "IFRAME")) {
            kind = "rich";
        }
        return kind ? { el: el, kind: kind, doc: doc, win: win } : null;
    }

    function connected(target) {
        try {
            for (var win = target.win; win !== global; win = win.parent) {
                if (!win.frameElement || !win.frameElement.isConnected) {
                    return false;
                }
            }
            return target.el.isConnected;
        } catch (e) {
            return false;
        }
    }

    //Puts text where the caret is, as if it was typed, so undo works too
    function insertText(target, text) {
        if (!text) {
            return;
        }
        var el = target.el, doc = target.doc;
        //Commands go to the focused element, which may be another one by now
        if (focused(doc) === el) {
            try {
                if (doc.execCommand("insertText", false, text)) {
                    return;
                }
            } catch (e) {
                //Not every browser has it for every element
            }
        }
        if (target.kind === "field") {
            var start = el.selectionStart, end = el.selectionEnd;
            if (start === null) {
                el.value += text;
            } else {
                el.setRangeText(text, start, end, "end");
            }
        } else {
            var selection = doc.getSelection(), range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
            if (!range || !el.contains(range.commonAncestorContainer)) {
                range = doc.createRange();
                range.selectNodeContents(el);
                range.collapse(false);
            }
            range.deleteContents();
            range.insertNode(doc.createTextNode(text));
            range.collapse(false);
        }
        el.dispatchEvent(new target.win.InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    }

    //Editors like Monaco and xterm keep a tiny field where their caret is
    function isTiny(box) {
        return box.width < 24 || box.height < 8;
    }

    /*
        The text in front of the caret, or of the end of a selection, and where
        it is: {text, end, node}. Null where it cannot be replaced: in editors
        whose field does not hold their text.
    */
    function textBefore(target) {
        var el = target.el, end, text;
        if (target.kind === "field") {
            end = el.selectionEnd;
            if (end === null || isTiny(el.getBoundingClientRect())) {
                return null;
            }
            text = el.value;
        } else {
            var selection = target.doc.getSelection();
            if (!selection || selection.rangeCount === 0) {
                return null;
            }
            var range = selection.getRangeAt(0), node = range.endContainer;
            end = range.endOffset;
            if (node.nodeType === 1 && end > 0 && node.childNodes[end - 1].nodeType === 3) {
                node = node.childNodes[end - 1];
                end = node.data.length;
            }
            if (node.nodeType !== 3 || !el.contains(node) || isTiny(el.getBoundingClientRect())) {
                return null;
            }
            text = node.data;
        }
        return { text: text.slice(Math.max(0, end - LOOK_BACK), end), end: end, node: node };
    }

    function hasSelection(target) {
        return target.kind === "field" ? target.el.selectionStart !== target.el.selectionEnd : !target.doc.getSelection().isCollapsed;
    }

    //Puts text in the place of what is in front of the caret. False: that has changed.
    function replaceBefore(target, old, text) {
        var before = textBefore(target);
        if (!before || !before.text.endsWith(old) || focused(target.doc) !== target.el) {
            return false;
        }
        if (target.kind === "field") {
            target.el.setSelectionRange(before.end - old.length, before.end);
        } else {
            var range = target.doc.createRange(), selection = target.doc.getSelection();
            range.setStart(before.node, before.end - old.length);
            range.setEnd(before.node, before.end);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        insertText(target, text);
        return true;
    }

    //Takes back a character that is all there is in the field. False: there is more.
    function takeBack(target, char) {
        var el = target.el, doc = target.doc;
        if ((target.kind === "field" ? el.value : el.textContent) !== char) {
            return false;
        }
        if (target.kind === "field") {
            el.select();
        } else {
            var range = doc.createRange();
            range.selectNodeContents(el);
            doc.getSelection().removeAllRanges();
            doc.getSelection().addRange(range);
        }
        if (!doc.execCommand("delete")) {
            if (target.kind !== "field") {
                return false;
            }
            el.value = "";
            el.dispatchEvent(new target.win.InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        }
        return true;
    }

    /*
        Where the caret is
    */

    var MIRRORED = [
        "boxSizing", "width", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle",
        "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "fontStyle", "fontVariant", "fontWeight", "fontSize",
        "fontFamily", "lineHeight", "letterSpacing", "wordSpacing", "textAlign", "textTransform", "textIndent", "tabSize", "direction"
    ];

    function lineHeightOf(style) {
        var height = parseFloat(style.lineHeight);
        return isFinite(height) ? height : parseFloat(style.fontSize) * 1.25 || 18;
    }

    //The caret of an input or textarea, found with a copy of it laid out as a block
    function fieldCaret(target) {
        var el = target.el, box = el.getBoundingClientRect(), style = target.win.getComputedStyle(el);
        var line = lineHeightOf(style), at = null;
        try {
            at = el.selectionEnd;
        } catch (e) {
            at = null;
        }
        if (at === null || isTiny(box)) {
            return { left: box.left, top: box.top, height: Math.max(box.height, parseFloat(style.lineHeight) || 8), style: style };
        }
        var mirror = target.doc.createElement("div"), mark = target.doc.createElement("span");
        MIRRORED.forEach(function (name) { mirror.style[name] = style[name]; });
        var single = el.tagName === "INPUT";
        mirror.style.position = "absolute";
        mirror.style.left = "-99999px";
        mirror.style.top = "0";
        mirror.style.visibility = "hidden";
        mirror.style.height = "auto";
        mirror.style.whiteSpace = single ? "pre" : "pre-wrap";
        mirror.style.overflowWrap = "break-word";
        mirror.textContent = el.value.slice(0, at);
        mark.textContent = "\u200b";
        mirror.appendChild(mark);
        target.doc.documentElement.appendChild(mirror);
        var scale = el.offsetWidth ? box.width / el.offsetWidth : 1;
        var left = box.left + (mark.offsetLeft - el.scrollLeft + parseFloat(style.borderLeftWidth)) * scale;
        var top = box.top + (mark.offsetTop - el.scrollTop + parseFloat(style.borderTopWidth)) * scale;
        mirror.remove();
        if (single) {
            top = box.top + (box.height - line * scale) / 2;
        }
        return {
            left: Math.max(box.left, Math.min(left, box.right - 4)),
            top: Math.max(box.top, Math.min(top, box.bottom - 4)),
            height: line * scale, style: style
        };
    }

    function richCaret(target) {
        var selection = target.doc.getSelection(), rect = null, el = target.el;
        if (selection && selection.rangeCount > 0) {
            var range = selection.getRangeAt(0).cloneRange(), node = range.endContainer, offset = range.endOffset;
            el = node.nodeType === 1 ? node : node.parentElement || el;
            range.collapse(false);
            rect = range.getClientRects()[0];
            if (!rect && node.nodeType === 3 && offset > 0) {
                //No box for the caret itself: the right edge of the character before it
                range.setStart(node, offset - 1);
                var before = range.getClientRects();
                before = before[before.length - 1];
                rect = before && { left: before.right, top: before.top, height: before.height };
            }
            if (!rect && node.nodeType === 1) {
                var child = node.childNodes[offset] || node.childNodes[offset - 1];
                if (child && child.nodeType === 1 && child.getBoundingClientRect().height > 0) {
                    var box = child.getBoundingClientRect();
                    rect = { left: node.childNodes[offset] || child.tagName === "BR" ? box.left : box.right, top: box.top, height: box.height };
                }
            }
        }
        var style = target.win.getComputedStyle(el);
        if (!rect) {
            var whole = el.getBoundingClientRect();
            rect = {
                left: whole.left + parseFloat(style.paddingLeft || 0), top: whole.top + parseFloat(style.paddingTop || 0),
                height: Math.min(whole.height || 18, lineHeightOf(style))
            };
        }
        return { left: rect.left, top: rect.top, height: rect.height || lineHeightOf(style), style: style };
    }

    //The caret in the coordinates of the host page: {left, top, height, scale, style}
    function caretOf(target) {
        var caret = target.kind === "field" ? fieldCaret(target) : richCaret(target);
        var out = { left: caret.left, top: caret.top, height: caret.height, scale: 1, style: caret.style };
        var width = target.win.innerWidth, height = target.win.innerHeight;
        if (out.left < -50 || out.top < -50 || out.left > width || out.top > height) {
            //A field kept out of sight: the bottom of its window has to do
            out.left = 16;
            out.top = height - 60;
        }
        for (var win = target.win; win !== global; win = win.parent) {
            var frame = win.frameElement, box = frame.getBoundingClientRect();
            var scale = frame.offsetWidth ? box.width / frame.offsetWidth : 1;
            out.left = box.left + (out.left + frame.clientLeft) * scale;
            out.top = box.top + (out.top + frame.clientTop) * scale;
            out.height *= scale;
            out.scale *= scale;
        }
        return out;
    }

    /*
        The window with what is being typed and the candidates
    */

    function element(tag, className, text) {
        var el = document.createElement(tag);
        el.className = className || "";
        if (text !== undefined) {
            el.textContent = text;
        }
        return el;
    }

    function Popup(host) {
        this.host = host;
        this.root = element("div", "");
        this.root.id = "arozIme";
        this.inline = element("div", "arozImeInline");
        this.box = element("div", "arozImeBox");
        this.bubble = element("div", "arozImeBubble");
        this.root.append(this.inline, this.box, this.bubble);
        this.root.setAttribute("popover", "manual");
        this.root.setAttribute("aria-live", "off");
        var self = this;
        //A press must not take the focus away from the text field
        ["mousedown", "pointerdown", "touchstart"].forEach(function (type) {
            self.root.addEventListener(type, function (event) {
                event.stopPropagation();
                if (type !== "touchstart") {
                    event.preventDefault();
                }
            }, { passive: type === "touchstart" });
        });
        this.root.addEventListener("click", function (event) {
            var target = event.target.closest("[data-pick],[data-act]");
            if (target && target.dataset.pick) {
                self.host.pick(Number(target.dataset.pick));
            } else if (target) {
                self.host.listAction(target.dataset.act);
            }
        });
        this.root.addEventListener("wheel", function (event) {
            event.preventDefault();
            self.host.listAction(event.deltaY > 0 ? "next" : "previous");
        }, { passive: false });
    }

    Popup.prototype.open = function () {
        if (!this.root.isConnected) {
            document.body.appendChild(this.root);
        }
        this.root.dataset.theme = this.host.theme();
        //In the top layer the window is also above full screen apps
        if (this.root.showPopover && !this.shown) {
            this.root.showPopover();
        }
        this.root.classList.add("open");
        this.shown = true;
    };

    Popup.prototype.close = function () {
        if (this.shown && !this.bubble.classList.contains("open") && !this.box.classList.contains("open") && !this.inline.classList.contains("open")) {
            this.root.classList.remove("open");
            if (this.root.hidePopover && this.root.isConnected) {
                this.root.hidePopover();
            }
            this.shown = false;
        }
    };

    //Shows a view of an input method (see README.md) at a caret
    Popup.prototype.render = function (view, caret) {
        this.open();
        var list = view.items.length > 0, inline = !!view.inline;
        this.renderPreedit(inline ? this.inline : null, view, caret);
        this.box.textContent = "";
        this.box.className = "arozImeBox" + (list || !inline ? " open" : "") + (view.vertical ? " vertical" : "") +
            (view.expanded ? " expanded" : "") + (view.suggestions ? " suggestions" : "");
        if (!inline) {
            var head = element("div", "arozImeHead"), typed = element("div", "arozImeTyped");
            this.fillPreedit(typed, view);
            head.append(typed);
            if (view.pages > 1) {
                head.append(this.pager(view));
            }
            this.box.append(head);
        }
        if (list) {
            this.box.append(this.list(view));
        }
        if (inline && list && (view.pages > 1 || view.suggestions)) {
            var foot = element("div", "arozImeFoot");
            if (view.suggestions && view.highlight < 0) {
                foot.append(element("span", "arozImeHint", this.host.text("suggest")));
            } else if (view.pages > 1) {
                foot.append(this.pager(view));
            }
            this.box.append(foot);
        }
        this.place(view, caret);
    };

    Popup.prototype.fillPreedit = function (box, view) {
        var at = 0, caret = view.caret === undefined ? -1 : view.caret;
        function mark() { box.append(element("i", "arozImeCaret")); }
        view.preedit.forEach(function (part) {
            var span = element("span", part.kind);
            if (caret > at && caret < at + part.text.length) {
                span.textContent = part.text.slice(0, caret - at);
                box.append(span);
                mark();
                span = element("span", part.kind, part.text.slice(caret - at));
            } else {
                if (caret === at && at > 0) {
                    mark();
                    caret = -1;
                } else if (caret === 0 && at === 0) {
                    mark();
                    caret = -1;
                }
                span.textContent = part.text;
            }
            box.append(span);
            at += part.text.length;
        });
        if (caret === at) {
            mark();
        }
    };

    //What is being typed, over the text field in its own font
    Popup.prototype.renderPreedit = function (box, view, caret) {
        this.inline.textContent = "";
        this.inline.classList.toggle("open", !!box);
        if (!box) {
            return;
        }
        this.fillPreedit(box, view);
        var size = Math.max(12, parseFloat(caret.style.fontSize) * caret.scale || 16);
        box.style.fontSize = size + "px";
        box.style.lineHeight = Math.max(size * 1.2, Math.min(caret.height, size * 2)) + "px";
        box.style.fontFamily = caret.style.fontFamily;
    };

    Popup.prototype.pager = function (view) {
        var pager = element("div", "arozImePager"), text = this.host.text.bind(this.host);
        function button(act, title, path) {
            var b = element("button", "");
            b.type = "button";
            b.dataset.act = act;
            b.title = title;
            b.tabIndex = -1;
            b.innerHTML = "<svg viewBox='0 0 16 16' aria-hidden='true'><path d='" + path + "'/></svg>";
            return b;
        }
        pager.append(button("previous", text("previous"), "M10 3 5 8l5 5"));
        pager.append(element("span", "", view.page + "/" + view.pages));
        pager.append(button("next", text("next"), "m6 3 5 5-5 5"));
        if (!view.vertical) {
            pager.append(button("expand", text("more"), view.expanded ? "m3 10 5-5 5 5" : "m3 6 5 5 5-5"));
        }
        return pager;
    };

    Popup.prototype.list = function (view) {
        var list = element("div", "arozImeList");
        var highlightRow = Math.floor(view.highlight / view.columns);
        view.items.forEach(function (item, i) {
            var cell = element("div", "arozImeItem" + (i === view.highlight ? " active" : "") +
                (view.expanded && Math.floor(i / view.columns) === highlightRow ? " inRow" : ""));
            cell.dataset.pick = view.offset + i;
            if (view.numbered) {
                var numbered = view.vertical || !view.expanded || Math.floor(i / view.columns) === highlightRow;
                cell.append(element("span", "arozImeNumber", numbered ? String(i % view.columns + 1) : ""));
            }
            var main = element("span", "arozImeText", item.text);
            cell.append(main);
            if (item.note) {
                cell.append(element("span", "arozImeNote" + (item.warn ? " warn" : ""), item.note));
            }
            list.append(cell);
        });
        return list;
    };

    //Under the caret, or above it when there is no room
    Popup.prototype.place = function (view, caret) {
        var width = document.documentElement.clientWidth, height = window.innerHeight, margin = 8;
        var anchor = { left: caret.left, top: caret.top, bottom: caret.top + caret.height };
        if (view.inline) {
            var inline = this.inline;
            inline.style.maxWidth = Math.max(160, width - margin * 2) + "px";
            inline.style.left = "0px";
            var box = inline.getBoundingClientRect();
            var left = Math.max(margin, Math.min(caret.left, width - margin - box.width));
            var top = Math.max(margin, Math.min(caret.top + (caret.height - parseFloat(inline.style.lineHeight)) / 2 - 1, height - margin - box.height));
            inline.style.left = left + "px";
            inline.style.top = top + "px";
            anchor = { left: left, top: top, bottom: top + box.height };
            var active = inline.querySelector(".active");
            if (active) {
                anchor.left = active.getBoundingClientRect().left;
            }
        }
        if (!this.box.classList.contains("open")) {
            return;
        }
        this.box.style.left = "0px";
        this.box.style.top = "0px";
        var size = this.box.getBoundingClientRect(), below = anchor.bottom + 4;
        var fits = below + size.height <= height - margin;
        var y = fits || anchor.top - 4 - size.height < margin ? Math.min(below, height - margin - size.height) : anchor.top - 4 - size.height;
        this.box.style.left = Math.max(margin, Math.min(anchor.left - 6, width - margin - size.width)) + "px";
        this.box.style.top = Math.max(margin, y) + "px";
    };

    Popup.prototype.hide = function () {
        this.box.className = "arozImeBox";
        this.inline.classList.remove("open");
        this.close();
    };

    //A short note at the caret, or in the middle of the screen: which method is on
    Popup.prototype.say = function (label, text, caret, stay) {
        var self = this, bubble = this.bubble;
        this.open();
        clearTimeout(this.timer);
        bubble.textContent = "";
        if (label) {
            bubble.append(element("b", "", label));
        }
        bubble.append(element("span", "", text));
        bubble.classList.add("open");
        var size = bubble.getBoundingClientRect(), width = document.documentElement.clientWidth, height = window.innerHeight;
        var left = caret ? caret.left : (width - size.width) / 2, top = caret ? caret.top + caret.height + 6 : height * 0.7;
        if (caret && top + size.height > height - 8) {
            top = caret.top - size.height - 6;
        }
        bubble.style.left = Math.max(8, Math.min(left, width - size.width - 8)) + "px";
        bubble.style.top = Math.max(8, top) + "px";
        if (!stay) {
            this.timer = setTimeout(function () { self.quiet(); }, 1100);
        }
    };

    Popup.prototype.quiet = function () {
        clearTimeout(this.timer);
        this.bubble.classList.remove("open");
        this.close();
    };

    /*
        The host
    */

    function Host(options) {
        this.options = options || {};
        this.list = [];                     //every input method there is, from the server
        this.preference = { enabled: [], hotkey: "Ctrl+Space", options: {} };
        this.current = "";                  //the one in use, "" for English
        this.engines = {};                  //id -> {session, learned, promise}
        this.session = null;
        this.target = null;                 //the field being typed into
        this.queue = null;                  //keys typed while a dictionary loads
        this.eaten = {};                    //keys whose keyup is ours too
        this.shiftAt = 0;
        this.settling = 0;
        this.tap = null;                    //a key of session.taps that is held: {code, at}
        this.listening = false;
        this.popup = new Popup(this);
        this.hotkey = new IME.HotkeyWatcher("");
        this.opening = null;            //a key that may be about to open a text field
        this.hinted = null;             //the field whose placeholder is hidden
        var self = this;
        this.handlers = {
            keydown: function (event) { self.keydown(event, this); },
            keyup: function (event) { self.keyup(event, this); },
            pointerdown: function (event) { self.pointerdown(event); },
            focusin: function () { self.focusMoved(this); },
            blur: function () { self.windowBlurred(this); },
            scroll: function () { self.follow(); },
            resize: function () { self.follow(); }
        };
        this.onframe = function (event) {
            if (event.target && event.target.tagName === "IFRAME") {
                self.hookFrame(event.target);
            }
        };
        global.addEventListener("storage", function (event) {
            if (event.key !== IME.CHANGED) {
                return;
            }
            var change = {};
            try {
                change = JSON.parse(event.newValue) || {};
            } catch (e) {
                //Removed: read the settings again all the same
            }
            if (change.forget) {
                self.forget(change.forget);
            }
            self.reload();
        });
        global.addEventListener("pagehide", function () { self.saveLearned(true); });
        document.addEventListener("visibilitychange", function () {
            if (document.hidden) {
                self.saveLearned(true);
            }
        });
    }

    Host.prototype.theme = function () {
        return this.options.theme && this.options.theme() === "dark" ? "dark" : "light";
    };

    Host.prototype.text = function (key) {
        return (this.options.text && this.options.text(key)) || HOST_TEXT[key] || key;
    };

    Host.prototype.changed = function () {
        if (this.options.onchange) {
            this.options.onchange(this);
        }
    };

    /*
        Settings
    */

    Host.prototype.reload = function () {
        var self = this;
        return fetch(ROOT + "system/ime/config", { credentials: "same-origin" }).then(function (r) {
            return r.json();
        }).then(function (config) {
            if (!config || config.error) {
                throw new Error(config ? config.error : "no answer");
            }
            self.configure(config);
        }).catch(function () {
            //An older server, or signed out: typing goes on as if there was none
            self.configure({ methods: [], preference: { enabled: [], hotkey: "", options: {} } });
        });
    };

    //{methods: [manifest with a folder], preference: {enabled, hotkey, options}}
    Host.prototype.configure = function (config) {
        var self = this;
        this.list = config.methods || [];
        this.preference = Object.assign({ enabled: [], hotkey: "", options: {} }, config.preference);
        this.hotkey.set(this.preference.hotkey);
        if (this.current && !this.method(this.current)) {
            this.select("", true);
        }
        Object.keys(this.engines).forEach(function (id) {
            var engine = self.engines[id];
            if (engine.session) {
                engine.session.setOptions(self.optionsOf(id));
            }
        });
        if (this.active() !== this.listening) {
            this.listen(this.active());
        }
        this.changed();
    };

    //The turned on input methods, in the user's order
    Host.prototype.enabled = function () {
        var list = this.list;
        return this.preference.enabled.map(function (id) {
            return list.find(function (m) { return m.id === id; });
        }).filter(Boolean);
    };

    Host.prototype.active = function () {
        return this.enabled().length > 0;
    };

    Host.prototype.method = function (id) {
        return this.enabled().find(function (m) { return m.id === id; }) || null;
    };

    //Settings of an input method, with its defaults
    Host.prototype.optionsOf = function (id) {
        var method = this.list.find(function (m) { return m.id === id; }), out = {}, saved = this.preference.options[id] || {};
        ((method && method.options) || []).forEach(function (option) {
            out[option.id] = saved[option.id] === undefined ? option["default"] : saved[option.id];
        });
        return out;
    };

    //What the switcher lists: English first. label is what the button shows.
    Host.prototype.methods = function () {
        var self = this;
        return [{ id: "", label: this.text("englishLabel"), name: this.text("english"), detail: "", active: this.current === "" }].concat(
            this.enabled().map(function (m) {
                return { id: m.id, label: self.labelOf(m), name: m.languageName || m.name, detail: m.nativeName || m.name, active: self.current === m.id };
            }));
    };

    Host.prototype.labelOf = function (method) {
        var engine = this.engines[method.id];
        return engine && engine.session && engine.session.direct && method.altLabel ? method.altLabel : method.label;
    };

    Host.prototype.label = function () {
        var method = this.method(this.current);
        return method ? this.labelOf(method) : this.text("englishLabel");
    };

    /*
        Switching
    */

    Host.prototype.next = function () {
        var ids = [""].concat(this.enabled().map(function (m) { return m.id; }));
        this.select(ids[(ids.indexOf(this.current) + 1) % ids.length]);
    };

    Host.prototype.select = function (id, quiet) {
        var method = this.method(id), self = this;
        this.flush();
        this.queue = null;
        this.current = method ? id : "";
        this.session = null;
        this.changed();
        if (!quiet) {
            this.announce();
        }
        if (!method) {
            return Promise.resolve();
        }
        var engine = this.engines[id];
        if (engine && engine.session) {
            this.session = engine.session;
            return Promise.resolve();
        }
        if (!quiet) {
            this.popup.say(method.label, this.text("loading"), this.caret(), true);
        }
        this.queue = [];
        return this.load(method).then(function (session) {
            if (self.current !== id) {
                return;
            }
            self.session = session;
            self.announce();
            var queue = self.queue || [];
            self.queue = null;
            queue.forEach(function (q) {
                if (connected(q.target)) {
                    self.give(q.key, q.target);
                }
            });
        }).catch(function (error) {
            console.error("[IME] " + id, error);
            delete self.engines[id];
            if (self.current !== id) {
                return;
            }
            var queue = self.queue || [];
            self.select("", true);
            self.popup.say("", self.text("failed"), self.caret());
            queue.forEach(function (q) {
                if (connected(q.target)) {
                    insertText(q.target, q.key.char);
                }
            });
        });
    };

    //Shows which input method is on now
    Host.prototype.announce = function () {
        var method = this.method(this.current), engine = this.engines[this.current];
        var direct = engine && engine.session && engine.session.direct;
        this.popup.say(this.label(), method && !direct ? method.nativeName || method.name : this.text("english"), this.caret());
    };

    //The caret of the focused field, or null when none is
    Host.prototype.caret = function () {
        try {
            var win = global;
            while (focused(win.document) && focused(win.document).tagName === "IFRAME") {
                win = focused(win.document).contentWindow;
            }
            var target = textTarget(win);
            return target ? caretOf(target) : null;
        } catch (e) {
            return null;
        }
    };

    /*
        Loading an input method: its scripts, then its dictionary
    */

    function addScript(url) {
        return new Promise(function (resolve, reject) {
            var tag = document.createElement("script");
            tag.src = url;
            tag.onload = resolve;
            tag.onerror = function () { reject(new Error("could not load " + url)); };
            document.head.appendChild(tag);
        });
    }

    function folderHost(method, refresh) {
        var folder = ROOT + encodeURIComponent(method.folder) + "/";
        function bytes(file) {
            return fetch(folder + file + "?v=" + encodeURIComponent(method.version || "") + VERSION, { credentials: "same-origin" }).then(function (r) {
                if (!r.ok) {
                    throw new Error(file + ": " + r.status);
                }
                return r.arrayBuffer();
            }).then(function (buffer) {
                var data = new Uint8Array(buffer);
                //A server or proxy may have unpacked it already
                if (data[0] !== 0x1f || data[1] !== 0x8b) {
                    return data;
                }
                return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer().then(function (out) {
                    return new Uint8Array(out);
                });
            });
        }
        return {
            refresh: refresh,
            fetchBytes: bytes,
            fetchText: function (file) {
                return bytes(file).then(function (data) { return new TextDecoder().decode(data); });
            },
            //Runs a generator that yields now and then, so the page stays usable
            slice: function (generator) {
                return new Promise(function (resolve, reject) {
                    (function step() {
                        try {
                            var until = performance.now() + 12, result;
                            do {
                                result = generator.next();
                            } while (!result.done && performance.now() < until);
                            if (result.done) {
                                resolve(result.value);
                            } else {
                                setTimeout(step, 0);
                            }
                        } catch (e) {
                            reject(e);
                        }
                    })();
                });
            }
        };
    }

    Host.prototype.load = function (method) {
        var self = this, id = method.id, engine = this.engines[id];
        if (engine) {
            return engine.promise;
        }
        engine = this.engines[id] = { session: null, learned: null };
        var folder = ROOT + encodeURIComponent(method.folder) + "/";
        var learned = fetch(ROOT + "system/ime/learned?ime=" + encodeURIComponent(id), { credentials: "same-origin" }).then(function (r) {
            return r.json();
        }).catch(function () { return {}; });
        engine.promise = (method.scripts || []).reduce(function (before, file) {
            return before.then(function () { return addScript(folder + file + "?v=" + encodeURIComponent(method.version || "") + VERSION); });
        }, Promise.resolve()).then(function () {
            var module = IME.module(id);
            if (!module) {
                throw new Error("its scripts registered no input method " + id);
            }
            var refresh = function () {
                if (self.current === id && self.session) {
                    self.update();
                }
            };
            return Promise.all([module.load(folderHost(method, refresh)), learned]).then(function (loaded) {
                engine.learned = new IME.Learned(loaded[1] && !loaded[1].error ? loaded[1] : {});
                engine.session = module.createSession(loaded[0], self.optionsOf(id), engine.learned);
                return engine.session;
            });
        });
        return engine.promise;
    };

    //Words picked are saved a moment after the last pick, or when the page goes
    Host.prototype.saveLearned = function (now) {
        var self = this;
        clearTimeout(this.saveTimer);
        if (!now) {
            this.saveTimer = setTimeout(function () { self.saveLearned(true); }, SAVE_AFTER);
            return;
        }
        Object.keys(this.engines).forEach(function (id) {
            var learned = self.engines[id].learned;
            if (learned && learned.dirty) {
                learned.dirty = false;
                var body = JSON.stringify(learned);
                fetch(ROOT + "system/ime/learned?ime=" + encodeURIComponent(id), {
                    method: "POST", credentials: "same-origin", body: body, headers: { "Content-Type": "application/json" },
                    //Browsers only let small requests outlive the page
                    keepalive: body.length < 30000
                }).catch(function () { learned.dirty = true; });
            }
        });
    };

    //The settings page cleared what was learned
    Host.prototype.forget = function (id) {
        var engine = this.engines[id];
        if (engine && engine.learned) {
            engine.learned.load({});
            engine.learned.dirty = false;
        }
    };

    /*
        Listening, in this page and in every same origin frame below it. The
        listeners are the same functions everywhere, so adding them twice to a
        window changes nothing.
    */

    Host.prototype.listen = function (on) {
        this.listening = on;
        if (!on) {
            this.reset();
        }
        this.hookWindow(global, on);
    };

    Host.prototype.hookWindow = function (win, on) {
        var handlers = this.handlers, change = on === false ? "removeEventListener" : "addEventListener", self = this, doc;
        try {
            doc = win.document;
            if (!doc) {
                return;
            }
        } catch (e) {
            return;                 //another origin
        }
        Object.keys(handlers).forEach(function (type) { win[change](type, handlers[type], true); });
        doc[change]("load", this.onframe, true);
        Array.prototype.forEach.call(doc.querySelectorAll("iframe"), function (frame) { self.hookFrame(frame, on); });
    };

    Host.prototype.hookFrame = function (frame, on) {
        if (frame.contentWindow && (this.listening || on === false)) {
            this.hookWindow(frame.contentWindow, on);
        }
    };

    //The focus went into a frame: listen there even if it is still loading
    Host.prototype.windowBlurred = function (win) {
        var el = null;
        try {
            el = win.document.activeElement;
        } catch (e) {
            return;
        }
        if (el && el.tagName === "IFRAME") {
            this.hookFrame(el);
        }
        this.tap = null;
        this.shiftAt = 0;
        this.hotkey.cancel();
    };

    Host.prototype.focusMoved = function (win) {
        if (this.target && this.composing()) {
            var now = textTarget(win);
            if (!now || now.el !== this.target.el) {
                this.flush();
            }
        }
    };

    Host.prototype.pointerdown = function (event) {
        this.tap = null;
        this.shiftAt = 0;
        this.hotkey.cancel();
        if (this.popup.root.contains(event.target)) {
            return;
        }
        if (event.view && event.view.ao_module_ime) {
            return;     //a key of the on screen keyboard
        }
        if (event.view !== global && this.options.onpress) {
            this.options.onpress();
        }
        this.flush();
    };

    /*
        Keys
    */

    function eat(event) {
        event.preventDefault();
        event.stopImmediatePropagation();
    }

    Host.prototype.keydown = function (event, win) {
        var held = this.tap;
        this.tap = null;
        if (hasOwnHost(event.target)) {
            return;
        }
        //The settings page is waiting for a new hotkey
        if (event.target && event.target.closest && event.target.closest("[data-ime='record']")) {
            this.hotkey.cancel();
            this.shiftAt = 0;
            return;
        }
        //Another input method, one of the system, is at work
        if (event.isComposing || event.keyCode === 229) {
            this.shiftAt = 0;
            return;
        }
        if (this.hotkey.down(event)) {
            this.shiftAt = 0;
            this.eaten[event.code] = true;
            eat(event);
            this.next();
            return;
        }
        var k = IME.normalizeKey(event);
        var lone = k.kind === "shift" && !k.ctrl && !k.alt && !k.meta;
        if (!lone) {
            this.shiftAt = 0;
        } else if (!event.repeat) {
            this.shiftAt = event.timeStamp || performance.now();
        }
        if (!this.current) {
            return;
        }
        if (this.session && this.session.taps && this.session.taps[k.code] && !k.shift && !k.meta) {
            this.tap = event.repeat && held && held.code === k.code ? held : { code: k.code, at: event.timeStamp || performance.now() };
            if (/^Alt/.test(k.code)) {
                //Or the browser goes to its menu
                this.eaten[k.code] = true;
                eat(event);
            }
            return;
        }
        this.adopt();
        var target = textTarget(win || event.view || global);
        if (!target) {
            this.expect(k, win || event.view || global);
            return;
        }
        if (!this.session) {
            //Still loading: keep what is typed for later
            if (this.queue && k.char && !k.combo && k.kind !== "space") {
                this.queue.push({ key: k, target: target });
                this.eaten[k.code] = true;
                eat(event);
            }
            return;
        }
        if (this.give(k, target)) {
            this.eaten[k.code || k.name] = true;
            eat(event);
        }
    };

    /*
        A key on something that is no text field can open one with that
        character in it, as on a cell of a spreadsheet. The character was meant
        for the input method, so it is taken back and typed again.
    */
    Host.prototype.expect = function (k, win) {
        if (!k.char || k.combo || k.kind === "space" || !this.session || this.session.direct) {
            return;
        }
        var self = this;
        this.opening = { key: k, win: win };
        setTimeout(function () { self.adopt(); }, 0);
    };

    Host.prototype.adopt = function () {
        var opening = this.opening, target = null;
        this.opening = null;
        if (!opening || !this.session) {
            return;
        }
        try {
            target = textTarget(opening.win);
        } catch (e) {
            return;     //the window is gone
        }
        if (target && takeBack(target, opening.key.char) && !this.give(opening.key, target)) {
            insertText(target, opening.key.char);
        }
    };

    //Gives a key to the input method. Returns whether it kept it.
    Host.prototype.give = function (k, target) {
        if (this.target && this.target.el !== target.el && this.composing()) {
            this.flush();
        }
        if (!this.composing() && (!this.target || this.target.el !== target.el)) {
            //Another field: what was typed in the last one is no context for it
            this.session.reset();
        }
        this.target = target;
        var typing = this.composing();
        k.before = function () {
            var before = textBefore(target);
            //What is being typed goes in the place of a selection, not behind it
            return before && (typing && hasSelection(target) ? "" : before.text);
        };
        var action = this.session.key(k) || {};
        this.write(action, target);
        if (action.mode) {
            this.changed();
            this.announce();
        }
        if (action.eat || action.commit) {
            this.update();
        }
        if (action.commit && this.composing()) {
            this.settle();
        }
        return !!action.eat && !action.replay;
    };

    //Puts what an action of the session gives into the text
    Host.prototype.write = function (action, target) {
        if (action.replace) {
            replaceBefore(target, action.replace, action.commit);
        } else if (action.commit) {
            insertText(target, action.commit);
        }
    };

    //A key of session.taps was pressed alone, also outside of any text field
    Host.prototype.tapped = function (code, win) {
        var target = null;
        var k = { kind: "tap", char: "", code: code, name: "", shift: false, ctrl: false, alt: false, meta: false, combo: false, numpad: false, caps: false };
        try {
            target = textTarget(win);
        } catch (e) {
            return;     //the window is gone
        }
        if (target) {
            this.give(k, target);
        } else if ((this.session.key(k) || {}).mode) {
            this.changed();
            this.announce();
        }
    };

    Host.prototype.keyup = function (event, win) {
        var code = event.code || event.key, tap = this.tap;
        this.tap = null;
        if (this.hotkey.up()) {
            this.shiftAt = 0;
            eat(event);
            this.next();
            return;
        }
        var ours = this.eaten[code];
        if (ours) {
            delete this.eaten[code];
            eat(event);
        }
        if (tap && tap.code === code && this.session && (event.timeStamp || performance.now()) - tap.at < SHIFT_TAP) {
            this.tapped(code, win || event.view || global);
        }
        if (ours) {
            return;
        }
        if (event.key === "Shift" && this.shiftAt > 0) {
            var held = (event.timeStamp || performance.now()) - this.shiftAt;
            this.shiftAt = 0;
            if (held < SHIFT_TAP && this.session && this.optionsOf(this.current).shiftToggle) {
                this.toggleDirect();
            }
        }
    };

    //Shift: letters as they are for a while, without leaving the input method
    Host.prototype.toggleDirect = function () {
        var text = this.session.toggleDirect();
        if (this.target && connected(this.target)) {
            insertText(this.target, text);
        }
        this.update();
        this.changed();
        this.announce();
    };

    Host.prototype.composing = function () {
        return !!this.session && this.session.composing();
    };

    //Shows what the input method has now
    Host.prototype.update = function () {
        var view = this.composing() ? this.session.view() : null, self = this;
        if (this.engines[this.current] && this.engines[this.current].learned && this.engines[this.current].learned.dirty) {
            this.saveLearned(false);
        }
        if (!view || !this.target || !connected(this.target)) {
            clearInterval(this.watch);
            this.watch = 0;
            this.popup.hide();
            this.hidePlaceholder(null);
            return;
        }
        this.hidePlaceholder(view.inline && this.target.kind === "field" ? this.target.el : null);
        this.popup.quiet();
        this.popup.render(view, caretOf(this.target));
        //A window closed while typing in it takes the text with it
        this.watch = this.watch || setInterval(function () {
            if (!self.target || !connected(self.target)) {
                self.reset();
            }
        }, 500);
    };

    //The hint in an empty field would show through what is typed over it
    Host.prototype.hidePlaceholder = function (el) {
        if (this.hinted && this.hinted.el !== el) {
            //Unless the page wrote another one meanwhile
            if (this.hinted.el.placeholder === "") {
                this.hinted.el.placeholder = this.hinted.text;
            }
            this.hinted = null;
        }
        if (el && !this.hinted && el.placeholder) {
            this.hinted = { el: el, text: el.placeholder };
            el.placeholder = "";
        }
    };

    Host.prototype.follow = function () {
        if (this.composing() && !this.following) {
            var self = this;
            this.following = requestAnimationFrame(function () {
                self.following = 0;
                self.update();
            });
        }
    };

    //A key can put text in and begin the next: Monaco then moves its tiny
    //field in a later frame, and the Terminal when the server has answered
    Host.prototype.settle = function () {
        var self = this, el = this.target.el, last = el.getBoundingClientRect(), until = performance.now() + SETTLE;
        if (this.target.kind !== "field" || !isTiny(last)) {
            return;
        }
        cancelAnimationFrame(this.settling);
        function look() {
            if (!self.composing() || !self.target || self.target.el !== el || !connected(self.target)) {
                return;
            }
            var box = el.getBoundingClientRect();
            if (box.left !== last.left || box.top !== last.top) {
                last = box;
                self.update();
            }
            if (performance.now() < until) {
                self.settling = requestAnimationFrame(look);
            }
        }
        this.settling = requestAnimationFrame(look);
    };

    //Ends what is being typed and leaves it in the text
    Host.prototype.flush = function () {
        if (!this.composing()) {
            return;
        }
        var text = this.session.flush();
        if (this.target && connected(this.target)) {
            insertText(this.target, text);
        }
        this.update();
    };

    //Drops what is being typed
    Host.prototype.reset = function () {
        if (this.session) {
            this.session.reset();
        }
        this.target = null;
        this.update();
    };

    /*
        The mouse in the candidate window
    */

    Host.prototype.pick = function (index) {
        if (!this.composing() || !this.target) {
            return;
        }
        var action = this.session.pick(index);
        this.write(typeof action === "string" ? { commit: action } : action, this.target);
        this.update();
    };

    Host.prototype.listAction = function (action) {
        if (!this.composing()) {
            return;
        }
        var list = this.session.list;
        if (action === "expand") {
            list.setExpanded(!list.expanded);
        } else {
            list.turnPage(action === "next" ? 1 : -1);
        }
        this.update();
    };

    //The css next to this script
    (function () {
        var link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = ROOT + "script/ime/ime.css" + (VERSION ? "?v=" + VERSION : "");
        document.head.appendChild(link);
    })();

    IME.Host = Host;
    IME.root = ROOT;
})(window);
