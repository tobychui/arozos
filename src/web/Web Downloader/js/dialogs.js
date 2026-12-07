/*
    Web Downloader - dialogs: new download, settings and remove
*/

(function () {
    var T = function (k, f, v) { return WD.T(k, f, v); };
    var $id = function (id) { return document.getElementById(id); };

    //Largest .torrent file sent from this computer: the request also carries
    //it base64 encoded, and the server reads at most 10 MB of form data
    var MAX_UPLOAD = 7 * 1024 * 1024;

    /*
        Modal helpers
    */
    var stack = [];

    function openModal(id) {
        var m = $id(id);
        m.classList.add("show");
        stack = stack.filter(function (x) { return x !== id; });
        stack.push(id);
        WD.closeMenu();
    }

    function closeModal(id) {
        $id(id).classList.remove("show");
        stack = stack.filter(function (x) { return x !== id; });
        if (id === "addModal") {
            resetAdd();
        }
    }

    WD.modalOpen = function () {
        return stack.length > 0;
    };

    WD.closeTopModal = function () {
        if (stack.length === 0) {
            return false;
        }
        closeModal(stack[stack.length - 1]);
        return true;
    };

    /*
        Settings cache
    */
    WD.loadSettings = function (done) {
        WD.api("settings", {}, function (res) {
            WD.state.settings = res;
            if (done) {
                done(res);
            }
        }, function (msg) {
            WD.toast(msg, "error");
            if (done) {
                done(null);
            }
        });
    };

    function maxConnections() {
        var s = WD.state.settings;
        if (!s) {
            return 16;
        }
        if (s.server) {
            return s.server.maxConnections;
        }
        return (s.limits && s.limits.maxConnections) || 16;
    }

    function torrentsAllowed() {
        var s = WD.state.settings;
        if (WD.state.stats && WD.state.stats.torrent === false) {
            return false;
        }
        if (s && s.limits && s.limits.torrentEnabled === false) {
            return false;
        }
        return true;
    }

    /*
        New download
    */
    var add = {
        torrent: null, //{data: base64} or {path: vpath}, plus name
        probeTimer: null,
        probeSeq: 0,
        files: null, //Torrent file list of the preview
        chosen: null //Chosen file indexes
    };

    function resetAdd() {
        add.torrent = null;
        add.files = null;
        add.chosen = null;
        add.probeSeq++;
        clearTimeout(add.probeTimer);
    }

    WD.openAdd = function (opts) {
        opts = opts || {};
        if ($id("addModal").classList.contains("show")) {
            //Already open: add to it
            if (opts.links && opts.links.length) {
                var cur = $id("addLinks").value.trim();
                $id("addLinks").value = (cur ? cur + "\n" : "") + opts.links.join("\n");
            }
            if (opts.torrentData || opts.torrentPath) {
                setTorrent(opts);
            }
            linksChanged();
            return;
        }
        resetAdd();
        var us = WD.state.settings && WD.state.settings.user;
        $id("addLinks").value = (opts.links || []).join("\n");
        $id("addFolder").value = (us && us.folder) || "user:/Download/";
        $id("addName").value = "";
        $id("addName").placeholder = T("add/namePlaceholder", "From the server");
        $id("addConnections").value = (us && us.connections) || 8;
        $id("addConnections").max = maxConnections();
        $id("addConflict").value = "";
        ["addChecksum", "addUser", "addPass", "addReferer", "addUA", "addCookie", "addHeaders"].forEach(function (id) {
            $id(id).value = "";
        });
        $id("addPaused").checked = false;
        $id("addAdvanced").open = false;
        $id("torrentPick").style.display = torrentsAllowed() ? "" : "none";
        $id("addLinks").placeholder = "https://example.com/file.zip\nmagnet:?xt=urn:btih:...";
        setTorrentChip(null);
        if (opts.torrentData || opts.torrentPath) {
            setTorrent(opts);
        }
        openModal("addModal");
        linksChanged();
        setTimeout(function () {
            if (!add.torrent) {
                $id("addLinks").focus();
            }
        }, 50);
    };

    function setTorrentChip(name) {
        $id("torrentChip").hidden = !name;
        $id("torrentChipName").textContent = name || "";
        $id("addLinksField").style.display = name ? "none" : "";
        $id("btnTorrentDrive").style.display = name ? "none" : "";
        $id("btnTorrentUpload").style.display = name ? "none" : "";
    }

    function setTorrent(opts) {
        add.torrent = opts.torrentData ? { data: opts.torrentData, name: opts.torrentName } : { path: opts.torrentPath, name: opts.torrentName || opts.torrentPath.split("/").pop() };
        add.files = null;
        add.chosen = null;
        setTorrentChip(add.torrent.name);
    }

    WD.readTorrentFile = function (file) {
        if (file.size > MAX_UPLOAD) {
            WD.toast(T("error/torrentTooBig", "This .torrent file is too large to send. Put it on your drive and choose it from there."), "error");
            return;
        }
        var reader = new FileReader();
        reader.onload = function () {
            var data = String(reader.result);
            var i = data.indexOf(",");
            WD.openAdd({ torrentData: i >= 0 ? data.slice(i + 1) : data, torrentName: file.name });
        };
        reader.onerror = function () {
            WD.toast(T("error/readFile", "The file could not be read"), "error");
        };
        reader.readAsDataURL(file);
    };

    function currentLinks() {
        return WD.extractLinks($id("addLinks").value);
    }

    function linksChanged() {
        clearTimeout(add.probeTimer);
        var links = currentLinks();
        var single = add.torrent || links.length === 1;
        $id("addNameField").style.display = !add.torrent && links.length <= 1 ? "" : "none";
        if (!add.torrent && links.length === 0) {
            showPreview(null);
            return;
        }
        if (!single) {
            showPreview('<div class="p-top">' + WD.icon("list") + '<div><div class="p-name">' + WD.esc(T("add/manyLinks", "{n} links", { n: links.length })) + '</div><div class="p-sub">' + WD.esc(T("add/manyHint", "Each link becomes its own download.")) + '</div></div></div>');
            return;
        }
        showPreview('<div class="p-top"><div class="spinner"></div><div class="p-sub">' + WD.esc(T("add/checking", "Checking the link...")) + '</div></div>');
        add.probeTimer = setTimeout(probe, add.torrent ? 0 : 500);
    }

    function probeArgs() {
        var args = { url: add.torrent ? "" : (currentLinks()[0] || ""), headers: headers(), username: $id("addUser").value, password: $id("addPass").value };
        if (add.torrent && add.torrent.data) {
            args.torrent = add.torrent.data;
        } else if (add.torrent) {
            args.torrentPath = add.torrent.path;
        }
        return args;
    }

    function probe() {
        var seq = ++add.probeSeq;
        var args = probeArgs();
        if (!args.url && !args.torrent && !args.torrentPath) {
            showPreview(null);
            return;
        }
        WD.api("probe", args, function (res) {
            if (seq !== add.probeSeq) {
                return;
            }
            showProbe(res);
        }, function (msg) {
            if (seq !== add.probeSeq) {
                return;
            }
            showPreview('<div class="p-top">' + WD.icon("alert") + '<div>' + WD.esc(msg) + '</div></div>', true);
        });
    }

    function showPreview(html, error) {
        var p = $id("addPreview");
        if (!html) {
            p.hidden = true;
            p.innerHTML = "";
            return;
        }
        p.hidden = false;
        p.classList.toggle("error", !!error);
        p.innerHTML = html;
    }

    function showProbe(res) {
        var torrent = res.kind === "torrent";
        var sub = [];
        if (res.size >= 0) {
            sub.push(WD.bytes(res.size));
        } else if (!torrent) {
            sub.push(T("add/sizeUnknown", "Size not known"));
        }
        if (torrent) {
            sub.push(T("kind/torrentShort", "BitTorrent"));
            if (res.files && res.files.length) {
                sub.push(T("add/fileCount", "{n} files", { n: realFiles(res.files).length }));
            } else {
                sub.push(T("add/magnetFiles", "files are listed once its details arrive"));
            }
        } else {
            sub.push(res.resumable ? T("add/resumable", "Can resume, several connections") : T("add/notResumable", "One connection, cannot resume"));
        }
        if (!add.torrent && res.name) {
            $id("addName").placeholder = res.name;
        }
        var html = '<div class="p-top">' + WD.icon(WD.fileIcon(res.name, res.kind)) + '<div><div class="p-name">' + WD.esc(res.name || T("info/unnamed", "Waiting for the name...")) + '</div><div class="p-sub">' + WD.esc(sub.join(" · ")) + '</div></div></div>';
        add.files = null;
        add.chosen = null;
        if (torrent && res.files && res.files.length) {
            add.files = res.files;
            add.chosen = realFiles(res.files).map(function (f) { return f.index; });
            html += '<div class="file-head"><h4 class="p-sub" id="addFilesHead"></h4><button class="btn ghost small" type="button" id="addFilesAll">' + WD.esc(T("detail/allFiles", "All")) + '</button><button class="btn ghost small" type="button" id="addFilesNone">' + WD.esc(T("add/noFiles", "None")) + '</button></div><div class="files">' +
                realFiles(res.files).map(function (f) {
                    return '<label class="file"><input type="checkbox" checked data-afile="' + f.index + '"><span class="ico">' + WD.icon(WD.fileIcon(f.path)) + '</span><div class="f-main"><div class="f-name" title="' + WD.esc(f.path) + '">' + WD.esc(f.path) + '</div><div class="f-sub">' + WD.esc(WD.bytes(f.size)) + '</div></div></label>';
                }).join("") + '</div>';
        }
        showPreview(html);
        updateFilesHead();
    }

    function realFiles(files) {
        var out = [];
        files.forEach(function (f, i) {
            if (f.path) {
                out.push({ index: i, path: f.path, size: f.size });
            }
        });
        return out;
    }

    function updateFilesHead() {
        var head = $id("addFilesHead");
        if (!head || !add.files) {
            return;
        }
        var size = 0;
        add.chosen.forEach(function (i) { size += add.files[i].size; });
        head.textContent = T("add/filesChosen", "{n} of {total} files, {size}", { n: add.chosen.length, total: realFiles(add.files).length, size: WD.bytes(size) });
        document.querySelectorAll("[data-afile]").forEach(function (cb) {
            cb.closest(".file").classList.toggle("off", !cb.checked);
        });
    }

    function headers() {
        var h = {};
        $id("addHeaders").value.split(/\r?\n/).forEach(function (line) {
            var i = line.indexOf(":");
            if (i > 0) {
                h[line.slice(0, i).trim()] = line.slice(i + 1).trim();
            }
        });
        if ($id("addReferer").value.trim()) {
            h.Referer = $id("addReferer").value.trim();
        }
        if ($id("addUA").value.trim()) {
            h["User-Agent"] = $id("addUA").value.trim();
        }
        if ($id("addCookie").value.trim()) {
            h.Cookie = $id("addCookie").value.trim();
        }
        return h;
    }

    function submitAdd() {
        var links = currentLinks();
        if (!add.torrent && links.length === 0) {
            WD.toast($id("addLinks").value.trim() ? T("error/noValidLink", "These are not links that can be downloaded") : T("error/noLink", "Paste a link first"), "error");
            $id("addLinks").focus();
            return;
        }
        if (add.chosen && add.chosen.length === 0) {
            WD.toast(T("error/chooseOne", "Choose at least one file"), "error");
            return;
        }
        var args = probeArgs();
        delete args.url;
        args.urls = add.torrent ? [] : links;
        args.folder = $id("addFolder").value.trim();
        args.name = (!add.torrent && links.length === 1) ? $id("addName").value.trim() : "";
        args.connections = parseInt($id("addConnections").value, 10) || 0;
        args.conflict = $id("addConflict").value;
        args.checksum = $id("addChecksum").value.trim();
        args.paused = $id("addPaused").checked;
        if (add.chosen && add.files && add.chosen.length < realFiles(add.files).length) {
            args.files = add.chosen;
        }
        var btn = $id("btnAddGo");
        btn.disabled = true;
        WD.api("add", args, function (res) {
            btn.disabled = false;
            var added = res.added || [];
            var failed = res.failed || [];
            if (added.length > 0) {
                WD.select(added[0].id, false);
                WD.refreshSoon();
                WD.nudgeDesktop();
            }
            if (failed.length === 0) {
                closeModal("addModal");
                WD.toast(added.length === 1 ? T("toast/added", "Added {name}", { name: added[0].name || "" }) : T("toast/addedMany", "Added {n} downloads", { n: added.length }), "ok");
                return;
            }
            //Keep the links that failed in the dialog
            if (!add.torrent) {
                $id("addLinks").value = failed.map(function (f) { return f.url; }).join("\n");
                linksChanged();
            }
            WD.toast(failed.length === 1 ? failed[0].error : T("error/someFailed", "{n} links could not be added: {error}", { n: failed.length, error: failed[0].error }), "error");
        }, function (msg) {
            btn.disabled = false;
            WD.toast(msg, "error");
        });
    }

    function chooseFolder(input) {
        if (typeof ao_module_openFileSelector !== "function") {
            return;
        }
        ao_module_openFileSelector(function (files) {
            if (files && files.length > 0) {
                var p = files[0].filepath;
                input.value = p.replace(/\/?$/, "/");
            }
        }, input.value || "user:/", "folder", false, { path_memory_key: "downloadFolder" });
    }

    /*
        Settings
    */
    WD.openSettings = function () {
        WD.loadSettings(function (s) {
            if (!s) {
                return;
            }
            var u = s.user;
            $id("setFolder").value = u.folder;
            $id("setActive").value = u.maxActive;
            $id("setConnections").value = u.connections;
            $id("setConnections").max = maxConnections();
            WD.rateToField(u.speedLimit, $id("setSpeed"), $id("setSpeedUnit"));
            $id("setRetry").value = u.autoRetry;
            $id("setConflict").value = u.conflict;
            $id("setNotify").checked = u.notify;
            $id("setRatio").value = u.seedRatio;
            $id("setHours").value = u.seedHours;
            $id("setNoSeed").checked = !!u.noSeed;
            seedLimitsChanged();
            var note = $id("torrentNote");
            note.hidden = torrentsAllowed();
            note.className = "note warn";
            note.textContent = (s.serverStats && s.serverStats.torrentError) || T("settings/torrentOff", "BitTorrent is turned off on this server.");
            $id("tabServer").style.display = s.admin ? "" : "none";
            if (s.admin) {
                var v = s.server;
                $id("srvActive").value = v.maxActive;
                $id("srvConnections").value = v.maxConnections;
                WD.rateToField(v.maxDownloadRate, $id("srvDown"), $id("srvDownUnit"));
                WD.rateToField(v.maxUploadRate, $id("srvUp"), $id("srvUpUnit"));
                $id("srvTorrent").checked = v.torrentEnabled;
                $id("srvPort").value = v.torrentPort;
                $id("srvUpnp").checked = v.torrentUpnp;
                $id("srvLan").checked = v.torrentLan;
                renderServerStats(s.serverStats || {});
            }
            showTab("downloads");
            openModal("settingsModal");
        });
    };

    function renderServerStats(st) {
        var cells = [
            [String(st.running || 0), T("stats/running", "Downloading")],
            [String(st.queued || 0), T("stats/queued", "Queued")],
            [String(st.seeding || 0), T("stats/seeding", "Seeding")],
            [String(st.users || 0), T("stats/users", "Users with downloads")],
            [WD.speed(st.down || 0), T("stats/down", "Download")],
            [WD.speed(st.up || 0), T("stats/up", "Upload")],
            [st.torrentPort ? String(st.torrentPort) : "-", T("stats/port", "Torrent port in use")]
        ];
        var html = cells.map(function (c) {
            return '<div class="stat"><div class="v">' + WD.esc(c[0]) + '</div><div class="k">' + WD.esc(c[1]) + '</div></div>';
        }).join("");
        if (st.torrentError) {
            html += '<div class="note warn" style="grid-column:1/-1">' + WD.esc(st.torrentError) + '</div>';
        }
        $id("serverStats").innerHTML = html;
    }

    function showTab(name) {
        document.querySelectorAll("#settingsTabs .tab").forEach(function (t) {
            t.classList.toggle("active", t.dataset.tab === name);
        });
        document.querySelectorAll("#settingsModal .tab-page").forEach(function (p) {
            p.classList.toggle("active", p.dataset.page === name);
        });
    }

    function num(id, def) {
        var n = parseFloat($id(id).value);
        return isNaN(n) ? def : n;
    }

    //The ratio and time limits do not apply while seeding is off
    function seedLimitsChanged() {
        var off = $id("setNoSeed").checked;
        $id("seedLimits").classList.toggle("disabled", off);
        $id("setRatio").disabled = off;
        $id("setHours").disabled = off;
    }

    function saveSettings() {
        var s = WD.state.settings;
        if (!s) {
            return;
        }
        var user = {
            folder: $id("setFolder").value.trim(),
            maxActive: Math.round(num("setActive", s.user.maxActive)),
            connections: Math.round(num("setConnections", s.user.connections)),
            speedLimit: WD.fieldToRate($id("setSpeed"), $id("setSpeedUnit")),
            autoRetry: Math.round(num("setRetry", s.user.autoRetry)),
            conflict: $id("setConflict").value,
            seedRatio: Math.min(100, Math.max(0.1, num("setRatio", s.user.seedRatio))),
            seedHours: num("setHours", s.user.seedHours),
            noSeed: $id("setNoSeed").checked,
            notify: $id("setNotify").checked
        };
        var btn = $id("btnSaveSettings");
        btn.disabled = true;
        var finish = function () {
            btn.disabled = false;
            closeModal("settingsModal");
            WD.toast(T("toast/saved", "Settings saved"), "ok");
            WD.loadSettings();
            WD.refreshSoon();
        };
        var fail = function (msg) {
            btn.disabled = false;
            WD.toast(msg, "error");
        };
        WD.api("saveSettings", { settings: user }, function () {
            if (!s.admin) {
                finish();
                return;
            }
            var server = {
                maxActive: Math.round(num("srvActive", s.server.maxActive)),
                maxConnections: Math.round(num("srvConnections", s.server.maxConnections)),
                maxDownloadRate: WD.fieldToRate($id("srvDown"), $id("srvDownUnit")),
                maxUploadRate: WD.fieldToRate($id("srvUp"), $id("srvUpUnit")),
                torrentEnabled: $id("srvTorrent").checked,
                torrentPort: Math.round(num("srvPort", s.server.torrentPort)),
                torrentUpnp: $id("srvUpnp").checked,
                torrentLan: $id("srvLan").checked
            };
            WD.api("saveServerSettings", { settings: server }, finish, fail);
        }, fail);
    }

    /*
        Remove
    */
    var removing = null;

    WD.openRemove = function (t) {
        removing = t;
        var finished = t.state === "completed" || t.state === "seeding";
        $id("removeTitle").textContent = T("remove/title", "Remove download?");
        $id("removeText").textContent = finished ?
            T("remove/textDone", "“{name}” will be removed from the list. The file stays in {folder} unless you also delete it.", { name: t.name, folder: t.folder }) :
            T("remove/textOpen", "“{name}” will be stopped and removed from the list. Its unfinished parts are deleted.", { name: t.name || t.url });
        var files = $id("removeFiles");
        files.checked = false;
        files.closest(".check").style.display = finished || (t.kind === "torrent" && t.done > 0) ? "" : "none";
        openModal("removeModal");
    };

    function submitRemove() {
        if (!removing) {
            return;
        }
        var t = removing;
        var deleteFiles = $id("removeFiles").checked;
        closeModal("removeModal");
        WD.api("remove", { id: t.id, deleteFiles: deleteFiles }, function () {
            if (WD.state.selected === t.id) {
                WD.state.selected = null;
            }
            WD.toast(deleteFiles ? T("toast/removedFiles", "Removed with its files") : T("toast/removed", "Removed from the list"), "ok");
            WD.refreshSoon();
            WD.nudgeDesktop();
        });
    }

    /*
        Wiring
    */
    WD.initDialogs = function () {
        document.querySelectorAll(".modal-back").forEach(function (back) {
            back.addEventListener("mousedown", function (e) {
                if (e.target === back) {
                    closeModal(back.id);
                }
            });
            back.querySelectorAll("[data-close]").forEach(function (b) {
                b.addEventListener("click", function () { closeModal(back.id); });
            });
        });

        $id("addLinks").addEventListener("input", linksChanged);
        $id("addLinks").addEventListener("keydown", function (e) {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                submitAdd();
            }
        });
        ["addUser", "addPass", "addReferer", "addUA", "addCookie", "addHeaders"].forEach(function (id) {
            $id(id).addEventListener("change", function () {
                if (!add.torrent && currentLinks().length === 1) {
                    linksChanged();
                }
            });
        });
        $id("btnAddGo").addEventListener("click", submitAdd);
        $id("setNoSeed").addEventListener("change", seedLimitsChanged);
        $id("btnAddFolder").addEventListener("click", function () { chooseFolder($id("addFolder")); });
        $id("btnSetFolder").addEventListener("click", function () { chooseFolder($id("setFolder")); });
        $id("btnTorrentUpload").addEventListener("click", function () { $id("torrentInput").click(); });
        $id("torrentInput").addEventListener("change", function () {
            var f = this.files && this.files[0];
            this.value = "";
            if (f) {
                WD.readTorrentFile(f);
            }
        });
        $id("btnTorrentDrive").addEventListener("click", function () {
            if (typeof ao_module_openFileSelector !== "function") {
                return;
            }
            ao_module_openFileSelector(function (files) {
                if (files && files.length > 0) {
                    setTorrent({ torrentPath: files[0].filepath, torrentName: files[0].filename });
                    linksChanged();
                }
            }, "user:/", "file", false, { path_memory_key: "torrentFile" });
        });
        $id("torrentChipClear").addEventListener("click", function () {
            add.torrent = null;
            add.files = null;
            add.chosen = null;
            setTorrentChip(null);
            linksChanged();
            $id("addLinks").focus();
        });
        $id("addPreview").addEventListener("change", function (e) {
            var cb = e.target.closest("[data-afile]");
            if (!cb || !add.chosen) {
                return;
            }
            var i = parseInt(cb.dataset.afile, 10);
            add.chosen = add.chosen.filter(function (x) { return x !== i; });
            if (cb.checked) {
                add.chosen.push(i);
            }
            updateFilesHead();
        });
        $id("addPreview").addEventListener("click", function (e) {
            var all = e.target.closest("#addFilesAll"), none = e.target.closest("#addFilesNone");
            if (!all && !none) {
                return;
            }
            add.chosen = all ? realFiles(add.files).map(function (f) { return f.index; }) : [];
            document.querySelectorAll("[data-afile]").forEach(function (cb) { cb.checked = !!all; });
            updateFilesHead();
        });

        document.querySelectorAll("#settingsTabs .tab").forEach(function (t) {
            t.addEventListener("click", function () { showTab(t.dataset.tab); });
        });
        $id("btnSaveSettings").addEventListener("click", saveSettings);
        $id("btnRemoveGo").addEventListener("click", submitRemove);

        //Placeholders and titles that the locale file does not reach
        $id("addChecksum").placeholder = "sha256:...";
        $id("addHeaders").placeholder = "Authorization: Bearer ...";
        $id("addFolder").placeholder = "user:/Download/";
        $id("setFolder").placeholder = "user:/Download/";
    };
})();
