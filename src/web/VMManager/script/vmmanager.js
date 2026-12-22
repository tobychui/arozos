/*
    vmmanager.js

    The VM Manager window: the list of virtual machines, the details of the
    selected one (live preview and stats), the toolbar, the new VM wizard,
    the settings dialog and the readiness checklist. Backend: /system/vm/*
    (src/mod/qemu). The VM screen itself is console.html.
*/
(function () {
    "use strict";
    var t = VMC.t, esc = VMC.esc;

    var S = {
        host: null, presets: [], libs: [],
        vms: [], sel: null, autoSelected: false,
        details: null, detailsFor: null, detailsAt: 0,
        shotBusy: false, shotAt: 0, shotFor: "",
        snaps: [], apps: null, jobKey: "", notes: {}
    };

    // ----------------------------------------------------------- startup ---

    $(function () {
        VMC.applyTheme();
        VMC.initLocale(start);
    });

    function start() {
        bindToolbar();
        bindModals();
        $("#empty-new").on("click", openWizard);
        $("#ready-check, #host-check").on("click", function () {
            var b = $(this).addClass("is-busy");
            loadHost(true).then(refresh).finally(function () { b.removeClass("is-busy"); });
        });
        $("#ready-copy").on("click", function () { copyText($("#ready-cmd").text()); });
        $("#d-preview").on("click", function () { var vm = selVM(); if (vm && VMC.isActive(vm.state)) openScreen(vm); });
        // The sections are redrawn as a whole, so their buttons are bound here once.
        $("#d-sections").on("click", "[data-snap-act]", function () {
            var act = $(this).data("snap-act"), tag = $(this).data("tag");
            if (act === "take") takeSnapshot();
            else if (act === "restore") restoreSnapshot(tag);
            else if (act === "delete") deleteSnapshot(tag);
        });
        $("#d-sections").on("click", "[data-fwd]", function () { publishForward(Number($(this).data("fwd"))); });
        $(document).on("keydown", "#formbox input.fld", function (e) { if (e.key === "Enter") $("#fb-ok").trigger("click"); });
        $(window).on("focus", loadApps);
        loadApps();

        loadHost(false)
            .then(function () { return Promise.all([loadPresets(), loadLibs()]); })
            .then(refresh)
            .catch(function (e) { VMC.toast(e.message, "err"); });
        setInterval(tick, 2000);
        document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
    }

    function tick() {
        if (document.hidden) return;
        refresh();
    }

    function loadHost(probe) {
        return VMC.get("host/info", probe ? { refresh: true } : {}).then(function (h) {
            S.host = h;
            return h;
        });
    }

    function loadPresets() {
        return VMC.get("presets").then(function (p) { S.presets = p || []; });
    }

    function loadLibs() {
        return VMC.get("library/list").then(function (l) { S.libs = l || []; });
    }

    function preset(id) {
        for (var i = 0; i < S.presets.length; i++) {
            if (S.presets[i].id === id) return S.presets[i];
        }
        return null;
    }

    function osName(id) {
        var p = preset(id);
        return t("os/" + id, p ? p.name : id);
    }

    function selVM() {
        for (var i = 0; i < S.vms.length; i++) {
            if (S.vms[i].id === S.sel) return S.vms[i];
        }
        return null;
    }

    // refresh reloads the list and redraws everything that depends on it.
    function refresh() {
        return VMC.get("list").then(function (list) {
            S.vms = list || [];
            // A job started or ended somewhere: details, snapshots and libraries changed.
            var key = S.vms.map(function (v) { return v.id + (v.job ? ":" + v.job.kind + v.job.started + (v.job.done ? "d" : "") : ""); }).join("|");
            if (key !== S.jobKey) {
                if (S.jobKey) {
                    S.detailsAt = 0;
                    loadLibs();
                }
                S.jobKey = key;
            }
            if (S.sel && !selVM()) S.sel = null;
            if (!S.sel && !S.autoSelected && S.vms.length) {
                S.sel = S.vms[0].id;
                S.autoSelected = true;
            }
            renderList();
            renderMain();
            renderStatus();
            updateToolbar();
            var vm = selVM();
            if (vm && (S.detailsFor !== vm.id || Date.now() - S.detailsAt > 5000)) loadDetails(vm.id);
        }).catch(function (e) {
            $("#statusbar").html('<span class="dim">' + esc(e.message) + "</span>");
        });
    }

    function loadDetails(id) {
        var snaps = VMC.get("snapshot/list", { id: id }).catch(function () { return []; });
        return Promise.all([VMC.get("get", { id: id }), snaps]).then(function (r) {
            if (S.sel !== id) return;
            S.details = r[0];
            S.snaps = r[1] || [];
            S.detailsFor = id;
            S.detailsAt = Date.now();
            renderSections();
        }).catch(function () { });
    }

    // loadApps reads the Container Apps list, to show which forwarded ports
    // are published. It stays null where Container Apps is not available.
    function loadApps() {
        $.ajax({ url: "../system/appproxy/admin/list", dataType: "json", cache: false }).done(function (list) {
            S.apps = Array.isArray(list) ? list : null;
            if (S.details) renderSections();
        }).fail(function () { S.apps = null; });
    }

    function select(id) {
        if (S.sel === id) return;
        S.sel = id;
        S.details = null;
        S.detailsFor = null;
        S.shotFor = "";
        $("#d-shot").removeAttr("src");
        renderList();
        renderMain();
        updateToolbar();
        loadDetails(id);
    }

    // ------------------------------------------------------------- list ---

    function renderList() {
        var box = $("#vm-list");
        if (!S.vms.length) {
            box.html('<div class="side-empty">' + esc(t("side/none", "No virtual machines yet.")) + "</div>");
            return;
        }
        box.html(S.vms.map(function (vm) {
            var si = VMC.stateInfo(vm.state);
            if (vm.job && !vm.job.done) si = [jobLabel(vm.job), "blue"];
            else if (vm.broken) si = [t("state/broken", "Could not be created"), "red"];
            return '<div class="vm-item' + (vm.id === S.sel ? " active" : "") + '" data-id="' + esc(vm.id) + '">' +
                VMC.osBadge(vm.osType) +
                '<div class="vm-meta"><div class="vm-name">' + esc(vm.name) + '</div>' +
                '<div class="vm-sub"><span class="dot ' + si[1] + '"></span>' + esc(si[0]) + "</div></div></div>";
        }).join(""));
        box.find(".vm-item").on("click", function () { select($(this).data("id")); })
            .on("dblclick", function () {
                var vm = selVM();
                if (!vm) return;
                if (VMC.isActive(vm.state)) openScreen(vm);
                else if (vm.state === "off" || vm.state === "crashed") power("start");
            });
    }

    // ------------------------------------------------------------- main ---

    function show(view) {
        ["#ready-view", "#empty-view", "#detail-view"].forEach(function (v) { $(v).toggleClass("hidden", v !== view); });
    }

    function renderMain() {
        if (S.host && !S.host.ready) {
            renderReady();
            show("#ready-view");
            return;
        }
        var vm = selVM();
        if (!vm) {
            show("#empty-view");
            return;
        }
        show("#detail-view");
        renderDetail(vm);
    }

    // Hints of the readiness checklist by problem code; {cmd} is the install command.
    var HINTS = {
        "qemu-missing": ["hint/run", "Run on the server: {cmd}"],
        "qemu-img-missing": ["hint/run", "Run on the server: {cmd}"],
        "no-uefi": ["hint/run", "Run on the server: {cmd}"],
        "no-swtpm": ["hint/run", "Run on the server: {cmd}"],
        "qemu-old": ["hint/upgrade", "Upgrade the operating system or install a newer QEMU."],
        "devices-missing": ["hint/devices", "Install the matching QEMU module packages, or run: {cmd}"],
        "kvm-not-built": ["hint/kvmNotBuilt", "Install your distribution's standard QEMU package."],
        "kvm-missing": ["hint/kvmMissing", "Turn on Intel VT-x or AMD-V in the BIOS / UEFI setup, or enable nested virtualization if this server is itself a VM."],
        "kvm-denied": ["hint/kvmDenied", "Run {cmd} and restart ArozOS."],
        "runs-as-root": ["hint/runsAsRoot", "Run {cmd} to create the account."],
        "no-secure-boot": ["hint/noSecureBoot", "Install the OVMF package with Secure Boot (ovmf on Debian and Ubuntu)."]
    };

    // problemText translates a checklist line. Lines that carry live values
    // (the QEMU version, this server's OS) have no key and stay as sent.
    function problemText(p) {
        var key = "problem/" + p.code + (p.code === "no-uefi" ? "-" + p.level : "");
        var msg = t(key, p.message);
        var h = HINTS[p.code];
        var hint = h ? t(h[0], h[1], { cmd: S.host ? S.host.installCommand : "" }) : p.hint;
        return [msg, hint];
    }

    function problemList(problems, withOK) {
        var html = (problems || []).map(function (p) {
            var icon = p.level === "error" ? "ic-close" : "ic-warning";
            var txt = problemText(p);
            return '<div class="problem ' + esc(p.level) + '"><i class="ic ' + icon + '"></i><div><div>' + esc(txt[0]) + "</div>" +
                (txt[1] ? '<div class="p-hint">' + esc(txt[1]) + "</div>" : "") + "</div></div>";
        }).join("");
        if (withOK && !(problems || []).length) {
            html = '<div class="problem ok"><i class="ic ic-check"></i><div>' + esc(t("host/allGood", "Everything the VM Manager needs is installed.")) + "</div></div>";
        }
        return html;
    }

    function renderReady() {
        var h = S.host;
        $("#ready-problems").html(problemList(h.problems));
        $("#ready-cmd").text(h.installCommand || "sudo bash installer/install-qemu.sh");
        var unsupported = (h.problems || []).some(function (p) { return p.code === "unsupported"; });
        $("#ready-view .install-box").toggleClass("hidden", unsupported);
    }

    function renderDetail(vm) {
        var si = VMC.stateInfo(vm.state);
        $("#d-badge").html(VMC.osBadge(vm.osType, "big"));
        $("#d-name").text(vm.name);
        $("#d-state").attr("class", "pill " + si[1]).text(si[0]);
        $("#d-uptime").text(VMC.isActive(vm.state) && vm.uptimeSec ? t("detail/uptime", "Up {time}", { time: VMC.fmtDuration(vm.uptimeSec) }) : "");
        renderBanners(vm);
        renderLive(vm);
        updatePreview(vm);
        if (S.detailsFor === vm.id) renderSections();
    }

    function banner(kind, icon, html, actions) {
        return '<div class="msg ' + kind + '"><i class="ic ' + icon + '"></i><div class="msg-body">' + html + "</div>" +
            (actions ? '<div class="msg-actions">' + actions + "</div>" : "") + "</div>";
    }

    function jobLabel(job) {
        var pct = Math.floor(job.progress);
        switch (job.kind) {
            case "import": return t("job/importing", "Importing disk {pct}%", { pct: pct });
            case "snapshot": return t("job/snapshotShort", "Taking a snapshot");
            case "restore": return t("job/restoreShort", "Restoring a snapshot");
            case "delete-snapshot": return t("job/unsnapShort", "Deleting a snapshot");
            case "clone": return t("job/cloneShort", "Copying {pct}%", { pct: pct });
            case "build": return t("job/buildShort", "Being created {pct}%", { pct: pct });
            case "export": return t("job/exportShort", "Exporting {pct}%", { pct: pct });
        }
        return t("job/busy", "Busy");
    }

    function jobIcon(job) {
        return { "import": "ic-storage", snapshot: "ic-camera", restore: "ic-restore", "delete-snapshot": "ic-delete", clone: "ic-clone", build: "ic-import", "export": "ic-export" }[job.kind] || "ic-info";
    }

    function jobText(job) {
        var v = { name: job.name, file: job.kind === "export" ? job.result : job.file, pct: Math.floor(job.progress) };
        switch (job.kind) {
            case "import": return t("job/importingLong", "Importing a disk image into {file}: {pct}%. The VM can start once it is done.", v);
            case "snapshot": return t("job/snapshotLong", "Taking the snapshot \"{name}\". A running VM stops for a moment while its memory is saved.", v);
            case "restore": return t("job/restoreLong", "Going back to the snapshot \"{name}\".", v);
            case "delete-snapshot": return t("job/unsnapLong", "Deleting the snapshot \"{name}\".", v);
            case "clone": return t("job/cloneLong", "Copying this VM to \"{name}\": {pct}%. It can start again once the copy is done.", v);
            case "build": return job.name ? t("job/buildCopy", "Being created as a copy of \"{name}\": {pct}%.", v) : t("job/buildImport", "Being imported from {file}: {pct}%.", v);
            case "export": return t("job/exportLong", "Exporting to {file}: {pct}%. The VM can start again once it is done.", v);
        }
        return t("job/busy", "Busy");
    }

    function jobFailText(job) {
        var v = { error: job.error };
        switch (job.kind) {
            case "import": return t("job/failed", "The disk import did not finish: {error}", v);
            case "snapshot": return t("job/snapshotFailed", "The snapshot could not be taken: {error}", v);
            case "restore": return t("job/restoreFailed", "The snapshot could not be restored: {error}", v);
            case "delete-snapshot": return t("job/unsnapFailed", "The snapshot could not be deleted: {error}", v);
            case "clone": return t("job/cloneFailed", "The copy did not finish: {error}", v);
            case "export": return t("job/exportFailed", "The export did not finish: {error}", v);
        }
        return job.error;
    }

    function snapName(tag) {
        var s = (S.snaps || []).filter(function (x) { return x.tag === tag; })[0];
        return s ? s.name : tag;
    }

    function renderBanners(vm) {
        var out = [];
        if (vm.error) {
            out.push(banner("err", "ic-warning", esc(vm.error), '<button class="btn sm" data-act="log">' + esc(t("tb/log", "Log")) + "</button>"));
        }
        (vm.warnings || []).forEach(function (w) { out.push(banner("warn", "ic-warning", esc(w))); });
        if (vm.state === "io-error") {
            out.push(banner("err", "ic-warning", esc(t("banner/ioError", "QEMU paused this VM because the server could not write to its disk, usually because the disk is full. Free some space on the server, then resume the VM.")),
                '<button class="btn sm" data-act="resume">' + esc(t("tb/resume", "Resume")) + "</button>"));
        }
        if (vm.state === "shutting-down" && vm.shutdownSince && Date.now() / 1000 - vm.shutdownSince > 60) {
            var agentOn = S.details && S.details.agent && S.details.agent.connected;
            out.push(banner("warn", "ic-warning", esc(t("banner/slowShutdown", "The guest has not turned off yet. Some systems ignore the power button while they start up, or ask the user first. You can power it off at once, but unsaved work inside it is lost.")) +
                (agentOn ? "" : "<br>" + esc(t("banner/agentTip", "Tip: install the QEMU guest agent in the VM (qemu-guest-agent on Linux, the VirtIO guest tools on Windows). Shut down then asks the system itself, without any dialog."))),
                '<button class="btn sm danger" data-act="poweroff">' + esc(t("tb/poweroff", "Power off")) + "</button>"));
        }
        var job = vm.job;
        if (vm.broken) {
            out.push(banner("err", "ic-warning", esc(t("banner/broken", "This VM could not be created: {error} Nothing of it is left on the server; delete it from the list.", { error: job ? job.error : "" })),
                '<button class="btn sm" data-act="delete">' + esc(t("tb/delete", "Delete")) + "</button>"));
        } else if (job && !job.done) {
            out.push(banner("info", jobIcon(job), esc(jobText(job)) +
                '<div class="bar" style="margin-top:6px"><div style="width:' + Math.max(2, job.progress) + '%"></div></div>'));
        } else if (job && job.error) {
            out.push(banner("err", "ic-warning", esc(jobFailText(job))));
        } else if (job && job.kind === "export" && Date.now() / 1000 - job.started < 3600) {
            out.push(banner("ok", "ic-check", esc(t("job/exported", "Exported to {file}.", { file: job.result }))));
        }
        (S.notes[vm.id] || []).forEach(function (w) { out.push(banner("warn", "ic-info", esc(w))); });
        if (vm.resume && !VMC.isActive(vm.state) && !(job && !job.done)) {
            out.push(banner("info", "ic-restore", esc(t("banner/resume", "When it starts, this VM continues from the snapshot \"{name}\", where it was running then.", { name: snapName(vm.resume) })),
                '<button class="btn sm" data-act="discard">' + esc(t("banner/discard", "Start fresh instead")) + "</button>"));
        }
        var html = out.join("");
        var box = $("#d-banners");
        if (box.data("html") === html) return;
        box.data("html", html).html(html);
        box.find("[data-act=delete]").on("click", deleteVM);
        box.find("[data-act=discard]").on("click", discardState);
        box.find("[data-act=log]").on("click", openLog);
        box.find("[data-act=resume]").on("click", function () { power("resume"); });
        box.find("[data-act=poweroff]").on("click", function () { power("poweroff"); });
    }

    function renderLive(vm) {
        var active = VMC.isActive(vm.state);
        var cpu = active ? Math.min(100, vm.cpuPercent || 0) : 0;
        $("#l-cpu").text(active ? t("live/cpuVal", "{pct}% of {n} CPUs", { pct: cpu.toFixed(0), n: vm.cores }) : t("live/cpuOff", "{n} CPUs", { n: vm.cores }));
        $("#l-cpu-bar").css("width", cpu + "%");
        var memAlloc = vm.memoryMiB * 1048576;
        var used = active ? vm.memoryUsed || 0 : 0;
        $("#l-mem").text(active ? VMC.fmtBytes(used) + " / " + VMC.fmtMiB(vm.memoryMiB) : VMC.fmtMiB(vm.memoryMiB));
        $("#l-mem-bar").css("width", Math.min(100, used / memAlloc * 100) + "%");
        $("#l-disk").text(active ? t("live/diskVal", "read {r}, write {w}", { r: VMC.fmtRate(vm.diskReadBps), w: VMC.fmtRate(vm.diskWriteBps) }) : "-");
        var accel = vm.accel || (S.host && S.host.kvm ? "kvm" : "tcg");
        var accelText = accel === "kvm" ? t("live/kvm", "KVM (hardware)") : t("live/tcg", "Software emulation (slow)");
        $("#l-accel").text(accelText).css("color", accel === "kvm" ? "" : "var(--amber-text)");
    }

    function updatePreview(vm) {
        var off = $("#d-preview-off"), img = $("#d-shot");
        if (!VMC.isActive(vm.state)) {
            off.text(vm.state === "crashed" ? t("state/crashed", "Stopped unexpectedly") : vm.state === "starting" ? t("state/starting", "Starting") : t("preview/off", "Powered off"));
            var key = vm.id + ":off";
            if (S.shotFor !== key) {
                // The last frame the VM showed, if there is one.
                S.shotFor = key;
                img.hide().off("load error").on("load", function () { img.show(); }).on("error", function () { img.hide(); });
                img.attr("src", VMC.url("screenshot?id=" + encodeURIComponent(vm.id) + "&w=640&t=" + Date.now()));
            }
            return;
        }
        off.text(vm.state === "paused" ? t("state/paused", "Paused") : "");
        if (S.shotFor !== vm.id) {
            S.shotFor = vm.id;
            S.shotAt = 0;
        }
        if (S.shotBusy || Date.now() - S.shotAt < 1800) return;
        S.shotBusy = true;
        var next = new Image();
        var id = vm.id;
        next.onload = function () {
            S.shotBusy = false;
            S.shotAt = Date.now();
            if (S.sel === id) img.attr("src", next.src).show();
        };
        next.onerror = function () { S.shotBusy = false; S.shotAt = Date.now(); };
        next.src = VMC.url("screenshot?id=" + encodeURIComponent(id) + "&w=640&t=" + Date.now());
    }

    // Sections of the selected VM, from its full definition.
    function renderSections() {
        var d = S.details;
        if (!d) return;
        var c = d.config;
        var yes = t("common/yes", "Yes"), no = t("common/no", "No");
        var sec = function (icon, title, rows, extra) {
            return '<div class="card sec"><h4><i class="ic ' + icon + '"></i>' + esc(title) + '</h4><div class="kv">' +
                rows.map(function (r) { return '<div class="k">' + esc(r[0]) + '</div><div class="v">' + r[1] + "</div>"; }).join("") +
                "</div>" + (extra || "") + "</div>";
        };
        var lib = S.libs.filter(function (l) { return l.id === d.status.library; })[0];

        var general = [
            [t("sec/osType", "Type"), esc(osName(c.osType))],
            [t("sec/library", "Stored in"), esc(lib ? libName(lib) : d.status.library)],
            [t("sec/created", "Created"), esc(new Date(c.createdAt * 1000).toLocaleString() + " (" + c.createdBy + ")")],
            [t("sec/autostart", "Start with ArozOS"), c.autostart ? yes : no]
        ];
        if (d.agent) {
            general.push([t("sec/agent", "Guest agent"), d.agent.connected
                ? esc(t("sec/agentOn", "Connected")) + (d.agent.os ? " (" + esc(d.agent.os) + ")" : "")
                : '<span class="dim">' + esc(t("sec/agentOff", "Not running in the VM")) + "</span>"]);
        }
        var fw = c.firmware === "uefi" ? "UEFI" + (c.secureBoot ? ", " + t("sec/secureBoot", "Secure Boot") : "") : "BIOS";
        var system = [
            [t("sec/cpus", "Processors"), esc(c.cpu.cores)],
            [t("sec/memory", "Memory"), esc(VMC.fmtMiB(c.memoryMiB))],
            [t("sec/firmware", "Firmware"), esc(fw)],
            [t("sec/tpm", "TPM 2.0"), c.tpm ? yes : no],
            [t("sec/boot", "Starts from"), esc(bootFirst(c) === "cd" ? t("boot/cd", "CD drive, then hard disk") : t("boot/disk", "Hard disk, then CD drive"))]
        ];
        var display = [
            [t("sec/adapter", "Graphics"), esc(adapterName(c.display.adapter))],
            [t("sec/screen", "Screen"), esc(t("sec/screenBrowser", "In the browser, through ArozOS"))]
        ];
        var storage = [];
        (d.disks || []).forEach(function (disk, i) {
            var size = disk.error ? esc(disk.error) : esc(t("sec/diskSize", "{size}, {used} used", { size: VMC.fmtBytes(disk.virtualSize), used: VMC.fmtBytes(disk.actualSize) }));
            storage.push([t("sec/disk", "Disk {n}", { n: i + 1 }) + " (" + busName(disk.bus, true) + ")", size]);
        });
        (c.cdroms || []).forEach(function (cd, i) {
            storage.push([t("sec/cd", "CD drive {n}", { n: i + 1 }), cd.vpath ? '<span title="' + esc(cd.vpath) + '">' + esc(VMC.discName(cd.vpath)) + "</span>" : '<span class="dim">' + esc(t("sec/cdEmpty", "Empty")) + "</span>"]);
        });
        if (!storage.length) storage.push([t("sec/storage", "Storage"), '<span class="dim">' + esc(t("sec/noStorage", "No disks")) + "</span>"]);

        var net = [];
        if (c.network.enabled) {
            net.push([t("sec/netMode", "Connection"), esc(t("sec/nat", "NAT (shares this server's connection)"))]);
            net.push([t("sec/nic", "Adapter"), esc(nicName(c.network.model, true))]);
            net.push([t("sec/mac", "MAC address"), '<span class="mono">' + esc(c.network.mac) + "</span>"]);
            if (d.agent && d.agent.ips && d.agent.ips.length) {
                net.push([t("sec/ips", "Addresses in the VM"), '<span class="mono">' + d.agent.ips.map(esc).join("<br>") + "</span>"]);
            }
            (c.network.forwards || []).forEach(function (f, i) {
                net.push([f.name || t("sec/forward", "Port forward"), esc(forwardText(f)) + publishButton(f, i)]);
            });
        } else {
            net.push([t("sec/netMode", "Connection"), '<span class="dim">' + esc(t("sec/netOff", "No network")) + "</span>"]);
        }

        var html = sec("ic-info", t("sec/general", "General"), general) +
            sec("ic-cpu", t("sec/system", "System"), system) +
            sec("ic-screen", t("sec/display", "Display"), display) +
            sec("ic-storage", t("sec/storage", "Storage"), storage) +
            sec("ic-network", t("sec/network", "Network"), net);
        if (c.description) {
            html += '<div class="card sec"><h4><i class="ic ic-edit"></i>' + esc(t("sec/description", "Description")) + '</h4><div class="desc">' + esc(c.description) + "</div></div>";
        }
        html += snapshotSection(d);
        var box = $("#d-sections");
        if (box.data("html") !== html) box.data("html", html).html(html);
    }

    // snapshotSection lists the snapshots, newest first, with what each can do now.
    function snapshotSection(d) {
        var vm = selVM();
        var st = vm ? vm.state : d.status.state;
        var active = VMC.isActive(st);
        var busy = !!(vm && ((vm.job && !vm.job.done) || vm.broken));
        var steady = st === "off" || st === "crashed" || st === "running" || st === "paused" || st === "io-error";
        var list = (S.snaps || []).slice().reverse();
        var dis = function (off, why) { return off ? ' disabled title="' + esc(why || "") + '"' : ""; };
        var rows = list.map(function (s) {
            var tags = s.live ? '<span class="tag blue">' + esc(t("snap/withMemory", "With memory")) + "</span>"
                : '<span class="tag">' + esc(t("snap/disksOnly", "Disks only")) + "</span>";
            if (s.resumes) tags += '<span class="tag amber">' + esc(t("snap/resumes", "Continues from here")) + "</span>";
            if (!s.restorable) tags += '<span class="tag red" title="' + esc(t("snap/missingTip", "Not in: {files}", { files: s.missing.join(", ") })) + '">' + esc(t("snap/damaged", "Cannot be restored")) + "</span>";
            var sub = new Date(s.createdAt * 1000).toLocaleString() + " · " + s.createdBy +
                (s.memoryBytes ? " · " + t("snap/memory", "{size} of memory", { size: VMC.fmtBytes(s.memoryBytes) }) : "");
            var why = !s.restorable ? t("snap/missingTip", "Not in: {files}", { files: s.missing.join(", ") })
                : active && !s.liveRestore ? t("snap/powerOffFirst", "Power off the VM to go back to this snapshot") : "";
            var canRestore = !busy && steady && s.restorable && (!active || s.liveRestore);
            return '<div class="snap"><i class="ic ic-camera"></i><div class="s-main"><div class="s-name">' + esc(s.name) + tags + "</div>" +
                '<div class="s-sub">' + esc(sub) + "</div>" + (s.description ? '<div class="s-desc">' + esc(s.description) + "</div>" : "") + "</div>" +
                '<div class="s-act"><button class="btn sm" data-snap-act="restore" data-tag="' + esc(s.tag) + '"' + dis(!canRestore, why) + '><i class="ic ic-restore"></i>' + esc(t("snap/restore", "Restore")) + "</button>" +
                '<button class="btn sm" data-snap-act="delete" data-tag="' + esc(s.tag) + '"' + dis(busy || !steady) + '><i class="ic ic-delete"></i>' + esc(t("tb/delete", "Delete")) + "</button></div></div>";
        }).join("");
        if (!rows) rows = '<div class="snap-empty">' + esc(t("snap/none", "No snapshots yet. A snapshot keeps the state of the VM, so you can go back to it later: before an update, say, or before trying something risky.")) + "</div>";
        return '<div class="card sec wide"><h4><i class="ic ic-camera"></i>' + esc(t("sec/snapshots", "Snapshots")) +
            '<button class="btn sm h-act" data-snap-act="take"' + dis(busy || !steady) + '><i class="ic ic-add"></i>' + esc(t("snap/take", "Take snapshot")) + "</button></h4>" +
            '<div class="snaps">' + rows + "</div></div>";
    }

    // appFor finds the Container App that publishes a forwarded port.
    function appFor(f) {
        if (!S.apps) return null;
        var want = ["127.0.0.1:" + f.hostPort, "localhost:" + f.hostPort, (f.bind || "") + ":" + f.hostPort];
        return S.apps.filter(function (a) { return want.indexOf(String(a.Target || "").toLowerCase()) >= 0; })[0] || null;
    }

    function publishButton(f, i) {
        if (!S.apps || f.proto !== "tcp") return "";
        var app = appFor(f);
        if (app) {
            return '<div class="fwd-act"><a class="btn xs" href="../app/' + encodeURIComponent(app.Slug) + '/" target="_blank"><i class="ic ic-publish"></i>' +
                esc(t("pub/open", "Open app \"{name}\"", { name: app.Name })) + "</a></div>";
        }
        return '<div class="fwd-act"><button class="btn xs" data-fwd="' + i + '" title="' + esc(t("pub/tip", "Make this web port an app every user can open and pin, through the ArozOS address")) + '"><i class="ic ic-publish"></i>' +
            esc(t("pub/publish", "Publish as app")) + "</button></div>";
    }

    function baseName(p) { return String(p).split("/").pop(); }

    function libName(l) {
        return l.default ? t("lib/default", "Default (system folder)") : l.name;
    }

    function bootFirst(c) {
        var cd = 999, disk = 999;
        (c.cdroms || []).forEach(function (x) { if (x.boot > 0 && x.boot < cd) cd = x.boot; });
        (c.disks || []).forEach(function (x) { if (x.boot > 0 && x.boot < disk) disk = x.boot; });
        return cd < disk ? "cd" : "disk";
    }

    function adapterName(a) {
        return { std: t("display/std", "Standard VGA"), virtio: t("display/virtio", "VirtIO GPU"), ramfb: t("display/ramfb", "Simple framebuffer") }[a] || a;
    }

    function busName(b, short) {
        if (short) return { sata: "SATA", virtio: "VirtIO", scsi: "SCSI" }[b] || b;
        return {
            sata: t("bus/sata", "SATA (works in every system)"),
            virtio: t("bus/virtio", "VirtIO (fastest; Windows needs drivers)"),
            scsi: t("bus/scsi", "VirtIO SCSI")
        }[b] || b;
    }

    function nicName(m, short) {
        if (short) return { e1000e: "Intel e1000e", virtio: "VirtIO", rtl8139: "Realtek RTL8139" }[m] || m;
        return {
            e1000e: t("nic/e1000e", "Intel e1000e (works in every system)"),
            virtio: t("nic/virtio", "VirtIO (fastest; Windows needs drivers)"),
            rtl8139: t("nic/rtl8139", "Realtek RTL8139 (very old systems)")
        }[m] || m;
    }

    function forwardText(f) {
        var where = f.bind === "0.0.0.0" ? t("fwd/all", "whole network") : t("fwd/local", "this server only");
        return t("fwd/text", "{proto} port {host} on this server to {guest} in the VM ({where})",
            { proto: f.proto.toUpperCase(), host: f.hostPort, guest: f.guestPort, where: where });
    }

    // -------------------------------------------------------- status bar ---

    function renderStatus() {
        var h = S.host;
        if (!h) return;
        var parts = [];
        if (h.qemuVersion) parts.push("QEMU " + esc(h.qemuVersion));
        parts.push(h.kvm ? esc(t("status/kvmOn", "KVM acceleration on")) : '<span style="color:var(--amber-text)">' + esc(t("status/kvmOff", "No KVM: software emulation")) + "</span>");
        parts.push(esc(t("status/host", "{n} CPU threads, {mem} memory", { n: h.cpuThreads, mem: VMC.fmtMiB(h.memoryMiB) })));
        var running = S.vms.filter(function (v) { return VMC.isActive(v.state); });
        var mem = running.reduce(function (a, v) { return a + v.memoryMiB; }, 0);
        parts.push(esc(t("status/running", "{n} running, using {mem}", { n: running.length, mem: VMC.fmtMiB(mem) })));
        var warnings = (h.problems || []).length;
        var html = parts.map(function (p) { return "<span>" + p + "</span>"; }).join("") + '<span class="sb-fill"></span>' +
            '<a id="sb-host"><i class="ic ' + (warnings ? "ic-warning" : "ic-info") + '"></i>' +
            esc(warnings ? t("status/notes", "{n} notes about this server", { n: warnings }) : t("status/hostInfo", "About this server")) + "</a>";
        $("#statusbar").html(html);
        $("#sb-host").css("color", warnings ? "" : "var(--dim)").on("click", openHostView);
    }

    function openHostView() {
        var h = S.host;
        var facts = [
            ["QEMU", h.qemuVersion ? h.qemuVersion + " (" + h.qemuPath + ")" : "-"],
            ["qemu-img", h.qemuImgVersion || "-"],
            [t("host/accel", "Acceleration"), h.kvm ? "KVM" : t("live/tcg", "Software emulation (slow)")],
            [t("host/firmware", "UEFI firmware"), h.uefi ? (h.secureBoot ? t("host/uefiSB", "Yes, with Secure Boot") : t("common/yes", "Yes")) : t("common/no", "No")],
            ["TPM (swtpm)", h.swtpmVersion || t("common/no", "No")],
            [t("host/machine", "Machine type"), h.machine || "-"],
            [t("host/runAs", "QEMU runs as"), h.root ? (h.runAs || "root") : t("host/sameUser", "the ArozOS account")],
            [t("host/drivers", "Driver discs"), (h.driverDiscs || []).length ? h.driverDiscs.join(", ") : t("host/noDrivers", "None (optional, for Windows VirtIO drivers)")]
        ];
        $("#host-body").html('<div class="problems">' + problemList(h.problems, true) + "</div>" +
            '<div class="kv">' + facts.map(function (f) { return '<div class="k">' + esc(f[0]) + '</div><div class="v">' + esc(f[1]) + "</div>"; }).join("") + "</div>" +
            ((h.problems || []).length ? '<div class="install-box"><div class="lbl">' + esc(t("ready/runThis", "Run this command on the server (in its terminal or over SSH), from the ArozOS folder:")) +
                '</div><div class="cmd"><code>' + esc(h.installCommand) + "</code></div></div>" : "") +
            ((h.driverDiscs || []).length ? "" : '<div class="note" style="margin-top:12px">' + esc(t("host/driversHint", "To add the Windows VirtIO driver disc, run on the server from the ArozOS folder:")) +
                '</div><div class="cmd"><code>' + esc(h.installCommand + " --virtio-win system/vm/drivers") + "</code></div>"));
        openModal("#hostview");
    }

    // ----------------------------------------------------------- toolbar ---

    function bindToolbar() {
        $("#tb-new").on("click", openWizard);
        $("#tb-start").on("click", function () { power("start"); });
        $("#tb-screen").on("click", function () { var vm = selVM(); if (vm) openScreen(vm); });
        $("#tb-pause").on("click", function () {
            var vm = selVM();
            if (vm) power(vm.state === "running" ? "pause" : "resume");
        });
        $("#tb-shutdown").on("click", function () { power("shutdown"); });
        $("#tb-poweroff").on("click", function () { power("poweroff"); });
        $("#tb-reset").on("click", function () { power("reset"); });
        $("#tb-settings").on("click", openSettings);
        $("#tb-log").on("click", openLog);
        $("#tb-delete").on("click", deleteVM);
        $("#tb-import").on("click", importVM);
        $("#tb-snapshot").on("click", takeSnapshot);
        $("#tb-clone").on("click", cloneVM);
        $("#tb-export").on("click", exportVM);
        $("#tb-refresh").on("click", function () {
            S.detailsAt = 0;
            Promise.all([loadHost(true), loadLibs()]).then(refresh);
        });
    }

    function en(sel, on) { $(sel).prop("disabled", !on); }

    function updateToolbar() {
        var vm = selVM(), st = vm ? vm.state : "";
        var ready = !!(S.host && S.host.ready);
        var busy = !!(vm && vm.job && !vm.job.done);
        var broken = !!(vm && vm.broken);
        var off = st === "off" || st === "crashed";
        en("#tb-new", ready);
        en("#tb-import", ready);
        en("#tb-start", vm && ready && !busy && !broken && off);
        en("#tb-snapshot", vm && ready && !busy && !broken && (off || st === "running" || st === "paused"));
        en("#tb-clone", vm && ready && !busy && !broken && off);
        en("#tb-export", vm && ready && !busy && !broken && off);
        en("#tb-screen", vm && VMC.isActive(st));
        en("#tb-pause", vm && (st === "running" || st === "paused" || st === "io-error"));
        var resume = st === "paused" || st === "io-error";
        $("#tb-pause .ic").toggleClass("ic-pause", !resume).toggleClass("ic-start", resume);
        $("#tb-pause-label").text(resume ? t("tb/resume", "Resume") : t("tb/pause", "Pause"));
        en("#tb-shutdown", vm && (st === "running" || st === "paused"));
        en("#tb-poweroff", vm && VMC.isActive(st));
        en("#tb-reset", vm && (st === "running" || st === "shutting-down"));
        en("#tb-settings", vm && !broken);
        en("#tb-log", !!vm);
        en("#tb-delete", vm && !busy && (st === "off" || st === "crashed"));
    }

    var VERB = {
        start: ["toast/started", "{name} is starting."],
        shutdown: ["toast/shutdown", "Sent the power button to {name}."],
        poweroff: ["toast/poweroff", "{name} is powered off."],
        reset: ["toast/reset", "{name} was reset."],
        pause: ["toast/paused", "{name} is paused."],
        resume: ["toast/resumed", "{name} continues."]
    };

    function power(action, force) {
        var vm = selVM();
        if (!vm) return;
        var go = function () {
            return VMC.post("power", { id: vm.id, action: action, force: force ? "true" : "" }).then(function (r) {
                var v = VERB[action];
                if (action === "shutdown" && r && r.method === "agent") v = ["toast/shutdownAgent", "Asked {name} to shut down through its guest agent."];
                VMC.toast(t(v[0], v[1], { name: vm.name }), "ok");
                S.detailsAt = 0;
                refresh();
            }).catch(function (e) {
                if (action === "start" && !force && /not enough memory/i.test(e.message)) {
                    confirmBox({
                        title: t("confirm/memoryTitle", "Not enough free memory"),
                        html: "<p>" + esc(e.message) + "</p><p>" + esc(t("confirm/memoryText", "Starting anyway can make the server and every VM slow, or make the server stop VMs. Start anyway?")) + "</p>",
                        ok: t("confirm/startAnyway", "Start anyway"), danger: true
                    }).then(function (r) { if (r.ok) power("start", true); });
                    return;
                }
                VMC.toast(e.message, "err");
                refresh();
            });
        };
        if (action === "poweroff") {
            confirmBox({
                title: t("confirm/poweroffTitle", "Power off {name}?", { name: vm.name }),
                html: "<p>" + esc(t("confirm/poweroffText", "This is like pulling the power plug: anything not saved inside the virtual machine is lost. To let the guest shut down by itself, use Shut down instead.")) + "</p>",
                ok: t("tb/poweroff", "Power off"), danger: true
            }).then(function (r) { if (r.ok) go(); });
            return;
        }
        if (action === "reset") {
            confirmBox({
                title: t("confirm/resetTitle", "Reset {name}?", { name: vm.name }),
                html: "<p>" + esc(t("confirm/resetText", "The virtual machine restarts at once, like pressing a reset button. Anything not saved inside it is lost.")) + "</p>",
                ok: t("tb/reset", "Reset"), danger: true
            }).then(function (r) { if (r.ok) go(); });
            return;
        }
        go();
    }

    function openScreen(vm) {
        // The VM id goes in the hash: the screen window keeps one instance per VM with it.
        var page = "console.html#" + encodeURIComponent(vm.id);
        if (typeof ao_module_virtualDesktop !== "undefined" && ao_module_virtualDesktop) {
            ao_module_newfw({
                url: "VMManager/" + page,
                width: 1040, height: 830, minWidth: 480, minHeight: 360,
                appicon: "VMManager/img/icon.svg",
                title: vm.name + " - " + t("screen/title", "Screen")
            });
        } else {
            window.open(page, "_blank");
        }
    }

    function deleteVM() {
        var vm = selVM();
        if (!vm) return;
        confirmBox({
            title: t("confirm/deleteTitle", "Delete {name}?", { name: vm.name }),
            html: "<p>" + esc(t("confirm/deleteText", "The virtual machine and everything installed in it are deleted. This cannot be undone. Installation discs (ISO files) in your files are not touched.")) + "</p>",
            check: t("confirm/keepDisks", "Keep the virtual disk files (only the settings are deleted)"),
            ok: t("tb/delete", "Delete"), danger: true
        }).then(function (r) {
            if (!r.ok) return;
            VMC.post("delete", { id: vm.id, keepDisks: r.checked ? "true" : "" }).then(function () {
                VMC.toast(t("toast/deleted", "{name} was deleted.", { name: vm.name }), "ok");
                S.sel = null;
                refresh();
                loadLibs();
            }).catch(function (e) { VMC.toast(e.message, "err"); });
        });
    }

    function openLog() {
        var vm = selVM();
        if (!vm) return;
        $("#log-title").text(t("log/title", "QEMU log of {name}", { name: vm.name }));
        var load = function () {
            $("#log-text").text(t("common/loading", "Loading..."));
            VMC.get("log", { id: vm.id, lines: 400 }).then(function (r) {
                var el = $("#log-text").text(r.log || t("log/empty", "The log is empty."));
                el.scrollTop(el[0].scrollHeight);
            }).catch(function (e) { $("#log-text").text(e.message); });
        };
        $("#log-refresh").off("click").on("click", load);
        load();
        openModal("#logview");
    }

    // ------------------------------------------------------------ modals ---

    function bindModals() {
        $(document).on("click", ".modal-back [data-close]", function () { closeModal($(this).closest(".modal-back")); });
        $(document).on("keydown", function (e) {
            if (e.key === "Escape") closeModal($(".modal-back:not(.hidden)").last());
        });
    }

    function openModal(sel) { $(sel).removeClass("hidden"); }
    function closeModal(el) { $(el).addClass("hidden").trigger("closed"); }

    // confirmBox resolves {ok, checked}.
    function confirmBox(o) {
        return new Promise(function (resolve) {
            $("#cf-title").text(o.title);
            $("#cf-body").html((o.html || "") + (o.check ? '<label class="check"><input type="checkbox" id="cf-check"><span>' + esc(o.check) + "</span></label>" : ""));
            var ok = $("#cf-ok").text(o.ok || t("common/ok", "OK")).toggleClass("danger solid", !!o.danger).toggleClass("primary", !o.danger);
            var done = false;
            var finish = function (r) {
                if (done) return;
                done = true;
                closeModal("#confirm");
                resolve(r);
            };
            ok.off("click").on("click", function () { finish({ ok: true, checked: $("#cf-check").is(":checked") }); });
            $("#confirm").off("closed").on("closed", function () { finish({ ok: false }); });
            openModal("#confirm");
        });
    }

    // formBox shows a small form; o.submit returns a promise, and its error
    // stays in the dialog so the admin can fix the input.
    function formBox(o) {
        $("#fb-title").text(o.title);
        $("#fb-body").html(o.html);
        $("#fb-error").text("");
        var ok = $("#fb-ok").text(o.ok).removeClass("is-busy").prop("disabled", false);
        if (o.onShow) o.onShow($("#fb-body"));
        ok.off("click").on("click", function () {
            if (ok.prop("disabled")) return;
            $("#fb-error").text("");
            ok.addClass("is-busy").prop("disabled", true);
            Promise.resolve().then(o.submit).then(function () { closeModal("#formbox"); })
                .catch(function (e) { $("#fb-error").text(e.message); })
                .finally(function () { ok.removeClass("is-busy").prop("disabled", false); });
        });
        openModal("#formbox");
        setTimeout(function () { $("#fb-body").find("input.fld, textarea.fld").first().trigger("focus"); }, 30);
    }

    function libSelect(id, selected) {
        if (S.libs.length < 2) return "";
        return '<div class="field"><label class="lbl">' + esc(t("lib/where", "Store it in")) + '</label><select class="fld" id="' + id + '">' +
            selectOptions(S.libs.map(function (l) { return [l.id, libName(l) + " (" + t("lib/free", "{size} free", { size: VMC.fmtBytes(l.free) }) + ")"]; }), selected) +
            "</select></div>";
    }

    // ---------------------------------------------------------- snapshots ---

    function takeSnapshot() {
        var vm = selVM();
        if (!vm) return;
        var live = VMC.isActive(vm.state);
        var n = (S.detailsFor === vm.id ? S.snaps.length : 0) + 1;
        formBox({
            title: t("snap/takeTitle", "Take a snapshot of {name}", { name: vm.name }),
            html: '<div class="field"><label class="lbl">' + esc(t("snap/name", "Name")) + '</label><input class="fld" id="fb-name" maxlength="80" value="' + esc(t("snap/defaultName", "Snapshot {n}", { n: n })) + '"></div>' +
                '<div class="field"><label class="lbl">' + esc(t("snap/description", "Description (optional)")) + '</label><textarea class="fld" id="fb-desc" rows="2"></textarea></div>' +
                '<div class="note">' + esc(live
                    ? t("snap/liveNote", "The VM is running, so its memory is saved too: going back to this snapshot continues exactly where the VM is now. The VM stops for a moment while it is saved.")
                    : t("snap/offNote", "The disks and settings are saved as they are now.")) + "</div>",
            ok: t("snap/take", "Take snapshot"),
            submit: function () {
                return VMC.post("snapshot/take", { id: vm.id, name: $("#fb-name").val(), description: $("#fb-desc").val() }).then(function () {
                    VMC.toast(t("toast/snapshot", "Taking the snapshot of {name}...", { name: vm.name }), "ok");
                    refresh();
                });
            }
        });
    }

    function restoreSnapshot(tag) {
        var vm = selVM();
        var s = (S.snaps || []).filter(function (x) { return x.tag === tag; })[0];
        if (!vm || !s) return;
        var text = VMC.isActive(vm.state)
            ? t("snap/restoreLiveText", "{vm} goes back to the moment the snapshot was taken and keeps running from there. Everything since then is lost, unless you take a snapshot of it first.", { vm: vm.name })
            : s.live ? t("snap/restoreResumeText", "The disks of {vm} go back to the snapshot. When you start it, it continues where it was when the snapshot was taken. Changes since then are lost, unless you take a snapshot first.", { vm: vm.name })
                : t("snap/restoreOffText", "The disks and settings of {vm} go back to the snapshot. Changes since then are lost, unless you take a snapshot first.", { vm: vm.name });
        confirmBox({
            title: t("snap/restoreTitle", "Go back to \"{name}\"?", { name: s.name }),
            html: "<p>" + esc(text) + "</p>",
            ok: t("snap/restore", "Restore"), danger: true
        }).then(function (r) {
            if (!r.ok) return;
            VMC.post("snapshot/restore", { id: vm.id, tag: tag }).then(function () { refresh(); }).catch(function (e) { VMC.toast(e.message, "err"); });
        });
    }

    function deleteSnapshot(tag) {
        var vm = selVM();
        var s = (S.snaps || []).filter(function (x) { return x.tag === tag; })[0];
        if (!vm || !s) return;
        confirmBox({
            title: t("snap/deleteTitle", "Delete the snapshot \"{name}\"?", { name: s.name }),
            html: "<p>" + esc(t("snap/deleteText", "The snapshot is removed and its space freed. The VM itself stays as it is now.")) + "</p>",
            ok: t("tb/delete", "Delete"), danger: true
        }).then(function (r) {
            if (!r.ok) return;
            VMC.post("snapshot/delete", { id: vm.id, tag: tag }).then(function () { refresh(); }).catch(function (e) { VMC.toast(e.message, "err"); });
        });
    }

    function discardState() {
        var vm = selVM();
        if (!vm) return;
        VMC.post("snapshot/discard", { id: vm.id }).then(function () {
            VMC.toast(t("toast/discarded", "{name} starts fresh next time.", { name: vm.name }), "ok");
            refresh();
        }).catch(function (e) { VMC.toast(e.message, "err"); });
    }

    // ------------------------------------------- clone, export and import ---

    function cloneVM() {
        var vm = selVM();
        if (!vm) return;
        formBox({
            title: t("clone/title", "Clone {name}", { name: vm.name }),
            html: '<div class="field"><label class="lbl">' + esc(t("clone/name", "Name of the copy")) + '</label><input class="fld" id="fb-name" maxlength="64" value="' +
                esc(t("clone/defaultName", "{name} (copy)", { name: vm.name })) + '"></div>' + libSelect("fb-lib", vm.library) +
                '<div class="note">' + esc(t("clone/note", "A full copy with disks of its own. It gets a new network (MAC) address. Port forwards and snapshots are not copied, so both VMs can run at the same time.")) + "</div>",
            ok: t("clone/ok", "Clone"),
            submit: function () {
                return VMC.post("clone", { id: vm.id, name: $("#fb-name").val(), library: $("#fb-lib").val() || "" }).then(function (r) {
                    VMC.toast(t("toast/cloning", "Copying {name}...", { name: vm.name }), "ok");
                    S.sel = r.id;
                    refresh();
                });
            }
        });
    }

    function radioCards(name, list, selected) {
        return list.map(function (o) {
            return '<div class="radio-card' + (o[0] === selected ? " sel" : "") + '" data-val="' + esc(o[0]) + '"><input type="radio" name="' + name + '"' + (o[0] === selected ? " checked" : "") + ">" +
                "<div><b>" + esc(o[1]) + '</b><div class="note">' + esc(o[2]) + "</div></div></div>";
        }).join("");
    }

    function bindRadioCards(body, onPick) {
        body.find(".radio-card").on("click", function () {
            body.find(".radio-card").removeClass("sel").find("input").prop("checked", false);
            $(this).addClass("sel").find("input").prop("checked", true);
            onPick($(this).data("val"));
        });
    }

    function picker(id, empty) {
        return '<div class="picker"><i class="ic ic-folder"></i><span class="p-name dim" id="' + id + '">' + esc(empty) + '</span><button class="btn sm" id="' + id + '-btn">' + esc(t("common/choose", "Choose...")) + "</button></div>";
    }

    function exportVM() {
        var vm = selVM();
        if (!vm) return;
        var E = { format: "arozvm", folder: "" };
        formBox({
            title: t("export/title", "Export {name}", { name: vm.name }),
            html: '<div class="field">' + radioCards("fb-fmt", [
                ["arozvm", t("export/bundle", "ArozOS bundle (.arozvm)"), t("export/bundleNote", "Everything: disks, snapshots, TPM and settings. To move the VM to another ArozOS server, or to keep it as a backup.")],
                ["ova", t("export/ova", "OVA package (.ova)"), t("export/ovaNote", "For VirtualBox, VMware and other programs: the hardware and the disks as they are now. Snapshots, the TPM and port forwards are left out.")]
            ], E.format) + "</div>" +
                '<div class="field"><label class="lbl">' + esc(t("export/folder", "Save into this folder")) + "</label>" + picker("fb-folder", t("export/noFolder", "No folder chosen")) + "</div>" +
                '<div class="note">' + esc(t("export/note", "The file is as large as the used part of the disks. The VM cannot start until the export is done.")) + "</div>",
            ok: t("export/ok", "Export"),
            onShow: function (body) {
                bindRadioCards(body, function (v) { E.format = v; });
                $("#fb-folder-btn").on("click", function () {
                    VMC.pickFolder("vmexport", function (vpath) {
                        E.folder = vpath;
                        $("#fb-folder").text(vpath).removeClass("dim");
                    });
                });
            },
            submit: function () {
                if (!E.folder) return Promise.reject(new Error(t("export/needFolder", "Choose the folder to save the file in.")));
                return VMC.post("export", { id: vm.id, format: E.format, folder: E.folder }).then(function (r) {
                    VMC.toast(t("toast/exporting", "Exporting to {file}...", { file: r.file }), "ok");
                    refresh();
                });
            }
        });
    }

    function importVM() {
        var I = { vpath: "" };
        formBox({
            title: t("import/title", "Import a virtual machine"),
            html: '<div class="note" style="margin:0 0 12px">' + esc(t("import/intro", "From an .arozvm bundle exported by ArozOS, or an .ova package from VirtualBox, VMware and others.")) + "</div>" +
                '<div class="field"><label class="lbl">' + esc(t("import/file", "File")) + "</label>" + picker("fb-file", t("import/noFile", "No file chosen")) + "</div>" +
                '<div class="field"><label class="lbl">' + esc(t("import/name", "Name (optional)")) + '</label><input class="fld" id="fb-name" maxlength="64" placeholder="' + esc(t("import/namePh", "The name in the file")) + '"></div>' +
                libSelect("fb-lib", "default") +
                '<label class="check"><input type="checkbox" id="fb-start"><span>' + esc(t("import/start", "Start the VM when the import is done")) + "</span></label>",
            ok: t("import/ok", "Import"),
            onShow: function () {
                $("#fb-file-btn").on("click", function () {
                    VMC.pickFile(VMC.PACKAGE_EXTS, "vmimport", function (vpath) {
                        I.vpath = vpath;
                        $("#fb-file").text(VMC.discName(vpath)).attr("title", vpath).removeClass("dim");
                    });
                });
            },
            submit: function () {
                if (!I.vpath) return Promise.reject(new Error(t("import/needFile", "Choose the file to import.")));
                return VMC.post("import", { vpath: I.vpath, library: $("#fb-lib").val() || "", name: $("#fb-name").val(), start: $("#fb-start").is(":checked") ? "true" : "" }).then(function (r) {
                    VMC.toast(t("toast/importVM", "Importing {name}...", { name: r.name }), "ok");
                    if (r.warnings && r.warnings.length) S.notes[r.id] = r.warnings;
                    S.sel = r.id;
                    refresh();
                });
            }
        });
    }

    // publishForward opens Container Apps with the forwarded port filled in.
    function publishForward(i) {
        var vm = selVM(), d = S.details;
        if (!vm || !d) return;
        var f = (d.config.network.forwards || [])[i];
        if (!f) return;
        var host = !f.bind || f.bind === "0.0.0.0" ? "127.0.0.1" : f.bind;
        var page = "ContainerApps/index.html#target=" + encodeURIComponent(host + ":" + f.hostPort) + "&name=" + encodeURIComponent(vm.name + (f.name ? " " + f.name : ""));
        if (typeof ao_module_virtualDesktop !== "undefined" && ao_module_virtualDesktop) {
            ao_module_newfw({ url: page, width: 900, height: 640, appicon: "ContainerApps/img/icon.svg", title: t("pub/appTitle", "Container Apps") });
        } else {
            window.open("../" + page, "_blank");
        }
    }

    function copyText(text) {
        var done = function () { VMC.toast(t("toast/copied", "Copied."), "ok"); };
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text).then(done);
            return;
        }
        var ta = $("<textarea>").val(text).css({ position: "fixed", opacity: 0 }).appendTo("body");
        ta[0].select();
        try { document.execCommand("copy"); done(); } catch (e) { }
        ta.remove();
    }

    // ---------------------------------------------------- shared widgets ---

    // slider draws a range input with green / amber / red zones.
    function slider(id, min, max, step, value, fmt) {
        var pct = function (v) { return ((v - min) / Math.max(1, max - min) * 100).toFixed(1) + "%"; };
        var half = min + (max - min) * 0.5, threeq = min + (max - min) * 0.75;
        var zone = "linear-gradient(to right, var(--ok) 0 " + pct(half) + ", var(--amber) " + pct(half) + " " + pct(threeq) + ", var(--danger) " + pct(threeq) + " 100%)";
        return '<div class="slider-row"><input type="range" id="' + id + '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '">' +
            '<span class="slider-val" id="' + id + '-val">' + esc(fmt(value)) + "</span></div>" +
            '<div class="zone" style="background:' + zone + ';opacity:.55"></div>';
    }

    function bindSlider(id, fmt, onChange) {
        $("#" + id).on("input change", function () {
            var v = parseInt(this.value, 10);
            $("#" + id + "-val").text(fmt(v));
            onChange(v);
        });
    }

    function hostMemMiB() { return S.host ? S.host.memoryMiB : 4096; }
    function hostThreads() { return S.host ? S.host.cpuThreads : 2; }

    function presetOptions(selected) {
        var groups = { windows: t("osgroup/windows", "Windows"), linux: t("osgroup/linux", "Linux"), other: t("osgroup/other", "Other") };
        return Object.keys(groups).map(function (g) {
            var opts = S.presets.filter(function (p) { return p.family === g; });
            if (!opts.length) return "";
            return '<optgroup label="' + esc(groups[g]) + '">' + opts.map(function (p) {
                return '<option value="' + esc(p.id) + '"' + (p.id === selected ? " selected" : "") + ">" + esc(osName(p.id)) + "</option>";
            }).join("") + "</optgroup>";
        }).join("");
    }

    function selectOptions(list, selected) {
        return list.map(function (o) {
            return '<option value="' + esc(o[0]) + '"' + (o[0] === selected ? " selected" : "") + ">" + esc(o[1]) + "</option>";
        }).join("");
    }

    function busChoices(arch, cd) {
        var list = [];
        if (arch === "x86_64") list.push(["sata", busName("sata")]);
        if (!cd) list.push(["virtio", busName("virtio")]);
        list.push(["scsi", busName("scsi")]);
        return list;
    }

    function nicChoices(arch) {
        var list = [["e1000e", nicName("e1000e")], ["virtio", nicName("virtio")]];
        if (arch === "x86_64") list.push(["rtl8139", nicName("rtl8139")]);
        return list;
    }

    function displayChoices(arch) {
        return arch === "x86_64" ? [["std", adapterName("std")], ["virtio", adapterName("virtio")]] : [["virtio", adapterName("virtio")], ["ramfb", adapterName("ramfb")]];
    }

    function pickISO(cb) { VMC.pickFile(["iso"], "iso", cb); }

    // ------------------------------------------------------------ wizard ---

    var W = null;
    var WSTEPS = [["wiz/stepDisc", "Name and disc"], ["wiz/stepHardware", "Memory and processors"], ["wiz/stepDisk", "Hard disk"], ["wiz/stepSummary", "Summary"]];

    function openWizard() {
        if (!S.host || !S.host.ready) return;
        var first = preset("ubuntu") || S.presets[0];
        W = { step: 0, name: "", nameTouched: false, iso: "", isoName: "", guess: null, lib: "default", diskMode: "new", start: true, screen: true, autostart: false };
        applyPreset(first.id);
        loadLibs().then(function () { renderWizard(); });
        renderWizard();
        $("#wiz-error").text("");
        openModal("#wizard");
    }

    function applyPreset(id) {
        var p = preset(id) || S.presets[0];
        W.osType = p.id;
        W.mem = Math.min(p.memoryMiB, Math.max(256, hostMemMiB() - 1024));
        W.cores = Math.min(p.cores, hostThreads());
        W.firmware = p.firmware;
        W.sb = p.secureBoot && S.host.secureBoot;
        W.tpm = p.tpm && !!S.host.swtpmPath;
        W.diskGiB = p.diskGiB;
        W.diskBus = p.diskBus;
        W.netModel = p.netModel;
        W.virtio = false;
        if (!W.nameTouched) W.name = osName(p.id);
    }

    function renderWizard() {
        $("#wiz-steps").html(WSTEPS.map(function (s, i) {
            return '<div class="step ' + (i < W.step ? "done" : i === W.step ? "now" : "") + '">' + esc(t(s[0], s[1])) + "</div>";
        }).join(""));
        $("#wiz-back").toggle(W.step > 0);
        $("#wiz-next").text(W.step === 3 ? t("wiz/create", "Create") : t("wiz/next", "Next"));
        $("#wiz-error").text("");
        [wizDisc, wizHardware, wizDisk, wizSummary][W.step]();
        $("#wiz-back").off("click").on("click", function () { W.step--; renderWizard(); });
        $("#wiz-next").off("click").on("click", wizNext);
    }

    function wizDisc() {
        var p = preset(W.osType);
        var isoHTML = W.iso
            ? '<i class="ic ic-disc"></i><div class="p-name"><b>' + esc(W.isoName) + '</b><div class="note">' + esc(W.guess && W.guess.label ? t("wiz/label", "Disc label: {label}", { label: W.guess.label }) : W.iso) + "</div></div>" +
            '<button class="btn sm" id="wz-iso">' + esc(t("wiz/change", "Change")) + '</button><button class="btn sm" id="wz-noiso">' + esc(t("wiz/remove", "Remove")) + "</button>"
            : '<i class="ic ic-disc"></i><div class="p-name dim">' + esc(t("wiz/noIso", "No disc chosen")) + '</div><button class="btn sm primary" id="wz-iso">' + esc(t("wiz/chooseIso", "Choose ISO file...")) + "</button>";
        var archWarn = "";
        if (W.guess && W.guess.arch && S.host && W.guess.arch !== S.host.arch) {
            archWarn = banner("warn", "ic-warning", esc(t("wiz/archMismatch", "This disc seems to be for {disc} computers, but this server is {host}. It will most likely not start.", { disc: W.guess.arch, host: S.host.arch })));
        }
        var guessed = W.guess && W.guess.osType === W.osType ? '<div class="note">' + esc(t("wiz/detected", "Detected from the disc.")) + "</div>" : "";
        $("#wiz-body").html(
            '<div class="field"><label class="lbl">' + esc(t("wiz/iso", "Installation disc")) + '</label><div class="picker">' + isoHTML + "</div>" +
            '<div class="note">' + esc(t("wiz/isoNote", "An ISO file of Windows or Linux from your files. You can also add it later.")) + "</div></div>" + archWarn +
            '<div class="field"><label class="lbl">' + esc(t("wiz/osType", "Operating system")) + '</label><select class="fld" id="wz-os">' + presetOptions(W.osType) + "</select>" + guessed + "</div>" +
            '<div class="field"><label class="lbl">' + esc(t("wiz/name", "Name")) + '</label><input class="fld" id="wz-name" maxlength="64" value="' + esc(W.name) + '"></div>' +
            (p && p.family === "windows" ? '<div class="msg info"><i class="ic ic-info"></i><div class="msg-body">' + esc(t("wiz/windowsNote", "Windows asks for a product key during setup; you can usually skip it and activate later. Its disk and network work without extra drivers.")) + "</div></div>" : "")
        );
        $("#wz-iso").on("click", function () {
            pickISO(function (vpath, name) {
                W.iso = vpath;
                W.isoName = name;
                W.guess = null;
                renderWizard();
                VMC.get("iso/inspect", { vpath: vpath }).then(function (g) {
                    W.guess = g;
                    if (preset(g.osType)) applyPreset(g.osType);
                    if (W.step === 0) renderWizard();
                }).catch(function (e) { $("#wiz-error").text(e.message); });
            });
        });
        $("#wz-noiso").on("click", function () { W.iso = ""; W.isoName = ""; W.guess = null; renderWizard(); });
        $("#wz-os").on("change", function () { applyPreset(this.value); renderWizard(); });
        $("#wz-name").on("input", function () { W.name = this.value; W.nameTouched = true; });
    }

    // wizLibrary is the "where to keep the VM" field of the disk step: the VM
    // libraries, and any other folder, which becomes a library.
    function wizLibrary() {
        var opts = S.libs.map(function (l) {
            var where = l["default"] ? "" : " - " + (l.vpath || l.path);
            return '<option value="' + esc(l.id) + '"' + (l.id === W.lib ? " selected" : "") + ">" +
                esc(libName(l) + where + " (" + t("wiz/free", "{size} free", { size: VMC.fmtBytes(l.free) }) + ")") + "</option>";
        }).join("");
        return '<div class="field" style="margin-top:6px"><label class="lbl">' + esc(t("wiz/library", "Store the VM in")) + "</label>" +
            '<div class="row" style="align-items:center"><select class="fld" id="wz-lib">' + opts + "</select>" +
            '<div style="flex:0 0 auto"><button class="btn" id="wz-libpick"><i class="ic ic-folder"></i>' + esc(t("wiz/otherFolder", "Choose another folder...")) + "</button></div></div>" +
            '<div class="note">' + esc(t("wiz/libNote", "The VM folder holds its disks, firmware settings and snapshots. Pick a local drive with enough space; a folder you choose is added to the VM libraries (System Settings > Virtual Machines).")) + "</div></div>";
    }

    function bindWizLibrary() {
        $("#wz-lib").on("change", function () { W.lib = this.value; wizDisk(); });
        $("#wz-libpick").on("click", function () {
            VMC.pickFolder("vmlibrary", function (vpath, name) {
                $("#wiz-error").text("");
                var known = S.libs.filter(function (l) { return l.vpath === vpath; })[0];
                if (known) {
                    W.lib = known.id;
                    wizDisk();
                    return;
                }
                var label = String(name || "").trim() || vpath;
                VMC.post("library/add", { name: label.slice(0, 64), vpath: vpath }).then(function (lib) {
                    return loadLibs().then(function () {
                        W.lib = lib.id;
                        if (W.step === 2) wizDisk();
                    });
                }).catch(function (e) { $("#wiz-error").text(e.message); });
            });
        });
    }

    function wizHardware() {
        var p = preset(W.osType);
        var maxMem = Math.max(512, hostMemMiB());
        var running = S.vms.filter(function (v) { return VMC.isActive(v.state); }).reduce(function (a, v) { return a + v.memoryMiB; }, 0);
        var x86 = S.host.arch === "x86_64";
        $("#wiz-body").html(
            '<div class="field"><label class="lbl">' + esc(t("wiz/memory", "Memory")) + "</label>" + slider("wz-mem", 256, maxMem, 256, W.mem, VMC.fmtMiB) +
            '<div class="note" id="wz-mem-note"></div></div>' +
            '<div class="field"><label class="lbl">' + esc(t("wiz/cpus", "Processors")) + "</label>" + slider("wz-cpu", 1, hostThreads(), 1, W.cores, String) +
            '<div class="note" id="wz-cpu-note"></div></div>' +
            '<div class="field"><label class="lbl">' + esc(t("wiz/firmware", "Firmware")) + '</label><select class="fld" id="wz-fw"' + (x86 ? "" : " disabled") + ">" +
            selectOptions([["uefi", t("fw/uefi", "UEFI (modern; needed by Windows 11)")]].concat(x86 ? [["bios", t("fw/bios", "BIOS (older systems)")]] : []), W.firmware) + "</select></div>" +
            '<label class="check"><input type="checkbox" id="wz-sb"' + (W.sb ? " checked" : "") + (W.firmware === "uefi" && S.host.secureBoot ? "" : " disabled") + "><span>" + esc(t("wiz/secureBoot", "Secure Boot")) +
            '<div class="note">' + esc(S.host.secureBoot ? t("wiz/sbNote", "Only starts systems signed by Microsoft or a trusted Linux vendor. Windows 11 needs it.") : t("wiz/sbMissing", "Not available: this server has no Secure Boot firmware.")) + "</div></span></label>" +
            '<label class="check"><input type="checkbox" id="wz-tpm"' + (W.tpm ? " checked" : "") + (S.host.swtpmPath ? "" : " disabled") + "><span>" + esc(t("wiz/tpm", "TPM 2.0 security chip")) +
            '<div class="note">' + esc(S.host.swtpmPath ? t("wiz/tpmNote", "A virtual TPM. Windows 11 needs it; other systems can use it for disk encryption.") : t("wiz/tpmMissing", "Not available: swtpm is not installed on this server.")) + "</div></span></label>" +
            '<div id="wz-hw-warn"></div>'
        );
        var notes = function () {
            var memNote = t("wiz/memNote", "This server has {total}; running VMs use {used}.", { total: VMC.fmtMiB(hostMemMiB()), used: VMC.fmtMiB(running) });
            if (p && W.mem < p.minMemoryMiB) memNote += " " + t("wiz/memLow", "{os} needs at least {min}.", { os: osName(p.id), min: VMC.fmtMiB(p.minMemoryMiB) });
            $("#wz-mem-note").text(memNote).css("color", p && W.mem < p.minMemoryMiB ? "var(--amber-text)" : "");
            $("#wz-cpu-note").text(t("wiz/cpuNote", "This server has {n} CPU threads. Up to half of them leaves the server responsive.", { n: hostThreads() }));
            var warn = "";
            if (W.osType === "windows11" && (!W.tpm || !W.sb || W.firmware !== "uefi" || W.mem < 4096 || W.cores < 2)) {
                warn = banner("warn", "ic-warning", esc(t("wiz/win11Req", "Windows 11 setup refuses to install without UEFI, Secure Boot, a TPM 2.0, 4 GB of memory and 2 processors.")));
            }
            $("#wz-hw-warn").html(warn);
        };
        bindSlider("wz-mem", VMC.fmtMiB, function (v) { W.mem = v; notes(); });
        bindSlider("wz-cpu", String, function (v) { W.cores = v; notes(); });
        $("#wz-fw").on("change", function () {
            W.firmware = this.value;
            if (W.firmware !== "uefi") W.sb = false;
            wizHardware();
        });
        $("#wz-sb").on("change", function () { W.sb = this.checked; notes(); });
        $("#wz-tpm").on("change", function () { W.tpm = this.checked; notes(); });
        notes();
    }

    // virtioDisc is the Windows VirtIO driver disc in the drivers folder, if any.
    function virtioDisc() {
        var list = (S.host && S.host.driverDiscs) || [];
        for (var i = 0; i < list.length; i++) {
            if (/virtio/i.test(list[i])) return list[i];
        }
        return "";
    }

    function wizDisk() {
        var p = preset(W.osType);
        var windows = !!(p && p.family === "windows");
        var lib = S.libs.filter(function (l) { return l.id === W.lib; })[0];
        var free = lib ? lib.free : 0;
        var busSel = '<select class="fld" id="wz-bus">' + selectOptions(busChoices(S.host.arch, false), W.diskBus) + "</select>";
        var card = function (mode, title, body) {
            return '<div class="radio-card' + (W.diskMode === mode ? " sel" : "") + '" data-mode="' + mode + '"><input type="radio" name="wz-dm"' + (W.diskMode === mode ? " checked" : "") +
                '><div style="flex:1"><b>' + esc(title) + "</b>" + body + "</div></div>";
        };
        var html =
            card("new", t("wiz/diskNew", "Create a new virtual disk"), W.diskMode !== "new" ? "" :
                '<div class="row" style="margin-top:8px"><div><label class="lbl">' + esc(t("wiz/diskSize", "Size (GB)")) + '</label><input class="fld" type="number" id="wz-size" min="1" max="65536" value="' + W.diskGiB + '"></div>' +
                '<div><label class="lbl">' + esc(t("wiz/diskType", "Type")) + "</label>" + busSel + "</div></div>" +
                '<div class="note">' + esc(t("wiz/diskNote", "The disk file only grows as the VM writes to it, up to this size. {free} free where the VM is stored.", { free: VMC.fmtBytes(free) })) +
                (p ? " " + esc(t("wiz/diskMin", "{os} needs at least {min} GB.", { os: osName(p.id), min: p.minDiskGiB })) : "") + "</div>") +
            card("import", t("wiz/diskImport", "Use an existing disk image"),
                '<div class="note">' + esc(t("wiz/diskImportNote", "A disk from another VM: VirtualBox (.vdi), VMware (.vmdk), Hyper-V (.vhdx, .vhd), QEMU (.qcow2) or a raw image (.img). It is copied into the new VM, which can start once the copy is done.")) + "</div>" +
                (W.diskMode !== "import" ? "" :
                    '<div class="picker" style="margin-top:8px"><i class="ic ic-storage"></i><div class="p-name">' +
                    (W.importName ? "<b>" + esc(W.importName) + "</b>" : '<span class="dim">' + esc(t("wiz/noImage", "No image chosen")) + "</span>") +
                    '</div><button class="btn sm primary" id="wz-image">' + esc(t("wiz/chooseImage", "Choose image...")) + "</button></div>" +
                    '<div style="margin-top:8px;max-width:340px"><label class="lbl">' + esc(t("wiz/diskType", "Type")) + "</label>" + busSel + "</div>")) +
            card("none", t("wiz/diskNone", "No hard disk"), '<div class="note">' + esc(t("wiz/diskNoneNote", "For live systems that run from the disc only.")) + "</div>");
        if (windows) {
            var vd = virtioDisc();
            html += vd
                ? '<label class="check"><input type="checkbox" id="wz-virtio"' + (W.virtio ? " checked" : "") + "><span>" + esc(t("wiz/virtio", "Use VirtIO for disk and network (faster) and add the driver disc")) +
                '<div class="note">' + esc(t("wiz/virtioNote", "When Windows setup shows no disk, click Load driver, open the second CD drive and choose the viostor folder for your Windows version (amd64).")) + "</div></span></label>"
                : '<div class="note">' + esc(t("wiz/virtioMissing", "Windows gets SATA and Intel network adapters, which need no drivers. For the faster VirtIO devices, add the driver disc first (see About this server).")) + "</div>";
        }
        $("#wiz-body").html(html + wizLibrary());
        bindWizLibrary();
        $(".radio-card").on("click", function () { W.diskMode = $(this).data("mode"); wizDisk(); });
        $("#wz-size, #wz-bus, #wz-image, #wz-virtio").on("click", function (e) { e.stopPropagation(); });
        $("#wz-size").on("input", function () { W.diskGiB = parseInt(this.value, 10) || 0; });
        $("#wz-bus").on("change", function () { W.diskBus = this.value; wizDisk(); });
        $("#wz-image").on("click", function () {
            VMC.pickFile(VMC.IMAGE_EXTS, "diskimage", function (vpath, name) {
                W.importVpath = vpath;
                W.importName = name;
                if (W.step === 2) wizDisk();
            });
        });
        $("#wz-virtio").on("change", function () {
            W.virtio = this.checked;
            W.diskBus = W.virtio ? "virtio" : p.diskBus;
            W.netModel = W.virtio ? "virtio" : p.netModel;
            wizDisk();
        });
        if (W.diskBus === "virtio" && windows && !W.virtio) {
            $("#wiz-body").append(banner("warn", "ic-warning", esc(t("wiz/virtioWin", "Windows setup cannot see a VirtIO disk without extra drivers. Choose SATA unless you have the VirtIO driver disc."))));
        }
    }

    function wizLibText() {
        var l = S.libs.filter(function (x) { return x.id === W.lib; })[0];
        if (!l) return W.lib;
        return l["default"] ? libName(l) : libName(l) + " (" + (l.vpath || l.path) + ")";
    }

    function wizSummary() {
        var yes = t("common/yes", "Yes"), no = t("common/no", "No");
        var rows = [
            [t("wiz/name", "Name"), W.name],
            [t("wiz/osType", "Operating system"), osName(W.osType)],
            [t("wiz/iso", "Installation disc"), W.iso ? W.isoName : t("wiz/noIso", "No disc chosen")],
            [t("wiz/memory", "Memory"), VMC.fmtMiB(W.mem)],
            [t("wiz/cpus", "Processors"), String(W.cores)],
            [t("wiz/firmware", "Firmware"), W.firmware === "uefi" ? "UEFI" + (W.sb ? ", " + t("sec/secureBoot", "Secure Boot") : "") : "BIOS"],
            [t("sec/tpm", "TPM 2.0"), W.tpm ? yes : no],
            [t("wiz/stepDisk", "Hard disk"), W.diskMode === "new" ? t("wiz/diskSummary", "{size} GB, {bus}", { size: W.diskGiB, bus: busName(W.diskBus, true) })
                : W.diskMode === "import" ? t("wiz/importSummary", "Copy of {name}, {bus}", { name: W.importName, bus: busName(W.diskBus, true) }) : t("wiz/diskNone", "No hard disk")],
            [t("sec/network", "Network"), t("sec/nat", "NAT (shares this server's connection)")],
            [t("sec/library", "Stored in"), wizLibText()]
        ];
        $("#wiz-body").html('<div class="summary">' + rows.map(function (r) { return '<div class="k">' + esc(r[0]) + "</div><div>" + esc(r[1]) + "</div>"; }).join("") + "</div>" +
            '<label class="check"><input type="checkbox" id="wz-start"' + (W.start ? " checked" : "") + "><span>" + esc(t("wiz/startNow", "Start the virtual machine now")) + "</span></label>" +
            '<label class="check"><input type="checkbox" id="wz-screen"' + (W.screen ? " checked" : "") + (W.start ? "" : " disabled") + "><span>" + esc(t("wiz/openScreen", "Open its screen")) + "</span></label>" +
            '<label class="check"><input type="checkbox" id="wz-auto"' + (W.autostart ? " checked" : "") + "><span>" + esc(t("wiz/autostart", "Start it whenever ArozOS starts")) + "</span></label>");
        $("#wz-start").on("change", function () { W.start = this.checked; $("#wz-screen").prop("disabled", !W.start); });
        $("#wz-screen").on("change", function () { W.screen = this.checked; });
        $("#wz-auto").on("change", function () { W.autostart = this.checked; });
    }

    function wizNext() {
        var err = "";
        if (W.step === 0 && !String(W.name).trim()) err = t("wiz/nameRequired", "Give the virtual machine a name.");
        if (W.step === 2 && W.diskMode === "new" && !(W.diskGiB >= 1 && W.diskGiB <= 65536)) err = t("wiz/sizeInvalid", "Enter a disk size between 1 and 65536 GB.");
        if (W.step === 2 && W.diskMode === "import" && !W.importVpath) err = t("wiz/imageRequired", "Choose the disk image to copy.");
        if (err) {
            $("#wiz-error").text(err);
            return;
        }
        if (W.step < 3) {
            W.step++;
            renderWizard();
            return;
        }
        var importing = W.diskMode === "import";
        var req = {
            name: String(W.name).trim(), osType: W.osType, library: W.lib, cores: W.cores, memoryMiB: W.mem,
            diskGiB: W.diskMode === "new" ? W.diskGiB : -1, iso: W.iso, firmware: W.firmware,
            secureBoot: W.firmware === "uefi" && W.sb, tpm: W.tpm, diskBus: W.diskBus, netModel: W.netModel,
            driverDisc: W.virtio ? virtioDisc() : "", autostart: W.autostart
        };
        var btn = $("#wiz-next").addClass("is-busy");
        VMC.post("create", { config: JSON.stringify(req), start: W.start && !importing ? "true" : "" }).then(function (r) {
            if (!importing) return r;
            // The copy runs in the background; the VM starts after it when asked to.
            return VMC.post("disk/import", { id: r.config.id, vpath: W.importVpath, bus: W.diskBus, start: W.start ? "true" : "" })
                .then(function () { return r; })
                .catch(function (e) { r.startError = e.message; return r; });
        }).then(function (r) {
            btn.removeClass("is-busy");
            closeModal("#wizard");
            S.autoSelected = true;
            select(r.config.id);
            refresh();
            loadLibs();
            if (r.startError) {
                VMC.toast(t("toast/createdNotStarted", "Created, but it did not start: {error}", { error: r.startError }), "err");
            } else {
                VMC.toast(t("toast/created", "{name} was created.", { name: r.config.name }), "ok");
                if (W.start && W.screen) openScreen({ id: r.config.id, name: r.config.name });
            }
        }).catch(function (e) {
            btn.removeClass("is-busy");
            $("#wiz-error").text(e.message);
        });
    }

    // ---------------------------------------------------------- settings ---

    var E = null; // the definition being edited
    var ETABS = [["general", "set/general", "General"], ["system", "set/system", "System"], ["display", "set/display", "Display"],
        ["storage", "set/storage", "Storage"], ["network", "set/network", "Network"], ["advanced", "set/advanced", "Advanced"]];

    function openSettings() {
        var vm = selVM();
        if (!vm) return;
        VMC.get("get", { id: vm.id }).then(function (d) {
            E = { id: vm.id, cfg: JSON.parse(JSON.stringify(d.config)), disks: d.disks || [], folder: d.folder, tab: "general",
                locked: VMC.isActive(d.status.state) || d.status.state === "starting" };
            $("#set-title").text(t("set/title", "Settings of {name}", { name: d.config.name }));
            $("#set-lock").toggleClass("hidden", !E.locked).html('<i class="ic ic-info"></i><div class="msg-body">' +
                esc(t("set/locked", "The VM is running: now you can change its name, description, autostart, discs and port forwards, and grow its disks. Power it off to change the rest.")) + "</div>");
            $("#set-error").text("");
            renderSettings();
            openModal("#settings");
        }).catch(function (e) { VMC.toast(e.message, "err"); });
    }

    function renderSettings() {
        $("#set-tabs").html(ETABS.map(function (tb) {
            return '<div class="tab' + (tb[0] === E.tab ? " active" : "") + '" data-tab="' + tb[0] + '">' + esc(t(tb[1], tb[2])) + "</div>";
        }).join(""));
        $("#set-tabs .tab").on("click", function () { E.tab = $(this).data("tab"); renderSettings(); });
        ({ general: setGeneral, system: setSystem, display: setDisplay, storage: setStorage, network: setNetwork, advanced: setAdvanced })[E.tab]();
        if (E.locked) $("#set-body [data-hw]").prop("disabled", true);
        $("#set-save").off("click").on("click", saveSettings);
    }

    function setGeneral() {
        var c = E.cfg;
        $("#set-body").html(
            '<div class="field"><label class="lbl">' + esc(t("wiz/name", "Name")) + '</label><input class="fld" id="sg-name" maxlength="64" value="' + esc(c.name) + '"></div>' +
            '<div class="field"><label class="lbl">' + esc(t("wiz/osType", "Operating system")) + '</label><select class="fld" id="sg-os" data-hw>' + presetOptions(c.osType) + "</select>" +
            '<div class="note">' + esc(t("set/osNote", "Only changes the icon and the hints; the virtual hardware stays as it is.")) + "</div></div>" +
            '<div class="field"><label class="lbl">' + esc(t("sec/description", "Description")) + '</label><textarea class="fld" id="sg-desc" maxlength="1000">' + esc(c.description || "") + "</textarea></div>" +
            '<label class="check"><input type="checkbox" id="sg-auto"' + (c.autostart ? " checked" : "") + "><span>" + esc(t("wiz/autostart", "Start it whenever ArozOS starts")) + "</span></label>"
        );
        $("#sg-name").on("input", function () { c.name = this.value; });
        $("#sg-os").on("change", function () { c.osType = this.value; });
        $("#sg-desc").on("input", function () { c.description = this.value; });
        $("#sg-auto").on("change", function () { c.autostart = this.checked; });
    }

    function setBoot(c, first) {
        (c.disks || []).forEach(function (d) { d.boot = 0; });
        (c.cdroms || []).forEach(function (d) { d.boot = 0; });
        var cd = (c.cdroms || [])[0], disk = (c.disks || [])[0];
        if (first === "cd") {
            if (cd) cd.boot = 1;
            if (disk) disk.boot = 2;
        } else {
            if (disk) disk.boot = 1;
            if (cd) cd.boot = 2;
        }
    }

    function setSystem() {
        var c = E.cfg, x86 = c.arch === "x86_64";
        var first = bootFirst(c);
        $("#set-body").html(
            '<div class="field"><label class="lbl">' + esc(t("wiz/memory", "Memory")) + "</label>" + slider("ss-mem", 256, Math.max(512, hostMemMiB()), 256, c.memoryMiB, VMC.fmtMiB) + "</div>" +
            '<div class="field"><label class="lbl">' + esc(t("wiz/cpus", "Processors")) + "</label>" + slider("ss-cpu", 1, hostThreads(), 1, Math.min(c.cpu.cores, hostThreads()), String) + "</div>" +
            '<div class="row"><div class="field"><label class="lbl">' + esc(t("wiz/firmware", "Firmware")) + '</label><select class="fld" id="ss-fw" data-hw' + (x86 ? "" : " disabled") + ">" +
            selectOptions([["uefi", t("fw/uefi", "UEFI (modern; needed by Windows 11)")]].concat(x86 ? [["bios", t("fw/bios", "BIOS (older systems)")]] : []), c.firmware) + "</select>" +
            '<div class="note">' + esc(t("set/fwNote", "An installed system usually only starts with the firmware it was installed with.")) + "</div></div>" +
            '<div class="field"><label class="lbl">' + esc(t("sec/boot", "Starts from")) + '</label><select class="fld" id="ss-boot" data-hw>' +
            selectOptions([["cd", t("boot/cd", "CD drive, then hard disk")], ["disk", t("boot/disk", "Hard disk, then CD drive")]], first) + "</select></div></div>" +
            '<label class="check"><input type="checkbox" id="ss-sb" data-hw' + (c.secureBoot ? " checked" : "") + (c.firmware === "uefi" && S.host.secureBoot ? "" : " disabled") + "><span>" + esc(t("wiz/secureBoot", "Secure Boot")) + "</span></label>" +
            '<label class="check"><input type="checkbox" id="ss-tpm" data-hw' + (c.tpm ? " checked" : "") + (S.host.swtpmPath || c.tpm ? "" : " disabled") + "><span>" + esc(t("wiz/tpm", "TPM 2.0 security chip")) + "</span></label>" +
            '<label class="check"><input type="checkbox" id="ss-time" data-hw' + (c.localTime ? " checked" : "") + "><span>" + esc(t("set/localTime", "Clock in local time")) +
            '<div class="note">' + esc(t("set/localTimeNote", "Windows expects this; Linux expects the clock in UTC.")) + "</div></span></label>"
        );
        $("#ss-mem").attr("data-hw", "");
        $("#ss-cpu").attr("data-hw", "");
        bindSlider("ss-mem", VMC.fmtMiB, function (v) { c.memoryMiB = v; });
        bindSlider("ss-cpu", String, function (v) { c.cpu.cores = v; });
        $("#ss-fw").on("change", function () {
            c.firmware = this.value;
            if (c.firmware !== "uefi") c.secureBoot = false;
            setSystem();
            if (E.locked) $("#set-body [data-hw]").prop("disabled", true);
        });
        $("#ss-boot").on("change", function () { setBoot(c, this.value); });
        $("#ss-sb").on("change", function () { c.secureBoot = this.checked; });
        $("#ss-tpm").on("change", function () { c.tpm = this.checked; });
        $("#ss-time").on("change", function () { c.localTime = this.checked; });
    }

    function setDisplay() {
        var c = E.cfg;
        $("#set-body").html(
            '<div class="field"><label class="lbl">' + esc(t("sec/adapter", "Graphics")) + '</label><select class="fld" id="sd-ad" data-hw>' + selectOptions(displayChoices(c.arch), c.display.adapter) + "</select>" +
            '<div class="note">' + esc(t("set/displayNote", "Standard VGA works with every system. VirtIO GPU can be faster for Linux.")) + "</div></div>" +
            '<div class="msg info"><i class="ic ic-screen"></i><div class="msg-body">' + esc(t("set/screenNote", "The screen opens in the browser through ArozOS. It is never reachable on the network by itself.")) + "</div></div>"
        );
        $("#sd-ad").on("change", function () { c.display.adapter = this.value; });
    }

    // reloadDisks fetches the disks after a disk tool ran, keeping other unsaved edits.
    function reloadDisks() {
        return VMC.get("get", { id: E.id }).then(function (d) {
            E.cfg.disks = d.config.disks;
            E.cfg.cdroms.forEach(function (cd, i) { if (d.config.cdroms[i]) cd.boot = d.config.cdroms[i].boot; });
            E.disks = d.disks || [];
            E.resizing = -1;
            E.adding = false;
            renderSettings();
            S.detailsAt = 0;
        });
    }

    function diskOp(btn, endpoint, data, done) {
        $(btn).addClass("is-busy");
        $("#set-error").text("");
        return VMC.post(endpoint, $.extend({ id: E.id }, data)).then(function (r) {
            $(btn).removeClass("is-busy");
            if (done) done(r);
            return reloadDisks();
        }).catch(function (e) {
            $(btn).removeClass("is-busy");
            $("#set-error").text(e.message);
        });
    }

    function setStorage() {
        var c = E.cfg;
        if (E.resizing === undefined) E.resizing = -1;
        var defaultBus = c.arch === "x86_64" ? "sata" : "virtio";
        var drivers = (S.host && S.host.driverDiscs) || [];
        var disks = (c.disks || []).map(function (d, i) {
            var info = E.disks[i] || {};
            var gib = info.virtualSize ? Math.ceil(info.virtualSize / 1073741824) : 1;
            var size = info.virtualSize ? t("sec/diskSize", "{size}, {used} used", { size: VMC.fmtBytes(info.virtualSize), used: VMC.fmtBytes(info.actualSize) }) : "";
            var row = "<tr><td><b>" + esc(t("sec/disk", "Disk {n}", { n: i + 1 })) + '</b><div class="note mono">' + esc(d.file) + "</div></td><td>" + esc(size) + "</td>" +
                '<td><select class="fld" data-disk="' + i + '" data-hw>' + selectOptions(busChoices(c.arch, false), d.bus) + "</select></td>" +
                '<td style="white-space:nowrap"><button class="btn sm" data-resize="' + i + '"><i class="ic ic-scale"></i>' + esc(t("set/resize", "Resize")) + "</button> " +
                '<button class="iconbtn" data-dremove="' + i + '" data-hw title="Remove this disk"><i class="ic ic-delete"></i></button></td></tr>';
            if (E.resizing === i) {
                row += '<tr><td colspan="4"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span>' + esc(t("set/newSize", "New size (GB)")) + "</span>" +
                    '<input class="fld" type="number" id="st-size" style="width:110px" min="' + (gib + 1) + '" max="65536" value="' + (gib * 2) + '">' +
                    '<button class="btn sm primary" id="st-size-ok">' + esc(t("set/resize", "Resize")) + '</button><button class="btn sm" id="st-size-cancel">' + esc(t("common/cancel", "Cancel")) + "</button></div>" +
                    '<div class="note">' + esc(t("set/resizeNote", "Disks can only grow, also while the VM runs. Afterwards, grow the partition inside the guest to use the new space.")) + "</div></td></tr>";
            }
            return row;
        }).join("");
        var cds = (c.cdroms || []).map(function (cd, i) {
            return "<tr><td><b>" + esc(t("sec/cd", "CD drive {n}", { n: i + 1 })) + "</b></td><td>" +
                (cd.vpath ? '<span title="' + esc(cd.vpath) + '">' + esc(VMC.discName(cd.vpath)) + "</span>" : '<span class="dim">' + esc(t("sec/cdEmpty", "Empty")) + "</span>") + "</td>" +
                '<td style="white-space:nowrap"><button class="btn sm" data-cdpick="' + i + '"><i class="ic ic-disc"></i>' + esc(t("set/choose", "Choose")) + "</button> " +
                (drivers.length ? '<select class="fld" data-cddriver="' + i + '" style="width:auto;display:inline-block;padding:4px 26px 4px 8px"><option value="">' + esc(t("set/driverDisc", "Driver disc")) + "</option>" +
                    drivers.map(function (n) { return '<option value="' + esc(n) + '">' + esc(n) + "</option>"; }).join("") + "</select> " : "") +
                '<button class="btn sm" data-cdeject="' + i + '"' + (cd.vpath ? "" : " disabled") + '><i class="ic ic-eject"></i>' + esc(t("set/eject", "Eject")) + "</button> " +
                '<button class="iconbtn" data-cdremove="' + i + '" data-hw title="Remove this CD drive"><i class="ic ic-delete"></i></button></td></tr>';
        }).join("");
        var addForm = E.adding ? '<div class="card" style="padding:12px;margin-top:8px"><div class="row"><div><label class="lbl">' + esc(t("wiz/diskSize", "Size (GB)")) + "</label>" +
            '<input class="fld" type="number" id="st-add-size" min="1" max="65536" value="20"></div><div><label class="lbl">' + esc(t("wiz/diskType", "Type")) + "</label>" +
            '<select class="fld" id="st-add-bus">' + selectOptions(busChoices(c.arch, false), defaultBus) + "</select></div></div>" +
            '<div style="margin-top:8px;display:flex;gap:6px"><button class="btn sm primary" id="st-add-ok">' + esc(t("set/addDisk", "Add disk")) + '</button><button class="btn sm" id="st-add-cancel">' +
            esc(t("common/cancel", "Cancel")) + "</button></div></div>" : "";
        $("#set-body").html(
            '<label class="lbl">' + esc(t("set/disks", "Virtual disks")) + "</label>" +
            (disks ? '<table class="grid"><tbody>' + disks + "</tbody></table>" : '<div class="note">' + esc(t("sec/noStorage", "No disks")) + "</div>") +
            '<div style="display:flex;gap:6px;margin-top:8px"><button class="btn sm" id="st-add" data-hw><i class="ic ic-add"></i>' + esc(t("set/addDisk", "Add disk")) + "</button>" +
            '<button class="btn sm" id="st-import" data-hw><i class="ic ic-folder"></i>' + esc(t("set/importDisk", "Import disk image...")) + "</button></div>" + addForm +
            '<div class="note">' + esc(t("set/diskNow", "Adding, removing, importing and resizing disks happens at once, not when you save.")) + " " +
            esc(t("set/busNote", "Changing the type of a disk a system is installed on can stop it from starting.")) + "</div>" +
            '<label class="lbl" style="margin-top:18px">' + esc(t("set/cdroms", "CD drives")) + "</label>" +
            (cds ? '<table class="grid"><tbody>' + cds + "</tbody></table>" : "") +
            '<button class="btn sm" id="st-addcd" data-hw style="margin-top:8px"' + ((c.cdroms || []).length >= 4 ? " disabled" : "") + '><i class="ic ic-add"></i>' + esc(t("set/addCd", "Add CD drive")) + "</button>" +
            (E.locked ? '<div class="note">' + esc(t("set/discLive", "Disc changes apply at once when you save; the VM keeps running.")) + "</div>" : "")
        );
        var redraw = function () { renderSettings(); };
        $("[data-disk]").on("change", function () { c.disks[$(this).data("disk")].bus = this.value; });
        $("[data-resize]").on("click", function () { E.resizing = $(this).data("resize"); redraw(); });
        $("#st-size-cancel").on("click", function () { E.resizing = -1; redraw(); });
        $("#st-size-ok").on("click", function () {
            var file = c.disks[E.resizing].file;
            diskOp(this, "disk/resize", { file: file, sizeGiB: $("#st-size").val() }, function () {
                VMC.toast(t("toast/resized", "The disk is bigger now. Grow the partition inside the guest to use the space."), "ok");
            });
        });
        $("[data-dremove]").on("click", function () {
            var file = c.disks[$(this).data("dremove")].file;
            confirmBox({
                title: t("confirm/removeDiskTitle", "Remove {file}?", { file: file }),
                html: "<p>" + esc(t("confirm/removeDiskText", "The disk is taken out of the VM at once. Its file is deleted unless you keep it; whatever is on it is then gone.")) + "</p>",
                check: t("confirm/keepDiskFile", "Keep the disk file in the VM folder"),
                ok: t("set/removeDisk", "Remove disk"), danger: true
            }).then(function (r) {
                if (r.ok) diskOp(null, "disk/remove", { file: file, keep: r.checked ? "true" : "" });
            });
        });
        $("#st-add").on("click", function () { E.adding = true; redraw(); });
        $("#st-add-cancel").on("click", function () { E.adding = false; redraw(); });
        $("#st-add-ok").on("click", function () {
            diskOp(this, "disk/add", { sizeGiB: $("#st-add-size").val(), bus: $("#st-add-bus").val() });
        });
        $("#st-import").on("click", function () {
            VMC.pickFile(VMC.IMAGE_EXTS, "diskimage", function (vpath, name) {
                VMC.post("disk/import", { id: E.id, vpath: vpath, bus: defaultBus, start: "" }).then(function () {
                    closeModal("#settings");
                    VMC.toast(t("toast/importing", "Importing {name}. The progress shows in the VM details.", { name: name }), "ok");
                    refresh();
                }).catch(function (e) { $("#set-error").text(e.message); });
            });
        });
        $("[data-cdpick]").on("click", function () {
            var i = $(this).data("cdpick");
            pickISO(function (vpath) { c.cdroms[i].vpath = vpath; redraw(); });
        });
        $("[data-cddriver]").on("change", function () {
            if (!this.value) return;
            c.cdroms[$(this).data("cddriver")].vpath = VMC.DRIVERS + this.value;
            redraw();
        });
        $("[data-cdeject]").on("click", function () { c.cdroms[$(this).data("cdeject")].vpath = ""; redraw(); });
        $("[data-cdremove]").on("click", function () { c.cdroms.splice($(this).data("cdremove"), 1); redraw(); });
        $("#st-addcd").on("click", function () {
            var p = preset(c.osType);
            var bus = c.arch === "x86_64" ? "sata" : "scsi";
            if (p && p.cdBus) bus = p.cdBus;
            c.cdroms.push({ vpath: "", bus: bus, boot: 0 });
            redraw();
        });
    }

    // Port forward presets: id, label, VM port, suggested server port.
    function fwdPresets() {
        return [["ssh", "SSH", 22, 2222], ["rdp", t("fwd/rdp", "Remote Desktop"), 3389, 13389], ["http", "HTTP", 80, 20080],
            ["https", "HTTPS", 443, 20443], ["custom", t("fwd/custom", "Custom"), 0, 0]];
    }

    function randomMAC() {
        var b = new Uint8Array(3);
        (window.crypto || window.msCrypto).getRandomValues(b);
        return "52:54:00:" + Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(":");
    }

    function setNetwork() {
        var c = E.cfg, n = c.network;
        n.forwards = n.forwards || [];
        var rows = n.forwards.map(function (f, i) {
            return '<tr><td><input class="fld" data-f="name" data-i="' + i + '" data-fwd maxlength="32" value="' + esc(f.name || "") + '"></td>' +
                '<td><select class="fld" data-f="proto" data-i="' + i + '" data-fwd>' + selectOptions([["tcp", "TCP"], ["udp", "UDP"]], f.proto) + "</select></td>" +
                '<td><select class="fld" data-f="bind" data-i="' + i + '" data-fwd>' + selectOptions([["127.0.0.1", t("fwd/localShort", "This server only")], ["0.0.0.0", t("fwd/allShort", "Whole network")]], f.bind) + "</select></td>" +
                '<td><input class="fld" type="number" min="1" max="65535" data-f="hostPort" data-i="' + i + '" data-fwd value="' + f.hostPort + '"></td>' +
                '<td><input class="fld" type="number" min="1" max="65535" data-f="guestPort" data-i="' + i + '" data-fwd value="' + f.guestPort + '"></td>' +
                '<td><button class="iconbtn" data-fdel="' + i + '" data-fwd title="Remove"><i class="ic ic-delete"></i></button></td></tr>';
        }).join("");
        $("#set-body").html(
            '<label class="check"><input type="checkbox" id="sn-on" data-hw' + (n.enabled ? " checked" : "") + "><span>" + esc(t("set/netOn", "Connect to the network")) +
            '<div class="note">' + esc(t("set/natNote", "NAT: the VM reaches the internet and your network through this server, like a computer behind a router.")) + "</div></span></label>" +
            '<div class="row"><div class="field"><label class="lbl">' + esc(t("sec/nic", "Adapter")) + '</label><select class="fld" id="sn-model" data-hw>' + selectOptions(nicChoices(c.arch), n.model) + "</select></div>" +
            '<div class="field"><label class="lbl">' + esc(t("sec/mac", "MAC address")) + '</label><div style="display:flex;gap:6px"><input class="fld mono" id="sn-mac" value="' + esc(n.mac || "") + '" readonly>' +
            '<button class="btn sm" id="sn-newmac" data-hw>' + esc(t("set/newMac", "New")) + "</button></div></div></div>" +
            '<label class="lbl">' + esc(t("set/forwards", "Port forwarding")) + "</label>" +
            '<div class="note" style="margin:-2px 0 8px">' + esc(t("set/forwardsNote", "Makes a service inside the VM (for example SSH or Remote Desktop) reachable on a port of this server.")) + "</div>" +
            (rows ? '<table class="grid"><thead><tr><th>' + esc(t("fwd/name", "Name")) + "</th><th>" + esc(t("fwd/proto", "Protocol")) + "</th><th>" + esc(t("fwd/listen", "Reachable from")) +
                "</th><th>" + esc(t("fwd/hostPort", "Server port")) + "</th><th>" + esc(t("fwd/guestPort", "VM port")) + "</th><th></th></tr></thead><tbody>" + rows + "</tbody></table>" : "") +
            '<div style="display:flex;gap:6px;margin-top:8px"><select class="fld" id="sn-preset" data-fwd style="width:auto">' + selectOptions(fwdPresets().map(function (p) { return [p[0], p[1]]; }), "ssh") + "</select>" +
            '<button class="btn sm" id="sn-add" data-fwd><i class="ic ic-add"></i>' + esc(t("set/addForward", "Add")) + "</button></div>" +
            (E.locked && n.enabled ? '<div class="note">' + esc(t("set/fwdLive", "Port forward changes apply at once when you save; the VM keeps running.")) + "</div>" : "") +
            (n.forwards.some(function (f) { return f.bind === "0.0.0.0"; }) ? banner("warn", "ic-warning", esc(t("set/exposedWarn", "Forwards reachable from the whole network expose the VM's service to every device that can reach this server. Use strong passwords in the VM."))) : "")
        );
        var redraw = function () { setNetwork(); if (E.locked) $("#set-body [data-hw]").prop("disabled", true); };
        // Forwards change live while the VM runs, as long as it has a network.
        $("#set-body [data-fwd]").prop("disabled", E.locked && !n.enabled);
        $("#sn-on").on("change", function () { n.enabled = this.checked; if (n.enabled && !n.mac) n.mac = randomMAC(); });
        $("#sn-model").on("change", function () { n.model = this.value; });
        $("#sn-newmac").on("click", function () { n.mac = randomMAC(); $("#sn-mac").val(n.mac); });
        $("[data-f]").on("input change", function () {
            var f = n.forwards[$(this).data("i")], key = $(this).data("f");
            f[key] = key === "hostPort" || key === "guestPort" ? parseInt(this.value, 10) || 0 : this.value;
            if (key === "bind") redraw();
        });
        $("[data-fdel]").on("click", function () { n.forwards.splice($(this).data("fdel"), 1); redraw(); });
        $("#sn-add").on("click", function () {
            var p = fwdPresets().filter(function (x) { return x[0] === $("#sn-preset").val(); })[0];
            var host = p[3] || 20000;
            var used = function (port) {
                return n.forwards.some(function (f) { return f.hostPort === port; }) ||
                    S.vms.some(function (v) { return v.id !== E.id && (v.forwards || []).some(function (f) { return f.hostPort === port; }); });
            };
            while (used(host)) host++;
            n.forwards.push({ name: p[0] === "custom" ? "" : p[1], proto: "tcp", bind: "0.0.0.0", hostPort: host, guestPort: p[2] || 8080 });
            redraw();
        });
    }

    function setAdvanced() {
        var c = E.cfg;
        $("#set-body").html(
            '<div class="kv" style="margin-bottom:14px">' +
            '<div class="k">' + esc(t("host/machine", "Machine type")) + '</div><div class="v mono">' + esc(c.machine) + "</div>" +
            '<div class="k">UUID</div><div class="v mono">' + esc(c.uuid) + "</div>" +
            '<div class="k">' + esc(t("set/folder", "Folder")) + '</div><div class="v mono">' + esc(E.folder) + "</div>" +
            '<div class="k">' + esc(t("set/arch", "Architecture")) + '</div><div class="v">' + esc(c.arch) + "</div></div>" +
            '<div class="field"><label class="lbl">' + esc(t("set/cpuModel", "Processor model")) + '</label><select class="fld" id="sa-cpu" data-hw>' +
            selectOptions([["host", t("set/cpuHost", "Same as this server (fastest)")], ["max", t("set/cpuMax", "All features QEMU can offer")]], c.cpu.model || "host") + "</select></div>" +
            (c.arch === "x86_64" ? '<label class="check"><input type="checkbox" id="sa-hv" data-hw' + (c.hyperV ? " checked" : "") + "><span>" + esc(t("set/hyperV", "Hyper-V enlightenments")) +
                '<div class="note">' + esc(t("set/hyperVNote", "Makes Windows guests faster. Leave it off for other systems.")) + "</div></span></label>" : "") +
            '<div class="field"><label class="lbl">' + esc(t("set/command", "QEMU command line (read only)")) + '</label><textarea class="fld mono cmdline" id="sa-cmd" readonly>' + esc(t("common/loading", "Loading...")) + "</textarea>" +
            '<div class="note">' + esc(t("set/commandNote", "What ArozOS runs to start this VM, generated from the settings. Useful for bug reports; unsaved changes are not included.")) + "</div>" +
            '<button class="btn sm" id="sa-copy" style="margin-top:6px"><i class="ic ic-copy"></i>' + esc(t("common/copy", "Copy")) + "</button></div>"
        );
        $("#sa-cpu").on("change", function () { c.cpu.model = this.value; });
        $("#sa-hv").on("change", function () { c.hyperV = this.checked; });
        $("#sa-copy").on("click", function () { copyText($("#sa-cmd").val()); });
        VMC.get("command", { id: E.id }).then(function (args) {
            $("#sa-cmd").val(args.map(function (a) { return /[\s"'$\\]/.test(a) ? "'" + a.replace(/'/g, "'\\''") + "'" : a; }).join(" "));
        }).catch(function (e) { $("#sa-cmd").val(e.message); });
    }

    function saveSettings() {
        var c = E.cfg;
        if (!String(c.name).trim()) {
            E.tab = "general";
            renderSettings();
            $("#set-error").text(t("wiz/nameRequired", "Give the virtual machine a name."));
            return;
        }
        c.name = String(c.name).trim();
        var btn = $("#set-save").addClass("is-busy");
        VMC.post("update", { id: E.id, config: JSON.stringify(c) }).then(function () {
            btn.removeClass("is-busy");
            closeModal("#settings");
            VMC.toast(t("toast/saved", "Settings saved."), "ok");
            S.detailsAt = 0;
            refresh();
        }).catch(function (e) {
            btn.removeClass("is-busy");
            $("#set-error").text(e.message);
        });
    }
})();
