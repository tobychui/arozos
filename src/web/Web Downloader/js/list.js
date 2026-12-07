/*
    Web Downloader - the task list, the details panel and the page itself

    The list is polled from the backend (every second while something
    runs) and updated in place, so rows never flicker and a click is never
    lost to a redraw.
*/

(function () {
    var T = function (k, f, v) { return WD.T(k, f, v); };

    var S = WD.state = {
        tasks: [],
        byId: {},
        stats: {},
        filter: "all",
        search: "",
        selected: null,
        settings: null,
        loaded: false,
        inflight: false,
        timer: null,
        pendingFiles: {} //Torrent file choices not yet confirmed by the server
    };

    var UNFINISHED = { running: 1, queued: 1, paused: 1, seeding: 1 };

    /*
        Polling
    */
    WD.refresh = function () {
        clearTimeout(S.timer);
        if (S.inflight) {
            S.again = true;
            return;
        }
        S.inflight = true;
        WD.api("list", {}, function (res) {
            S.inflight = false;
            S.tasks = (res && res.tasks) || [];
            S.stats = (res && res.stats) || {};
            S.byId = {};
            S.tasks.forEach(function (t) { S.byId[t.id] = t; });
            S.loaded = true;
            render();
            schedule();
        }, function (msg) {
            S.inflight = false;
            if (!S.loaded) {
                WD.toast(msg, "error");
            }
            schedule(5000);
        });
    };

    WD.refreshSoon = function () {
        clearTimeout(S.timer);
        S.timer = setTimeout(WD.refresh, 150);
    };

    function schedule(delay) {
        if (S.again) {
            S.again = false;
            delay = 100;
        }
        if (delay === undefined) {
            var busy = S.tasks.some(function (t) { return t.state === "running" || t.state === "queued" || t.state === "seeding"; });
            delay = busy ? 1000 : 4000;
            if (document.hidden) {
                delay = busy ? 5000 : 15000;
            }
        }
        clearTimeout(S.timer);
        S.timer = setTimeout(WD.refresh, delay);
    }

    document.addEventListener("visibilitychange", function () {
        if (!document.hidden) {
            WD.refreshSoon();
        }
    });

    /*
        Actions
    */
    WD.act = function (opr, args, okText) {
        WD.api(opr, args, function (res) {
            if (res && res.failed && res.failed.length) {
                WD.toast(res.failed[0].error, "error");
            } else if (okText) {
                WD.toast(okText, "ok");
            }
            WD.refreshSoon();
            WD.nudgeDesktop();
        });
    };

    // nudgeDesktop asks the desktop's background task panel to look again.
    WD.nudgeDesktop = function () {
        try {
            if (WD.inVDI() && parent && typeof parent.backgroundTaskSoon === "function") {
                parent.backgroundTaskSoon();
            }
        } catch (e) {}
    };

    WD.showInFolder = function (t) {
        if (typeof ao_module_openPath !== "function") {
            return;
        }
        if (t.state === "completed" || t.state === "seeding") {
            ao_module_openPath(t.folder, t.name);
        } else {
            ao_module_openPath(t.folder);
        }
    };

    WD.copy = function (text) {
        var done = function () { WD.toast(T("toast/copied", "Copied"), "ok"); };
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text).then(done, function () { fallback(); });
        } else {
            fallback();
        }
        function fallback() {
            var ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            try {
                document.execCommand("copy");
                done();
            } catch (e) {}
            ta.remove();
        }
    };

    function primaryAction(t) {
        switch (t.state) {
            case "running":
            case "queued":
                return { op: "pause", icon: "pause", title: T("action/pause", "Pause") };
            case "paused":
                return { op: "resume", icon: "play", title: T("action/resume", "Resume") };
            case "failed":
                return { op: "resume", icon: "retry", title: T("action/retry", "Retry") };
            case "seeding":
                return { op: "stopSeeding", icon: "stop", title: T("action/stopSeeding", "Stop seeding") };
            default:
                return { op: "folder", icon: "folder", title: T("action/showFolder", "Show in folder") };
        }
    }

    WD.run = function (op, t) {
        switch (op) {
            case "pause":
            case "resume":
            case "stopSeeding":
                WD.act(op, { id: t.id });
                break;
            case "folder":
                WD.showInFolder(t);
                break;
            case "copy":
                WD.copy(t.url);
                break;
            case "top":
            case "bottom":
                WD.act("move", { id: t.id, where: op });
                break;
            case "details":
                select(t.id, true);
                break;
            case "remove":
                WD.openRemove(t);
                break;
        }
    };

    /*
        Text of a task
    */
    function sizeText(t) {
        if (t.size > 0) {
            return T("info/sizeOf", "{done} of {size}", { done: WD.bytes(t.done), size: WD.bytes(t.size) });
        }
        if (t.size === 0) {
            return "0 B";
        }
        return WD.bytes(t.done || 0);
    }

    function infoParts(t) {
        var p = [];
        var push = function (text, cls) { p.push({ text: text, cls: cls || "" }); };
        var torrent = t.kind === "torrent";
        switch (t.state) {
            case "running":
                if (t.phase === "connecting") {
                    push(T("phase/connecting", "Connecting..."), "state-text");
                } else if (t.phase === "metadata") {
                    push(T("phase/metadata", "Getting the torrent's details"), "state-text");
                    if (t.torrent) {
                        push(T("info/peers", "{n} peers", { n: t.torrent.peers }));
                    }
                } else if (t.phase === "verifying") {
                    push(T("phase/verifying", "Checking the checksum..."), "state-text");
                } else if (t.phase === "moving") {
                    push(T("phase/moving", "Saving into the folder..."), "state-text");
                } else {
                    push(sizeText(t));
                    push(WD.speed(t.speed), "state-text");
                    if (t.eta >= 0 && t.speed > 0) {
                        push(T("info/left", "{time} left", { time: WD.duration(t.eta) }));
                    }
                    if (torrent && t.torrent) {
                        push(T("info/peersSeeds", "{peers} peers, {seeds} seeds", { peers: t.torrent.peers, seeds: t.torrent.seeds }));
                    } else if (t.connections > 0) {
                        push(t.connections === 1 ? T("info/oneConnection", "1 connection") : T("info/connections", "{n} connections", { n: t.connections }));
                    }
                }
                break;
            case "queued":
                if (t.retryAt) {
                    var wait = Math.max(0, Math.round((t.retryAt - Date.now()) / 1000));
                    push(T("state/retrying", "Retrying in {time}", { time: WD.duration(wait) }), "state-text");
                    if (t.error) {
                        push(t.error, "error");
                    }
                } else {
                    push(T("state/queued", "Queued"), "state-text");
                    if (t.done > 0) {
                        push(sizeText(t));
                    }
                }
                break;
            case "paused":
                push(T("state/paused", "Paused"), "state-text");
                if (t.done > 0 || t.size > 0) {
                    push(sizeText(t));
                }
                break;
            case "seeding":
                push(T("state/seeding", "Seeding"), "state-text");
                if (t.torrent) {
                    push(T("info/ratio", "Ratio {ratio} of {target}", { ratio: t.torrent.ratio.toFixed(2), target: t.torrent.seedRatio }));
                    push(T("info/peers", "{n} peers", { n: t.torrent.peers }));
                }
                push(WD.speed(t.upSpeed) + " ↑");
                break;
            case "completed":
                push(T("state/completed", "Completed"), "state-text");
                push(WD.bytes(t.size));
                if (t.finished) {
                    push(WD.date(t.finished));
                }
                if (t.checksumOk === true) {
                    push(T("info/checksumOk", "Checksum OK"), "ok");
                }
                break;
            case "failed":
                push(t.error || T("state/failed", "Failed"), "state-text");
                break;
        }
        return p;
    }

    function stateLabel(t) {
        var labels = {
            running: T("state/running", "Downloading"),
            queued: t.retryAt ? T("state/waitRetry", "Waiting to retry") : T("state/queued", "Queued"),
            paused: T("state/paused", "Paused"),
            seeding: T("state/seeding", "Seeding"),
            completed: T("state/completed", "Completed"),
            failed: T("state/failed", "Failed")
        };
        return labels[t.state] || t.state;
    }

    function kindBadge(t) {
        if (t.kind === "torrent") {
            return "magnet";
        }
        if (t.kind === "ftp" || t.kind === "sftp") {
            return "server";
        }
        return "";
    }

    function progressOf(t) {
        if (t.state === "completed" || t.state === "seeding") {
            return 100;
        }
        return t.progress;
    }

    /*
        Rows
    */
    function matches(t) {
        var f = S.filter;
        if (f === "active" && t.state !== "running" && t.state !== "queued") {
            return false;
        }
        if (f !== "all" && f !== "active" && t.state !== f) {
            return false;
        }
        if (S.search) {
            var q = S.search.toLowerCase();
            return (t.name || "").toLowerCase().indexOf(q) >= 0 || (t.url || "").toLowerCase().indexOf(q) >= 0;
        }
        return true;
    }

    function setText(el, text) {
        if (el.textContent !== text) {
            el.textContent = text;
        }
    }

    function setHTML(el, html) {
        if (el._html !== html) {
            el._html = html;
            el.innerHTML = html;
        }
    }

    function createRow(t) {
        var row = document.createElement("div");
        row.className = "row";
        row.dataset.id = t.id;
        row.innerHTML =
            '<div class="row-icon"></div>' +
            '<div class="row-main">' +
            '<div class="row-top"><span class="row-name"></span><span class="row-pct"></span></div>' +
            '<div class="bar"><i></i></div>' +
            '<div class="row-info"></div>' +
            '</div>' +
            '<div class="row-actions">' +
            '<button class="icon-btn" data-act="primary" type="button"></button>' +
            '<button class="icon-btn hide-narrow" data-act="folder" type="button">' + WD.icon("folder") + '</button>' +
            '<button class="icon-btn" data-act="more" type="button">' + WD.icon("more") + '</button>' +
            '</div>';
        row.querySelector('[data-act="folder"]').title = T("action/showFolder", "Show in folder");
        row.querySelector('[data-act="more"]').title = T("action/more", "More");
        return row;
    }

    function fillRow(row, t) {
        row.dataset.state = t.state;
        row.classList.toggle("selected", S.selected === t.id);
        var badge = kindBadge(t);
        setHTML(row.querySelector(".row-icon"), WD.icon(WD.fileIcon(t.name, t.kind)) + (badge ? '<span class="badge">' + WD.icon(badge) + '</span>' : ""));
        setText(row.querySelector(".row-name"), t.name || T("info/unnamed", "Waiting for the name..."));
        row.querySelector(".row-name").title = t.name || "";
        var pct = progressOf(t);
        setText(row.querySelector(".row-pct"), pct >= 0 ? (pct >= 100 ? "100%" : pct.toFixed(1) + "%") : "");
        var bar = row.querySelector(".bar");
        var unknown = pct < 0 && t.state === "running";
        bar.classList.toggle("indeterminate", unknown);
        bar.firstChild.style.width = (pct >= 0 ? Math.min(100, pct) : 0) + "%";
        var html = infoParts(t).map(function (p) {
            return '<span class="' + p.cls + '">' + WD.esc(p.text) + '</span>';
        }).join("");
        setHTML(row.querySelector(".row-info"), html);
        var act = primaryAction(t);
        var btn = row.querySelector('[data-act="primary"]');
        if (btn._op !== act.op) {
            btn._op = act.op;
            btn.innerHTML = WD.icon(act.icon);
            btn.title = act.title;
        }
        row.querySelector('[data-act="folder"]').style.display = act.op === "folder" ? "none" : "";
    }

    function render() {
        renderCounts();
        renderList();
        renderDetails();
    }

    function renderCounts() {
        var counts = { all: 0, active: 0, seeding: 0, paused: 0, completed: 0, failed: 0 };
        S.tasks.forEach(function (t) {
            counts.all++;
            if (t.state === "running" || t.state === "queued") {
                counts.active++;
            } else if (counts[t.state] !== undefined) {
                counts[t.state]++;
            }
        });
        document.querySelectorAll("#filters a").forEach(function (a) {
            var n = counts[a.dataset.filter];
            setText(a.querySelector(".count"), n ? String(n) : "");
        });
        var torrentOn = S.stats.torrent !== false || counts.seeding > 0;
        document.getElementById("filterSeeding").style.display = torrentOn ? "" : "none";
        setText(document.getElementById("sumDown"), WD.speed(S.stats.down || 0));
        setText(document.getElementById("sumUp"), WD.speed(S.stats.up || 0));
    }

    function sorted(list) {
        var open = [], done = [];
        list.forEach(function (t) {
            (UNFINISHED[t.state] ? open : done).push(t);
        });
        open.sort(function (a, b) { return a.order - b.order || a.created - b.created; });
        done.sort(function (a, b) { return (b.finished || b.created) - (a.finished || a.created); });
        return { open: open, done: done };
    }

    function renderList() {
        var listEl = document.getElementById("list");
        var shown = S.tasks.filter(matches);
        var groups = sorted(shown);
        var showTitles = S.filter === "all" && groups.open.length > 0 && groups.done.length > 0;
        var wanted = [];
        if (showTitles) {
            wanted.push({ title: T("group/inProgress", "In progress"), key: "g-open" });
        }
        groups.open.forEach(function (t) { wanted.push({ task: t }); });
        if (showTitles) {
            wanted.push({ title: T("group/finished", "Finished"), key: "g-done" });
        }
        groups.done.forEach(function (t) { wanted.push({ task: t }); });

        var existing = {};
        Array.prototype.forEach.call(listEl.children, function (el) {
            existing[el.dataset.id || el.dataset.key] = el;
        });
        var keep = {};
        var prev = null;
        wanted.forEach(function (w) {
            var key = w.task ? w.task.id : w.key;
            var el = existing[key];
            if (!el) {
                if (w.task) {
                    el = createRow(w.task);
                } else {
                    el = document.createElement("div");
                    el.className = "group-title";
                    el.dataset.key = key;
                }
            }
            if (w.task) {
                fillRow(el, w.task);
            } else {
                setText(el, w.title);
            }
            keep[key] = true;
            var next = prev ? prev.nextSibling : listEl.firstChild;
            if (next !== el) {
                listEl.insertBefore(el, next);
            }
            prev = el;
        });
        Object.keys(existing).forEach(function (k) {
            if (!keep[k]) {
                existing[k].remove();
            }
        });

        var empty = document.getElementById("empty");
        empty.classList.toggle("show", S.loaded && shown.length === 0);
        if (shown.length === 0) {
            var none = S.tasks.length === 0;
            setText(document.getElementById("emptyTitle"), none ? T("empty/title", "No downloads yet") : T("empty/filtered", "Nothing here"));
            setText(document.getElementById("emptyText"), none ? T("empty/text", "Paste a link with Ctrl+V, drop a .torrent file here, or press New download.") : (S.search ? T("empty/search", "No download matches your search.") : T("empty/filteredText", "No download is in this list right now.")));
            document.getElementById("btnNewEmpty").style.display = none ? "" : "none";
        }
    }

    /*
        Details panel
    */
    function select(id, open) {
        S.selected = id;
        if (open !== false) {
            S.detailsOpen = !!id;
        }
        render();
    }
    WD.select = select;

    function closeDetails() {
        S.detailsOpen = false;
        renderDetails();
    }

    function section(panel, name) {
        var el = panel.querySelector('[data-sec="' + name + '"]');
        return el;
    }

    function buildDetails(panel) {
        panel.innerHTML =
            '<div class="d-head"><div class="d-title"><div class="d-name" data-sec="name"></div><div class="d-state" data-sec="state"></div></div>' +
            '<button class="icon-btn" data-dact="close" type="button">' + WD.icon("close") + '</button></div>' +
            '<div class="d-body">' +
            '<div class="d-actions" data-sec="actions"></div>' +
            '<div class="d-progress"><div data-sec="progress"></div><canvas class="segments" data-sec="segments"></canvas></div>' +
            '<div data-sec="error"></div>' +
            '<div class="d-section" data-sec="live"></div>' +
            '<div class="d-section" data-sec="info"></div>' +
            '<div class="d-section" data-sec="files"></div>' +
            '</div>';
        panel.querySelector('[data-dact="close"]').title = T("action/close", "Close");
    }

    function kv(rows) {
        return '<dl class="kv">' + rows.filter(Boolean).map(function (r) {
            if (r.copy !== undefined || r.open) {
                var btn = r.open ? '<button class="icon-btn" data-dact="open" type="button" title="' + WD.esc(T("action/showFolder", "Show in folder")) + '">' + WD.icon("folder") + '</button>' :
                    '<button class="icon-btn" data-dact="copy" data-copy="' + WD.esc(r.copy) + '" type="button" title="' + WD.esc(T("action/copy", "Copy")) + '">' + WD.icon("copy") + '</button>';
                return '<dt>' + WD.esc(r.k) + '</dt><dd class="link"><span>' + WD.esc(r.v) + '</span>' + btn + '</dd>';
            }
            return '<dt>' + WD.esc(r.k) + '</dt><dd>' + WD.esc(r.v) + '</dd>';
        }).join("") + '</dl>';
    }

    function actionButtons(t) {
        var b = [];
        var btn = function (act, icon, label, cls) {
            b.push('<button class="btn ' + (cls || "ghost") + ' small" data-dact="' + act + '" type="button">' + WD.icon(icon) + '<span>' + WD.esc(label) + '</span></button>');
        };
        if (t.state === "running" || t.state === "queued") {
            btn("pause", "pause", T("action/pause", "Pause"));
        }
        if (t.state === "paused") {
            btn("resume", "play", T("action/resume", "Resume"), "primary");
        }
        if (t.state === "failed") {
            btn("resume", "retry", T("action/retry", "Retry"), "primary");
        }
        if (t.state === "seeding") {
            btn("stopSeeding", "stop", T("action/stopSeeding", "Stop seeding"));
        }
        btn("folder", "folder", T("action/showFolder", "Show in folder"));
        btn("remove", "trash", T("action/remove", "Remove"));
        return b.join("");
    }

    function renderDetails() {
        var panel = document.getElementById("details");
        var t = S.selected ? S.byId[S.selected] : null;
        if (S.selected && !t && S.loaded) {
            S.selected = null;
        }
        var open = !!(t && S.detailsOpen);
        panel.classList.toggle("open", open);
        panel.setAttribute("aria-hidden", open ? "false" : "true");
        if (!t) {
            return;
        }
        if (panel._id !== t.id) {
            buildDetails(panel);
            panel._id = t.id;
        }
        setText(section(panel, "name"), t.name || T("info/unnamed", "Waiting for the name..."));
        setText(section(panel, "state"), stateLabel(t) + (t.phase && t.state === "running" && t.phase !== "downloading" ? " · " + infoParts(t)[0].text : ""));
        setHTML(section(panel, "actions"), actionButtons(t));

        var pct = progressOf(t);
        var sub = t.state === "completed" ? WD.bytes(t.size) : sizeText(t);
        setHTML(section(panel, "progress"),
            '<div class="big"><b>' + (pct >= 0 ? (pct >= 100 ? "100" : pct.toFixed(1)) + "%" : "...") + '</b><span>' + WD.esc(sub) + '</span></div>' +
            '<div class="bar' + (pct < 0 && t.state === "running" ? " indeterminate" : "") + '" style="height:6px"><i style="width:' + (pct >= 0 ? Math.min(pct, 100) : 0) + '%;' + barColor(t) + '"></i></div>');
        drawSegments(section(panel, "segments"), t);

        var showError = t.error && (t.state === "failed" || t.state === "queued");
        setHTML(section(panel, "error"), showError ? '<div class="d-error">' + WD.esc(t.error) + '</div>' : "");

        var live = [];
        if (t.state === "running") {
            live.push({ k: T("detail/speed", "Speed"), v: WD.speed(t.speed) });
            if (t.eta >= 0 && t.speed > 0) {
                live.push({ k: T("detail/left", "Time left"), v: WD.duration(t.eta) });
            }
            if (t.kind !== "torrent") {
                live.push({ k: T("detail/connections", "Connections"), v: String(t.connections || 0) });
            }
        }
        if (t.torrent) {
            if (t.state === "running" || t.state === "seeding") {
                live.push({ k: T("detail/upSpeed", "Upload speed"), v: WD.speed(t.upSpeed) });
                live.push({ k: T("detail/peers", "Peers"), v: T("info/peersSeeds", "{peers} peers, {seeds} seeds", { peers: t.torrent.peers, seeds: t.torrent.seeds }) });
            }
            live.push({ k: T("detail/uploaded", "Uploaded"), v: WD.bytes(t.torrent.uploaded) });
            live.push({ k: T("detail/ratio", "Ratio"), v: t.torrent.ratio.toFixed(2) + (t.torrent.seedRatio > 0 ? " / " + t.torrent.seedRatio : "") });
            if (t.state === "seeding" && t.torrent.seedUntil) {
                live.push({ k: T("detail/seedUntil", "Seeds until"), v: WD.date(t.torrent.seedUntil) });
            }
        }
        setHTML(section(panel, "live"), live.length ? '<h4>' + WD.esc(T("detail/transfer", "Transfer")) + '</h4>' + kv(live) : "");

        var info = [];
        if (t.url) {
            info.push({ k: T("detail/link", "Link"), v: t.url, copy: t.url });
        }
        info.push({ k: T("detail/folder", "Folder"), v: t.folder, open: true });
        info.push({ k: T("detail/size", "Size"), v: t.size >= 0 ? WD.bytes(t.size) + (t.size >= 1024 ? " (" + t.size.toLocaleString() + " B)" : "") : T("detail/unknown", "Not known yet") });
        info.push({ k: T("detail/type", "Type"), v: kindName(t) });
        if (t.kind === "http") {
            info.push({ k: T("detail/resume", "Can resume"), v: t.resumable ? T("detail/yes", "Yes") : T("detail/no", "No") });
        }
        info.push({ k: T("detail/added", "Added"), v: WD.date(t.created) });
        if (t.finished && (t.state === "completed" || t.state === "seeding" || t.state === "failed")) {
            info.push({ k: T("detail/finished", "Finished"), v: WD.date(t.finished) });
        }
        if (t.checksum) {
            var ck = t.checksumOk === true ? T("detail/checksumOk", "matches") : (t.checksumOk === false ? T("detail/checksumBad", "does not match") : T("detail/checksumWait", "checked when complete"));
            info.push({ k: T("detail/checksum", "Checksum"), v: t.checksum.split(":")[0].toUpperCase() + ", " + ck });
        }
        if (t.torrent && t.torrent.infoHash) {
            info.push({ k: T("detail/infoHash", "Info hash"), v: t.torrent.infoHash, copy: t.torrent.infoHash });
        }
        if (t.headers && t.headers.length) {
            info.push({ k: T("detail/headers", "Headers"), v: t.headers.join(", ") });
        }
        if (t.hasLogin) {
            info.push({ k: T("detail/login", "Login"), v: T("detail/loginSaved", "Saved until the download completes") });
        }
        if (t.attempts) {
            info.push({ k: T("detail/attempts", "Retries"), v: String(t.attempts) });
        }
        setHTML(section(panel, "info"), '<h4>' + WD.esc(T("detail/info", "Information")) + '</h4>' + kv(info));
        renderFiles(section(panel, "files"), t);
    }

    function barColor(t) {
        var c = { completed: "var(--ok)", seeding: "var(--seed)", failed: "var(--danger)", paused: "var(--faint)", queued: "var(--faint)" }[t.state];
        return c ? "background:" + c : "";
    }

    function kindName(t) {
        return {
            http: T("kind/http", "Web link"),
            ftp: T("kind/ftp", "FTP"),
            sftp: T("kind/sftp", "SFTP"),
            torrent: t.url ? T("kind/magnet", "BitTorrent (magnet link)") : T("kind/torrent", "BitTorrent (.torrent file)")
        }[t.kind] || t.kind;
    }

    function drawSegments(canvas, t) {
        var segs = t.segments || [];
        var show = t.kind === "http" && t.size > 0 && segs.length > 0 && t.state !== "completed";
        canvas.style.display = show ? "" : "none";
        if (!show) {
            return;
        }
        var dpr = window.devicePixelRatio || 1;
        var w = canvas.clientWidth || 300, h = canvas.clientHeight || 12;
        if (canvas.width !== Math.round(w * dpr)) {
            canvas.width = Math.round(w * dpr);
            canvas.height = Math.round(h * dpr);
        }
        var ctx = canvas.getContext("2d");
        var css = getComputedStyle(document.body);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = css.getPropertyValue("--track").trim() || "#e7eaf0";
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = t.state === "running" ? (css.getPropertyValue("--accent").trim() || "#1679d8") : (css.getPropertyValue("--faint").trim() || "#a3a9b4");
        segs.forEach(function (s) {
            if (s.done <= 0) {
                return;
            }
            var x = s.start / t.size * w;
            var x2 = (s.start + s.done) / t.size * w;
            ctx.fillRect(x, 0, Math.max(1, x2 - x), h);
        });
        //Borders between ranges
        ctx.fillStyle = css.getPropertyValue("--panel").trim() || "#fff";
        segs.forEach(function (s) {
            if (s.start > 0) {
                ctx.fillRect(s.start / t.size * w - 0.5, 0, 1, h);
            }
        });
    }

    function renderFiles(el, t) {
        var files = t.torrent && t.torrent.files;
        if (!files || files.length === 0) {
            el._sig = null;
            if (t.kind === "torrent" && t.state !== "completed") {
                setHTML(el, '<h4>' + WD.esc(T("detail/files", "Files")) + '</h4><div class="hint">' + WD.esc(T("detail/filesWait", "The files are listed once the torrent's details arrive.")) + '</div>');
            } else {
                setHTML(el, "");
            }
            return;
        }
        var pending = S.pendingFiles[t.id];
        var editable = t.state !== "completed" && t.state !== "seeding";
        var sig = t.id + "|" + editable + "|" + files.map(function (f) {
            var on = pending ? pending.indexOf(f.index) >= 0 : f.selected;
            return f.index + ":" + (on ? 1 : 0);
        }).join(",");
        if (el._sig !== sig) {
            el._sig = sig;
            el._html = null;
            var chosen = 0, chosenSize = 0;
            var rows = files.map(function (f) {
                var on = pending ? pending.indexOf(f.index) >= 0 : f.selected;
                if (on) {
                    chosen++;
                    chosenSize += f.size;
                }
                return '<label class="file' + (on ? "" : " off") + '" data-index="' + f.index + '">' +
                    '<input type="checkbox" ' + (on ? "checked " : "") + (editable ? "" : "disabled ") + 'data-findex="' + f.index + '">' +
                    '<span class="ico">' + WD.icon(WD.fileIcon(f.path)) + '</span>' +
                    '<div class="f-main"><div class="f-name" title="' + WD.esc(f.path) + '">' + WD.esc(f.path) + '</div>' +
                    '<div class="f-sub"><span class="f-size"></span><div class="bar"><i></i></div></div></div></label>';
            });
            el.innerHTML = '<div class="file-head"><h4>' + WD.esc(T("detail/filesCount", "Files ({n} of {total} chosen, {size})", { n: chosen, total: files.length, size: WD.bytes(chosenSize) })) + '</h4>' +
                (editable ? '<button class="btn ghost small" data-dact="allFiles" type="button">' + WD.esc(T("detail/allFiles", "All")) + '</button>' : "") +
                '</div><div class="files">' + rows.join("") + '</div>';
        }
        files.forEach(function (f) {
            var row = el.querySelector('[data-index="' + f.index + '"]');
            if (!row) {
                return;
            }
            setText(row.querySelector(".f-size"), WD.bytes(f.done) + " / " + WD.bytes(f.size));
            row.querySelector(".bar i").style.width = (f.size > 0 ? Math.min(100, f.done / f.size * 100) : 100) + "%";
        });
    }

    var filesTimer = null;
    function changeFiles(t, index, on) {
        var current = S.pendingFiles[t.id] || t.torrent.files.filter(function (f) { return f.selected; }).map(function (f) { return f.index; });
        current = current.filter(function (i) { return i !== index; });
        if (on) {
            current.push(index);
        }
        if (current.length === 0) {
            WD.toast(T("error/chooseOne", "Choose at least one file"), "error");
            var filesEl = document.querySelector('#details [data-sec="files"]');
            if (filesEl) {
                filesEl._sig = null;
            }
            renderDetails();
            return;
        }
        S.pendingFiles[t.id] = current;
        renderDetails();
        clearTimeout(filesTimer);
        filesTimer = setTimeout(function () {
            var files = S.pendingFiles[t.id];
            WD.api("setFiles", { id: t.id, files: files }, function () {
                delete S.pendingFiles[t.id];
                WD.refreshSoon();
            }, function (msg) {
                delete S.pendingFiles[t.id];
                WD.toast(msg, "error");
                WD.refreshSoon();
            });
        }, 700);
    }

    /*
        Context menu
    */
    function openMenu(t, x, y) {
        var menu = document.getElementById("ctxMenu");
        var items = [];
        var add = function (op, icon, label, cls) {
            items.push('<button type="button" data-mop="' + op + '" class="' + (cls || "") + '"><span class="ico">' + WD.icon(icon) + '</span><span>' + WD.esc(label) + '</span></button>');
        };
        var p = primaryAction(t);
        if (p.op !== "folder") {
            add(p.op, p.icon, p.title);
        }
        add("folder", "folder", T("action/showFolder", "Show in folder"));
        if (t.url) {
            add("copy", "copy", T("action/copyLink", "Copy link"));
        }
        if (t.state === "queued" || t.state === "paused" || t.state === "running") {
            items.push("<hr>");
            add("top", "totop", T("action/top", "Move to the top of the queue"));
            add("bottom", "tobottom", T("action/bottom", "Move to the bottom of the queue"));
        }
        items.push("<hr>");
        add("details", "info", T("action/details", "Details"));
        add("remove", "trash", T("action/removeMenu", "Remove..."), "danger");
        menu.innerHTML = items.join("");
        menu._task = t.id;
        menu.classList.add("show");
        var r = menu.getBoundingClientRect();
        var left = Math.min(x, window.innerWidth - r.width - 8);
        var top = y + r.height > window.innerHeight - 8 ? Math.max(8, y - r.height) : y;
        menu.style.left = Math.max(8, left) + "px";
        menu.style.top = top + "px";
    }

    function closeMenu() {
        document.getElementById("ctxMenu").classList.remove("show");
    }
    WD.closeMenu = closeMenu;

    /*
        Events
    */
    function bind() {
        var listEl = document.getElementById("list");
        listEl.addEventListener("click", function (e) {
            var row = e.target.closest(".row");
            if (!row) {
                return;
            }
            var t = S.byId[row.dataset.id];
            if (!t) {
                return;
            }
            var btn = e.target.closest("[data-act]");
            if (btn) {
                e.stopPropagation();
                var act = btn.dataset.act;
                if (act === "more") {
                    var r = btn.getBoundingClientRect();
                    S.selected = t.id;
                    render();
                    openMenu(t, r.right - 200, r.bottom + 4);
                } else if (act === "folder") {
                    WD.showInFolder(t);
                } else {
                    WD.run(primaryAction(t).op, t);
                }
                return;
            }
            select(t.id, S.selected === t.id ? !S.detailsOpen : true);
        });
        listEl.addEventListener("dblclick", function (e) {
            var row = e.target.closest(".row");
            if (row && !e.target.closest("[data-act]")) {
                var t = S.byId[row.dataset.id];
                if (t && (t.state === "completed" || t.state === "seeding")) {
                    WD.showInFolder(t);
                }
            }
        });
        listEl.addEventListener("contextmenu", function (e) {
            var row = e.target.closest(".row");
            if (!row) {
                return;
            }
            e.preventDefault();
            var t = S.byId[row.dataset.id];
            if (t) {
                S.selected = t.id;
                render();
                openMenu(t, e.clientX, e.clientY);
            }
        });

        document.getElementById("ctxMenu").addEventListener("click", function (e) {
            var b = e.target.closest("[data-mop]");
            if (!b) {
                return;
            }
            var t = S.byId[this._task];
            closeMenu();
            if (t) {
                WD.run(b.dataset.mop, t);
            }
        });
        document.addEventListener("mousedown", function (e) {
            if (!e.target.closest("#ctxMenu")) {
                closeMenu();
            }
        });
        window.addEventListener("blur", closeMenu);
        window.addEventListener("resize", closeMenu);
        document.getElementById("content").addEventListener("scroll", closeMenu);

        var panel = document.getElementById("details");
        panel.addEventListener("click", function (e) {
            var t = S.byId[S.selected];
            var b = e.target.closest("[data-dact]");
            if (!b || !t) {
                return;
            }
            var a = b.dataset.dact;
            if (a === "close") {
                closeDetails();
            } else if (a === "copy") {
                WD.copy(b.dataset.copy);
            } else if (a === "open") {
                WD.showInFolder(t);
            } else if (a === "allFiles") {
                S.pendingFiles[t.id] = t.torrent.files.map(function (f) { return f.index; });
                changeFiles(t, -1, false);
            } else {
                WD.run(a, t);
            }
        });
        panel.addEventListener("change", function (e) {
            var cb = e.target.closest("[data-findex]");
            var t = S.byId[S.selected];
            if (cb && t && t.torrent) {
                changeFiles(t, parseInt(cb.dataset.findex, 10), cb.checked);
            }
        });

        document.querySelectorAll("#filters a").forEach(function (a) {
            a.addEventListener("click", function (e) {
                e.preventDefault();
                document.querySelectorAll("#filters a").forEach(function (x) { x.classList.remove("active"); });
                a.classList.add("active");
                S.filter = a.dataset.filter;
                document.getElementById("app").classList.remove("menu-open");
                render();
            });
        });
        var search = document.getElementById("search");
        search.placeholder = T("search/placeholder", "Search downloads");
        search.addEventListener("input", function () {
            S.search = search.value.trim();
            render();
        });

        var newDl = function () { WD.openAdd({}); };
        document.getElementById("btnNew").addEventListener("click", newDl);
        document.getElementById("btnNewMobile").addEventListener("click", newDl);
        document.getElementById("btnNewEmpty").addEventListener("click", newDl);
        document.getElementById("btnSettings").addEventListener("click", function () {
            document.getElementById("app").classList.remove("menu-open");
            WD.openSettings();
        });
        document.getElementById("btnResumeAll").addEventListener("click", function () { WD.act("resumeAll", {}); });
        document.getElementById("btnPauseAll").addEventListener("click", function () { WD.act("pauseAll", {}); });
        document.getElementById("btnClear").addEventListener("click", function () {
            WD.api("clear", { which: "finished" }, function (n) {
                WD.toast(n > 0 ? T("toast/cleared", "Removed {n} finished downloads from the list", { n: n }) : T("toast/nothingToClear", "There are no finished downloads to clear"), "ok");
                WD.refreshSoon();
            });
        });
        document.getElementById("btnMenu").addEventListener("click", function () {
            document.getElementById("app").classList.toggle("menu-open");
        });
        document.getElementById("scrim").addEventListener("click", function () {
            document.getElementById("app").classList.remove("menu-open");
        });

        document.addEventListener("keydown", onKey);
        document.addEventListener("paste", onPaste);
        bindDrop();
    }

    function typing(e) {
        var el = e.target;
        return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
    }

    function onKey(e) {
        if (e.key === "Escape") {
            if (document.getElementById("ctxMenu").classList.contains("show")) {
                closeMenu();
                return;
            }
            if (WD.closeTopModal && WD.closeTopModal()) {
                return;
            }
            if (S.detailsOpen) {
                closeDetails();
            }
            return;
        }
        if (typing(e) || (WD.modalOpen && WD.modalOpen())) {
            return;
        }
        var t = S.selected ? S.byId[S.selected] : null;
        if (e.key === "Delete" && t) {
            e.preventDefault();
            WD.openRemove(t);
        } else if (e.key === " " && t) {
            e.preventDefault();
            var p = primaryAction(t);
            if (p.op !== "folder") {
                WD.run(p.op, t);
            }
        } else if (e.key === "Enter" && t) {
            select(t.id, !S.detailsOpen);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            var rows = Array.prototype.slice.call(document.querySelectorAll("#list .row"));
            if (rows.length === 0) {
                return;
            }
            e.preventDefault();
            var i = rows.findIndex(function (r) { return r.dataset.id === S.selected; });
            i = e.key === "ArrowDown" ? Math.min(rows.length - 1, i + 1) : Math.max(0, i < 0 ? 0 : i - 1);
            select(rows[i].dataset.id, false);
            rows[i].scrollIntoView({ block: "nearest" });
        }
    }

    // extractLinks finds the downloadable links in a piece of text.
    WD.extractLinks = function (text) {
        var out = [];
        String(text || "").split(/[\s"'<>]+/).forEach(function (part) {
            part = part.trim();
            if (/^(https?|ftps?|sftp):\/\/\S+$/i.test(part) || /^magnet:\?\S+$/i.test(part)) {
                if (out.indexOf(part) < 0) {
                    out.push(part);
                }
            }
        });
        return out;
    };

    function onPaste(e) {
        if (typing(e) || (WD.modalOpen && WD.modalOpen())) {
            return;
        }
        var text = (e.clipboardData || window.clipboardData).getData("text");
        var links = WD.extractLinks(text);
        if (links.length > 0) {
            e.preventDefault();
            WD.openAdd({ links: links });
        }
    }

    function bindDrop() {
        var overlay = document.getElementById("dropOverlay");
        var depth = 0;
        var wanted = function (e) {
            var types = e.dataTransfer && e.dataTransfer.types ? Array.prototype.slice.call(e.dataTransfer.types) : [];
            return types.indexOf("Files") >= 0 || types.indexOf("text/uri-list") >= 0 || types.indexOf("text/plain") >= 0;
        };
        window.addEventListener("dragenter", function (e) {
            if (!wanted(e)) {
                return;
            }
            e.preventDefault();
            depth++;
            overlay.classList.add("show");
        });
        window.addEventListener("dragover", function (e) {
            if (wanted(e)) {
                e.preventDefault();
            }
        });
        window.addEventListener("dragleave", function () {
            depth = Math.max(0, depth - 1);
            if (depth === 0) {
                overlay.classList.remove("show");
            }
        });
        window.addEventListener("drop", function (e) {
            depth = 0;
            overlay.classList.remove("show");
            if (!wanted(e)) {
                return;
            }
            e.preventDefault();
            var dt = e.dataTransfer;
            if (dt.files && dt.files.length > 0) {
                var f = dt.files[0];
                if (/\.torrent$/i.test(f.name) || f.type === "application/x-bittorrent") {
                    WD.readTorrentFile(f);
                } else {
                    WD.toast(T("error/notTorrent", "Only .torrent files can be dropped here"), "error");
                }
                return;
            }
            var links = WD.extractLinks(dt.getData("text/uri-list") + "\n" + dt.getData("text/plain"));
            if (links.length > 0) {
                WD.openAdd({ links: links });
            }
        });
    }

    /*
        Start
    */
    function paintIcons(root) {
        (root || document).querySelectorAll(".ico[data-icon]").forEach(function (el) {
            el.innerHTML = WD.icon(el.dataset.icon);
        });
    }
    WD.paintIcons = paintIcons;

    function applyTheme() {
        if (typeof ao_module_getSystemThemeColor === "function") {
            try {
                ao_module_getSystemThemeColor(function (c) {
                    document.body.classList.toggle("dark", c !== "whiteTheme");
                });
            } catch (e) {}
        }
        if (typeof ao_module_onThemeChanged === "function") {
            ao_module_onThemeChanged(function (theme) {
                document.body.classList.toggle("dark", theme === "dark");
            });
        }
    }

    function start() {
        paintIcons();
        bind();
        WD.initDialogs();
        WD.refresh();
        WD.loadSettings(function () {
            //A .torrent file opened with this app
            var input = typeof ao_module_loadInputFiles === "function" ? ao_module_loadInputFiles() : null;
            if (input && input.length > 0) {
                var f = input[0];
                WD.openAdd({ torrentPath: f.filepath, torrentName: f.filename });
            }
        });
    }

    $(function () {
        applyTheme();
        if (typeof applocale === "undefined" || !applocale) {
            start();
            return;
        }
        applocale.init("locale/web_downloader.json", function () {
            applocale.translate();
            start();
        }, start);
    });
})();
