/*
    Device Manager - the tree, selecting, and noticing changes
*/

(function () {
    var REVISION_EVERY = 3000;  //milliseconds between looks for new hardware
    var index = null, revision = "", view = DM.load("view", "type");
    var open = {};              //key -> true or false once somebody opened or closed it
    var selected = null;        //key of the selected node
    var shown = [];             //the rows on the page: {node, level, parent}
    var onlyProblems = false, first = true;

    function byId(id) {
        return document.getElementById(id);
    }

    function note(text, error) {
        byId("note").textContent = text;
        byId("note").classList.toggle("error", !!error);
    }

    /*
        The tree
    */

    function nodes() {
        var list = DM.views[view](index, { hidden: byId("showHidden").checked });
        var words = byId("search").value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length || onlyProblems) {
            list = DM.views.search(list, function (n) {
                if (onlyProblems && !(n.warn && n.device)) {
                    return false;
                }
                var text = DM.views.text(n);
                return words.every(function (w) { return text.indexOf(w) >= 0; });
            });
        }
        return list;
    }

    function isOpen(n) {
        if (n.forced) {
            return open[n.key] !== false;
        }
        return open[n.key] !== undefined ? open[n.key] : !!n.open;
    }

    function card(n) {
        var k = n.card, facts = [k.name ? DM.diskTitle(k) : "", DM.diskPort(k), DM.diskKind(k) || (k.level || "").toUpperCase(), k.linkSpeed, k.size ? DM.bytes(k.size) : ""];
        var volumes = DM.make("div", { class: "volumes" }), list = k.volumes || [];
        var total = list.reduce(function (sum, v) { return sum + v.size; }, 0);
        list.forEach(function (v) { volumes.appendChild(DM.volumeBar(v, total)); });
        if (k.volumes && !list.length) {
            volumes.appendChild(DM.make("p", { text: DM.T("disk/empty", "No volumes") }));
        }
        return DM.make("div", { class: "disk" }, [
            DM.make("div", { class: "disk-head" }, [DM.icon(n.icon), DM.make("b", { text: n.name }), n.warn ? DM.make("i", { class: "warn" }) : null]),
            DM.make("div", { class: "facts" }, facts.filter(Boolean).map(function (f) { return DM.make("span", { text: f }); })), volumes.firstChild ? volumes : null
        ]);
    }

    function row(n, level) {
        var e = DM.make("div", {
            class: "row" + (n.key === selected ? " selected" : "") + (n.dim ? " dim" : "") + (n.card ? " with-card" : ""),
            role: "treeitem", "aria-level": String(level + 1), "aria-selected": String(n.key === selected)
        });
        e.style.setProperty("--level", level);
        e.dataset.key = n.key;
        if (n.children.length) {
            e.setAttribute("aria-expanded", String(isOpen(n)));
        }
        e.appendChild(DM.make("i", { class: "arrow" + (n.children.length ? (isOpen(n) ? " open" : " closed") : "") }));
        if (n.card) {
            e.appendChild(card(n));
            return e;
        }
        var icon = DM.icon(n.icon);
        e.appendChild(n.warn ? DM.make("span", { class: "marked" }, [icon, DM.make("i", { class: "warn" })]) : icon);
        if (n.port) {
            e.appendChild(DM.make("span", { class: "port", text: String(n.port), title: DM.T("usb/port", "Port {n}", { n: n.port }) }));
        }
        e.appendChild(DM.make("span", { class: "name", text: n.name, title: n.device && n.warn ? n.name + "\n" + DM.statusText(n.device) : n.name }));
        if (n.sub) {
            e.appendChild(DM.make("span", { class: "sub", text: n.sub }));
        }
        if (n.note) {
            e.appendChild(DM.make("span", { class: "extra", text: n.note }));
        }
        return e;
    }

    function draw() {
        if (!index) {
            return;
        }
        var box = byId("tree"), scroll = box.scrollTop, page = document.createDocumentFragment();
        shown = [];
        (function add(list, level, parent) {
            list.forEach(function (n) {
                shown.push({ node: n, level: level, parent: parent });
                page.appendChild(row(n, level));
                if (n.children.length && isOpen(n)) {
                    add(n.children, level + 1, n);
                }
            });
        })(nodes(), 0, null);
        if (!shown.length) {
            page.appendChild(DM.make("p", { class: "nothing", text: view === "usb" && !byId("search").value ? DM.T("empty/usb", "This host has no USB") : DM.T("empty/search", "No device found") }));
        }
        box.className = "tree " + view;
        box.textContent = "";
        box.appendChild(page);
        box.scrollTop = scroll;
        document.querySelectorAll("[data-view]").forEach(function (b) { b.setAttribute("aria-selected", String(b.dataset.view === view)); });
        counts();
    }

    function counts() {
        var hidden = byId("showHidden").checked;
        var list = index.devices.filter(function (d) { return d !== index.root && (hidden || !d.hidden); });
        var bad = list.filter(function (d) { return d.status === "problem" || d.status === "nodriver"; }).length;
        byId("count").textContent = DM.T("footer/count", "{n} devices", { n: list.length });
        byId("problems").hidden = !bad && !onlyProblems;
        byId("problems").classList.toggle("on", onlyProblems);
        byId("problems").textContent = onlyProblems ? DM.T("footer/all", "Show all devices") : DM.T("footer/problems", "{n} need attention", { n: bad });
    }

    function current() {
        return shown.find(function (s) { return s.node.key === selected; }) || null;
    }

    function details() {
        var s = current(), device = s ? s.node.device : null;
        if (s && !device && s.node.children.length) {
            device = null; //a class: nothing to tell about it
        }
        DM.showDetails(byId("details"), device, index, goTo);
        document.body.classList.toggle("has-device", !!device);
    }

    function select(key, reveal) {
        selected = key;
        document.querySelectorAll("#tree .row").forEach(function (e) {
            var on = e.dataset.key === key;
            e.classList.toggle("selected", on);
            e.setAttribute("aria-selected", String(on));
            if (on && reveal) {
                e.scrollIntoView({ block: reveal });
            }
        });
        details();
    }

    // goTo selects a device in this view, or in the one by connection when it
    // is not in here
    function goTo(device) {
        var find = function (list, way) {
            for (var i = 0; i < list.length; i++) {
                if (list[i].device === device && list[i].key.indexOf("free:") !== 0) {
                    return way.concat(list[i]);
                }
                var found = find(list[i].children, way.concat(list[i]));
                if (found) {
                    return found;
                }
            }
            return null;
        };
        byId("search").value = "";
        onlyProblems = false;
        var way = find(nodes(), []);
        if (!way) {
            view = "connection";
            way = find(nodes(), []);
        }
        if (!way) {
            byId("showHidden").checked = true;
            way = find(nodes(), []);
        }
        if (!way) {
            return;
        }
        way.slice(0, -1).forEach(function (n) { open[n.key] = true; });
        draw();
        select(way[way.length - 1].key, "center");
    }

    function toggle(n) {
        open[n.key] = !isOpen(n);
        draw();
    }

    function foldAll(on) {
        var top = nodes();
        (function walk(list, level) {
            list.forEach(function (n) {
                open[n.key] = on || (level === 0 && n.device === index.root);
                walk(n.children, level + 1);
            });
        })(top, 0);
        draw();
        if (!current()) {
            select(null);
        }
    }

    function setView(name) {
        var s = current(), device = s ? s.node.device : null;
        view = name;
        DM.save("view", name);
        byId("tree").scrollTop = 0;
        draw();
        //Stay with the same device when the other view has it in sight
        var same = device && shown.find(function (x) { return x.node.device === device && x.node.key.indexOf("free:") !== 0; });
        select(same ? same.node.key : shown[0] ? shown[0].node.key : null, same ? "nearest" : false);
    }

    /*
        Loading, and looking for changes
    */

    var timer = null, loading = false;

    function names() {
        var map = new Map();
        index.devices.forEach(function (d) {
            if (!d.hidden) {
                map.set(d.id, DM.deviceName(d));
            }
        });
        return map;
    }

    // told says what was plugged in or taken out
    function told(before) {
        var after = names(), came = [], went = [];
        after.forEach(function (name, id) { if (!before.has(id)) { came.push(name); } });
        before.forEach(function (name, id) { if (!after.has(id)) { went.push(name); } });
        var parts = [];
        if (came.length) {
            parts.push(DM.T("note/added", "Added: {names}", { names: came.slice(0, 3).join(", ") + (came.length > 3 ? ", ..." : "") }));
        }
        if (went.length) {
            parts.push(DM.T("note/removed", "Removed: {names}", { names: went.slice(0, 3).join(", ") + (went.length > 3 ? ", ..." : "") }));
        }
        note(parts.join("   "));
    }

    function load(quiet) {
        if (loading) {
            return;
        }
        loading = true;
        clearTimeout(timer);
        byId("btnRefresh").classList.add("busy");
        DM.get("list").then(function (data) {
            var before = index ? names() : null;
            index = new DM.Index(data.devices || []);
            if (!index.root) {
                index.root = { id: "computer", name: "", class: "computer", status: "ok" };
            }
            revision = data.revision;
            note("");
            if (before) {
                told(before);
            }
            draw();
            if (first) {
                first = false;
                selected = shown[0] ? shown[0].node.key : null;
                draw();
            }
            if (!current()) {
                selected = null;
            }
            var scroll = byId("details").scrollTop;
            details();
            byId("details").scrollTop = quiet ? scroll : 0;
        }).catch(function (err) {
            note(err.message, true);
            if (!index) {
                byId("tree").textContent = "";
                byId("tree").appendChild(DM.make("p", { class: "nothing", text: err.message }));
            }
        }).then(function () {
            loading = false;
            byId("btnRefresh").classList.remove("busy");
            watch();
        });
    }

    // asleep tells that nobody can see the window: another browser tab is in
    // front, or the desktop has minimised it
    function asleep() {
        var frame = null;
        try {
            frame = window.frameElement;
        } catch (e) { /* inside the page of another site */ }
        return document.hidden || (!!frame && frame.getClientRects().length === 0);
    }

    function watch() {
        clearTimeout(timer);
        timer = setTimeout(function () {
            if (asleep()) {
                watch();
                return;
            }
            DM.get("revision").then(function (data) {
                if (byId("note").classList.contains("error")) {
                    note("");
                }
                if (data.revision !== revision) {
                    load(true);
                } else {
                    watch();
                }
            }).catch(function (err) {
                note(err.message, true);
                watch();
            });
        }, REVISION_EVERY);
    }

    /*
        Input
    */

    function key(e) {
        var at = shown.findIndex(function (s) { return s.node.key === selected; }), s = shown[at], to = null;
        switch (e.key) {
            case "ArrowDown": to = shown[at + 1]; break;
            case "ArrowUp": to = shown[Math.max(at - 1, 0)]; break;
            case "Home": to = shown[0]; break;
            case "End": to = shown[shown.length - 1]; break;
            case "PageDown": to = shown[Math.min(at + 15, shown.length - 1)]; break;
            case "PageUp": to = shown[Math.max(at - 15, 0)]; break;
            case "ArrowRight":
                if (s && s.node.children.length) {
                    if (isOpen(s.node)) {
                        to = shown[at + 1];
                    } else {
                        toggle(s.node);
                    }
                }
                break;
            case "ArrowLeft":
                if (s && s.node.children.length && isOpen(s.node)) {
                    toggle(s.node);
                } else if (s && s.parent) {
                    to = { node: s.parent };
                }
                break;
            default: return;
        }
        e.preventDefault();
        if (to) {
            select(to.node.key, "nearest");
        }
    }

    function listen() {
        var tree = byId("tree");
        document.querySelectorAll("[data-icon]").forEach(function (e) { e.appendChild(DM.icon(e.dataset.icon)); });
        document.querySelectorAll("[data-view]").forEach(function (b) {
            b.addEventListener("click", function () { setView(b.dataset.view); });
        });
        tree.addEventListener("click", function (e) {
            var box = e.target.closest(".row");
            var s = box && shown.find(function (x) { return x.node.key === box.dataset.key; });
            if (!s) {
                return;
            }
            if (e.target.classList.contains("arrow") && s.node.children.length) {
                toggle(s.node);
                return;
            }
            select(s.node.key);
        });
        tree.addEventListener("dblclick", function (e) {
            var box = e.target.closest(".row");
            var s = box && shown.find(function (x) { return x.node.key === box.dataset.key; });
            if (s && s.node.children.length && !e.target.classList.contains("arrow")) {
                toggle(s.node);
            }
        });
        tree.addEventListener("keydown", key);
        byId("search").addEventListener("input", draw);
        byId("search").addEventListener("keydown", function (e) {
            if (e.key === "ArrowDown" || e.key === "Enter") {
                var hit = shown.find(function (s) { return s.node.device && s.node.device !== index.root; });
                tree.focus();
                if (hit) {
                    select(hit.node.key, "nearest");
                }
                e.preventDefault();
            }
        });
        byId("btnExpand").addEventListener("click", function () { foldAll(true); });
        byId("btnCollapse").addEventListener("click", function () { foldAll(false); });
        byId("btnRefresh").addEventListener("click", function () { load(true); });
        byId("showHidden").addEventListener("change", draw);
        byId("problems").addEventListener("click", function () {
            onlyProblems = !onlyProblems;
            if (onlyProblems) {
                view = "type";
            }
            draw();
        });
        //The line between the two halves can be moved
        var split = byId("split"), share = DM.load("split", 0);
        var place = function (px) { tree.style.flexBasis = Math.min(Math.max(px, 200), window.innerWidth - 240) + "px"; };
        if (share) {
            place(share * window.innerWidth);
        }
        split.addEventListener("pointerdown", function (e) {
            split.setPointerCapture(e.pointerId);
            split.onpointermove = function (m) { place(m.clientX); };
            split.onpointerup = split.onpointercancel = function () {
                split.onpointermove = split.onpointerup = split.onpointercancel = null;
                DM.save("split", tree.offsetWidth / window.innerWidth);
            };
            e.preventDefault();
        });
    }

    function theme(dark) {
        document.body.classList.toggle("dark", dark);
        if (typeof ao_module_setWindowTheme === "function") {
            ao_module_setWindowTheme(dark ? "dark" : "white");
        }
    }

    $(document).ready(function () {
        var start = function () {
            document.title = DM.T("app/title", "Device Manager");
            if (!DM.views[view] || view === "search" || view === "text") {
                view = "type";
            }
            listen();
            load(false);
        };
        ao_module_getSystemThemeColor(function (c) { theme(c === "darkTheme"); });
        ao_module_onThemeChanged(function (c) { theme(c === "dark"); });
        applocale.init("locale/devicemgr.json", function () {
            applocale.translate();
            start();
        }, start);
    });
})();
