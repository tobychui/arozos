/*
    console.js

    The VM screen window. noVNC (script/novnc, MPL-2.0, loaded by
    novnc-loader.js) talks RFB over the WebSocket at /system/vm/console/vnc,
    which ArozOS bridges to the VM's VNC unix socket. The window follows the
    VM's state: it shows a start button while the VM is off and connects
    again as soon as it runs.
*/
(function () {
    "use strict";
    var t = VMC.t, esc = VMC.esc;
    // The VM id is the hash (console.html#<id>), so each VM has its own single window.
    var id = (window.location.hash || "").replace(/^#/, "") || VMC.param("id");
    var RFB = null;
    var rfb = null;
    var vm = null;
    var cfg = null;      // the VM definition, for the disc menu
    var drivers = [];    // driver discs on the server
    var fit = true;
    var wanted = true;      // the user wants a connection (false after a lost one, until they ask again)
    var connecting = false;

    // Keysyms (X11) and the matching browser key codes for the key menu.
    var K = {
        ctrl: 0xffe3, alt: 0xffe9, shift: 0xffe1, meta: 0xffeb, del: 0xffff, tab: 0xff09, esc: 0xff1b,
        print: 0xff61, ret: 0xff0d
    };
    function fkey(n) { return 0xffbd + n; }
    var CODE = {};
    CODE[K.ctrl] = "ControlLeft"; CODE[K.alt] = "AltLeft"; CODE[K.shift] = "ShiftLeft"; CODE[K.meta] = "MetaLeft";
    CODE[K.del] = "Delete"; CODE[K.tab] = "Tab"; CODE[K.esc] = "Escape"; CODE[K.print] = "PrintScreen"; CODE[K.ret] = "Enter";
    for (var n = 1; n <= 12; n++) CODE[fkey(n)] = "F" + n;

    function combo(keys) {
        if (!rfb) return;
        keys.forEach(function (k) { rfb.sendKey(k, CODE[k] || null, true); });
        keys.slice().reverse().forEach(function (k) { rfb.sendKey(k, CODE[k] || null, false); });
        rfb.focus();
    }

    // noVNC arrives from the module loader, which may finish before or after this script.
    function withRFB(cb) {
        if (window.NoVNCRFB) { cb(window.NoVNCRFB); return; }
        window.addEventListener("novnc-ready", function () { cb(window.NoVNCRFB); }, { once: true });
    }

    $(function () {
        // A screen of this VM is open already: bring that one forward instead.
        if (typeof ao_module_makeSingleInstance === "function" && ao_module_makeSingleInstance(true)) return;
        VMC.applyTheme();
        VMC.initLocale(function () { withRFB(start); });
    });

    function start(rfbClass) {
        RFB = rfbClass;
        buildMenus();
        $("#c-cad").on("click", function () { if (rfb) { rfb.sendCtrlAltDel(); rfb.focus(); } });
        $("#c-type").on("click", function () { $("#typebox").removeClass("hidden"); $("#type-text").val("").trigger("focus"); });
        $("#type-go").on("click", function () { typeText($("#type-text").val()); $("#typebox").addClass("hidden"); });
        $("#typebox [data-close]").on("click", function () { $("#typebox").addClass("hidden"); });
        $("#c-scale").on("click", function () {
            fit = !fit;
            $("#c-scale-l").text(fit ? t("screen/fit", "Fit") : t("screen/actual", "Actual size"));
            if (rfb) rfb.scaleViewport = fit;
        });
        $("#c-full").on("click", function () {
            var el = document.querySelector(".c-screen");
            if (document.fullscreenElement) document.exitFullscreen();
            else if (el.requestFullscreen) el.requestFullscreen().then(function () { if (rfb) rfb.focus(); });
        });
        $("#c-shot").on("click", screenshot);
        $(document).on("click", function (e) {
            if (!$(e.target).closest(".c-btn, .menu").length) $(".menu").removeClass("open");
        });
        setTimeout(function () { $("#c-hint").css("opacity", 0); }, 6000);
        poll();
        setInterval(poll, 2000);
    }

    function buildMenus() {
        var keys = [
            ["Ctrl+Alt+Del", [K.ctrl, K.alt, K.del]],
            ["Ctrl+Shift+Esc", [K.ctrl, K.shift, K.esc]],
            [t("screen/winKey", "Windows key"), [K.meta]],
            ["Alt+Tab", [K.alt, K.tab]],
            ["Alt+F4", [K.alt, fkey(4)]],
            ["Esc", [K.esc]],
            ["Print Screen", [K.print]],
            null
        ];
        for (var i = 1; i <= 7; i++) keys.push(["Ctrl+Alt+F" + i, [K.ctrl, K.alt, fkey(i)]]);
        $("#c-keys-menu").html(keys.map(function (k, i) { return k ? '<div data-k="' + i + '">' + esc(k[0]) + "</div>" : "<hr>"; }).join(""));
        $("#c-keys-menu [data-k]").on("click", function () {
            combo(keys[$(this).data("k")][1]);
            $(".menu").removeClass("open");
        });
        $("#c-keys").on("click", function () { toggleMenu(this, "#c-keys-menu"); });
        $("#c-power").on("click", function () { renderPowerMenu(); toggleMenu(this, "#c-power-menu"); });
        $("#c-disc").on("click", function () { renderDiscMenu(); toggleMenu(this, "#c-disc-menu"); });
        $(window).on("resize", closeMenus);
        $(".c-bar").on("scroll", closeMenus);
        VMC.get("host/info").then(function (h) { drivers = h.driverDiscs || []; }).catch(function () { });
    }

    function closeMenus() { $(".menu").removeClass("open"); }

    // toggleMenu opens a menu below its button. The menus are position: fixed
    // because the toolbar scrolls sideways and would clip them; this keeps one
    // inside the window, right-aligned with its button when it would run off.
    function toggleMenu(btn, sel) {
        var menu = $(sel);
        var wasOpen = menu.hasClass("open");
        closeMenus();
        if (wasOpen) return;
        var r = btn.getBoundingClientRect();
        var top = Math.round(r.bottom + 4);
        menu.css({ top: top, left: 0, maxHeight: Math.max(120, window.innerHeight - top - 8) }).addClass("open");
        var w = menu.outerWidth();
        var left = r.left + w <= window.innerWidth - 6 ? r.left : r.right - w;
        menu.css("left", Math.round(Math.max(6, Math.min(left, window.innerWidth - w - 6))));
    }

    function renderPowerMenu() {
        var st = vm ? vm.state : "";
        var items = [];
        if (st === "off" || st === "crashed") items.push(["start", t("tb/start", "Start")]);
        if (st === "running" || st === "paused") items.push(["shutdown", t("tb/shutdown", "Shut down")]);
        if (st === "running") items.push(["pause", t("tb/pause", "Pause")]);
        if (st === "paused" || st === "io-error") items.push(["resume", t("tb/resume", "Resume")]);
        if (st === "running" || st === "shutting-down") items.push(["reset", t("tb/reset", "Reset")]);
        if (VMC.isActive(st)) items.push(["poweroff", t("tb/poweroff", "Power off")]);
        $("#c-power-menu").html(items.map(function (i) { return '<div data-a="' + i[0] + '">' + esc(i[1]) + "</div>"; }).join(""));
        $("#c-power-menu [data-a]").on("click", function () {
            $(".menu").removeClass("open");
            power($(this).data("a"));
        });
    }

    // renderDiscMenu lists each CD drive with its disc and what can go in.
    function renderDiscMenu() {
        var cds = (cfg && cfg.cdroms) || [];
        var html = [];
        cds.forEach(function (cd, i) {
            if (i > 0) html.push("<hr>");
            html.push('<div class="head">' + esc(t("sec/cd", "CD drive {n}", { n: i + 1 }) + ": " + (cd.vpath ? VMC.discName(cd.vpath) : t("sec/cdEmpty", "Empty"))) + "</div>");
            html.push('<div data-pick="' + i + '">' + esc(t("wiz/chooseIso", "Choose ISO file...")) + "</div>");
            drivers.forEach(function (n) {
                html.push('<div data-driver="' + i + '" data-name="' + esc(n) + '">' + esc(VMC.discName(VMC.DRIVERS + n)) + "</div>");
            });
            if (cd.vpath) html.push('<div data-eject="' + i + '">' + esc(t("set/eject", "Eject")) + "</div>");
        });
        if (!cds.length) html.push('<div class="head">' + esc(t("screen/noDrives", "This VM has no CD drive.")) + "</div>");
        $("#c-disc-menu").html(html.join(""));
        var put = function (drive, vpath) {
            $(".menu").removeClass("open");
            VMC.post("media", { id: id, drive: drive, vpath: vpath }).then(function () {
                VMC.toast(vpath ? t("screen/discIn", "Disc changed.") : t("screen/discOut", "Disc ejected."), "ok");
                poll();
            }).catch(function (e) { VMC.toast(e.message, "err"); });
        };
        $("#c-disc-menu [data-pick]").on("click", function () {
            var drive = $(this).data("pick");
            $(".menu").removeClass("open");
            VMC.pickFile(["iso"], "iso", function (vpath) { put(drive, vpath); });
        });
        $("#c-disc-menu [data-driver]").on("click", function () { put($(this).data("driver"), VMC.DRIVERS + $(this).data("name")); });
        $("#c-disc-menu [data-eject]").on("click", function () { put($(this).data("eject"), ""); });
    }

    // confirmed asks in the page (never window.confirm) before an action that loses work.
    function confirmed(action, go) {
        if (action !== "poweroff" && action !== "reset") { go(); return; }
        var name = vm ? vm.name : "";
        var off = action === "poweroff";
        $("#cf-title").text(off ? t("confirm/poweroffTitle", "Power off {name}?", { name: name }) : t("confirm/resetTitle", "Reset {name}?", { name: name }));
        $("#cf-body").html("<p>" + esc(off
            ? t("confirm/poweroffText", "This is like pulling the power plug: anything not saved inside the virtual machine is lost. To let the guest shut down by itself, use Shut down instead.")
            : t("confirm/resetText", "The virtual machine restarts at once, like pressing a reset button. Anything not saved inside it is lost.")) + "</p>");
        $("#cf-ok").text(off ? t("tb/poweroff", "Power off") : t("tb/reset", "Reset")).off("click").on("click", function () { $("#confirm").addClass("hidden"); go(); });
        $("#confirm [data-close]").off("click").on("click", function () { $("#confirm").addClass("hidden"); });
        $("#confirm").removeClass("hidden");
    }

    function power(action) {
        confirmed(action, function () {
            if (action === "start") wanted = true;
            VMC.post("power", { id: id, action: action }).then(function () {
                VMC.toast(t("screen/done", "Done."), "ok");
                poll();
            }).catch(function (e) { VMC.toast(e.message, "err"); });
        });
    }

    // poll follows the VM's state and (re)connects the screen while it runs.
    function poll() {
        if (!id) {
            overlay(t("screen/noVM", "No virtual machine given."));
            return;
        }
        VMC.get("get", { id: id }).then(function (d) {
            vm = d.status;
            cfg = d.config;
            var si = VMC.stateInfo(vm.state);
            $("#c-badge").html(VMC.osBadge(vm.osType, "small"));
            $("#c-name").text(vm.name);
            $("#c-state").attr("class", "pill " + si[1]).text(si[0]);
            var title = vm.name + " - " + t("screen/title", "Screen");
            if (document.title !== title) {
                document.title = title;
                if (typeof ao_module_setWindowTitle === "function") ao_module_setWindowTitle(title);
            }
            var active = VMC.isActive(vm.state);
            $("#c-cad, #c-keys, #c-type, #c-shot").prop("disabled", !active || !rfb);
            $("#c-disc").prop("disabled", !active);
            if (!active) {
                disconnect();
                wanted = true; // connect again as soon as it runs
                var text = vm.state === "starting" ? t("state/starting", "Starting")
                    : vm.state === "crashed" ? (vm.error || t("state/crashed", "Stopped unexpectedly"))
                        : t("screen/off", "The virtual machine is powered off.");
                overlay(text, vm.state === "starting" ? null : ["start", t("tb/start", "Start")]);
                return;
            }
            if (!rfb && !connecting && wanted) connect();
        }).catch(function (e) { overlay(e.message, ["retry", t("screen/retry", "Try again")]); });
    }

    function overlay(text, button) {
        var o = $("#c-over").removeClass("hidden");
        var html = '<div class="big">' + esc(text) + "</div>" + (button ? '<button class="btn primary" id="c-over-btn">' + esc(button[1]) + "</button>" : "");
        if (o.data("html") === html) return;
        o.data("html", html).html(html);
        $("#c-over-btn").on("click", function () {
            if (button[0] === "start") power("start");
            else { wanted = true; poll(); }
        });
    }

    function hideOverlay() {
        $("#c-over").addClass("hidden").data("html", "");
    }

    function connect() {
        connecting = true;
        overlay(t("screen/connecting", "Connecting to the screen..."));
        var url = VMC.wsURL("console/vnc?id=" + encodeURIComponent(id));
        try {
            rfb = new RFB(document.getElementById("screen"), url, { wsProtocols: ["binary"], shared: true });
        } catch (e) {
            connecting = false;
            rfb = null;
            overlay(e.message, ["retry", t("screen/retry", "Try again")]);
            return;
        }
        rfb.scaleViewport = fit;
        rfb.resizeSession = false;
        rfb.focusOnClick = true;
        rfb.background = "#111";
        var mine = rfb;
        rfb.addEventListener("connect", function () {
            connecting = false;
            hideOverlay();
            $("#c-cad, #c-keys, #c-type, #c-shot").prop("disabled", false);
            mine.focus();
        });
        rfb.addEventListener("disconnect", function (e) {
            if (rfb !== mine) return; // we closed it ourselves
            connecting = false;
            rfb = null;
            $("#c-cad, #c-keys, #c-type, #c-shot").prop("disabled", true);
            // No automatic retry: a broken bridge would loop. If the VM simply
            // stopped, the next poll shows "powered off" and reconnects later.
            wanted = false;
            overlay(e.detail && e.detail.clean ? t("screen/closed", "The screen was closed.") : t("screen/lost", "The connection to the screen was lost."),
                ["retry", t("screen/reconnect", "Reconnect")]);
            poll();
        });
        rfb.addEventListener("securityfailure", function (e) {
            VMC.toast((e.detail && e.detail.reason) || "security failure", "err");
        });
    }

    function disconnect() {
        if (rfb) {
            var r = rfb;
            rfb = null;
            try { r.disconnect(); } catch (e) { }
        }
        connecting = false;
    }

    // typeText sends text key by key. Printable characters map to their keysym:
    // Latin-1 directly, everything else as 0x01000000 + code point.
    function typeText(text) {
        if (!rfb || !text) return;
        var chars = Array.from(text);
        var i = 0;
        var step = function () {
            if (!rfb || i >= chars.length) { if (rfb) rfb.focus(); return; }
            var ch = chars[i++];
            var cp = ch.codePointAt(0);
            if (ch === "\n") rfb.sendKey(K.ret, "Enter");
            else if (ch === "\t") rfb.sendKey(K.tab, "Tab");
            else if (cp >= 0x20 && cp <= 0xff) rfb.sendKey(cp, null);
            else if (cp > 0xff) rfb.sendKey(0x01000000 | cp, null);
            setTimeout(step, 12);
        };
        step();
    }

    function screenshot() {
        var a = document.createElement("a");
        a.href = VMC.url("screenshot?id=" + encodeURIComponent(id) + "&w=1920&t=" + Date.now());
        var name = (vm ? vm.name : "vm").replace(/[^\w.-]+/g, "_");
        a.download = name + "-" + new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + ".png";
        document.body.appendChild(a);
        a.click();
        a.remove();
    }
})();
