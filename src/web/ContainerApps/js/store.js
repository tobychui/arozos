/*
    Store tab of Container Apps, for administrators on a host with Docker.

    Lists the apps of CasaOS compatible stores (mod/appstore,
    /system/appstore/*). Lists are only downloaded when the tab is opened for
    the first time, when a store is added and when the administrator asks for
    it, unless the nightly update was turned on.

    index.html calls init() with its helpers once it knows that the user is an
    administrator, and show() when the tab is opened. Installing is in
    install.js.
*/
var ContainerAppStore = (function(){
    "use strict";

    var API = "../system/appstore/";
    var DEFAULT_ICON = "img/app.svg";
    //The order stores use for the categories they all share
    var CATEGORIES = ["media", "productivity", "home", "networking", "ai", "finance", "social", "developer", "others"];
    //Messages of the server that a user can run into, by their English text
    var SERVER_MESSAGES = {
        "This store is already in the list": "stores/errDuplicate",
        "There are too many stores in the list": "stores/errTooMany",
        "Enter the web address of a store": "stores/errEmpty",
        "The address must start with https:// or http://": "stores/errScheme",
        "The address must not contain a user name or password": "stores/errLogin",
        "Store not found": "stores/errGone",
        "App not found": "store/errNoApp",
        "This store has not been downloaded yet": "stores/never",
        "Enter the full path of a folder": "datafolder/errPath",
        "This folder belongs to the operating system": "datafolder/errSystem",
        "Containers can only use folders on a local drive": "datafolder/errDrive",
        "This app was not installed from a store": "uninstall/errGone",
        "This task is not known any more": "job/errGone",
        "This task cannot be canceled": "job/errCancel",
        "This app is already being installed or uninstalled": "job/errBusy",
        "Permission Denied": "common/denied"
    };
    var INSTALLED = "*installed"; //The chip next to the categories

    var T, toast, lang = "en-us";
    var info = {Sources: [], Settings: {}, Architecture: ""};
    var apps = [];
    var filter = {source: "", category: "", text: "", unsupported: false};
    var opened = false, pollTimer = null, asked = false;
    //infoRequest counts the questions about the stores. awaiting is the first one
    //asked after a download was accepted, 0 when none is waited for
    var infoRequest = 0, awaiting = 0;
    var appsRequest = 0, detailRequest = 0;
    var shownApp = null, dataFolder = null;

    /* ---------------- Helpers ---------------- */
    function el(tag, className, text){
        var node = $("<" + tag + ">");
        if (className){ node.addClass(className); }
        if (text !== undefined){ node.text(text); }
        return node;
    }
    function serverMessage(message){
        return SERVER_MESSAGES[message] ? T(SERVER_MESSAGES[message], message) : message;
    }
    function failed(){
        toast(T("store/requestFailed", "The request failed. Try again."), false);
    }
    //Changes need a token, which is good for one request. ended is called when it
    //is over, whatever came out
    function post(path, data, done, ended){
        function over(){ if (ended){ ended(); } }
        $.get("../system/csrf/new", function(token){
            $.post(API + path, $.extend({csrft: token}, data), function(result){
                if (result && result.error !== undefined){
                    toast(serverMessage(result.error), false);
                    return;
                }
                if (done){ done(result); }
            }).fail(failed).always(over);
        }).fail(function(){ failed(); over(); });
    }
    //refused gets the message, and whether the server did not answer at all
    function get(path, data, done, refused){
        refused = refused || function(message){ toast(message, false); };
        $.get(API + path, data, function(result){
            if (!result || result.error !== undefined){
                refused(serverMessage(result ? result.error : ""), false);
                return;
            }
            done(result);
        }).fail(function(){ refused(T("store/requestFailed", "The request failed. Try again."), true); });
    }
    function dateText(seconds){
        var date = new Date(seconds * 1000);
        try {
            return date.toLocaleString(lang, {dateStyle: "medium", timeStyle: "short"});
        } catch (e) {
            return date.toLocaleString();
        }
    }
    function sizeText(bytes){
        return (bytes / 1048576).toFixed(1) + " MB";
    }
    function sourceOf(id){
        return info.Sources.filter(function(s){ return s.ID === id; })[0] || null;
    }
    function sourceName(source){
        if (source.Name){ return source.Name; }
        return source.URL.replace(/^https?:\/\//, "");
    }
    function categoryKey(category){
        return String(category || "others").toLowerCase();
    }
    function categoryName(category){
        return T("store/category/" + categoryKey(category), category || "Others");
    }
    function imageURL(app, kind, index){
        var source = sourceOf(app.Source);
        return API + "image?" + $.param({source: app.Source, app: app.ID, kind: kind, index: index || 0, v: source ? source.UpdatedAt : 0});
    }
    function iconImage(app){
        return $('<img class="st-icon" alt="" loading="lazy">')
            .on("error", function(){ $(this).off("error").attr("src", DEFAULT_ICON); })
            .attr("src", app.HasIcon ? imageURL(app, "icon") : DEFAULT_ICON);
    }
    //Why the last download of a store failed, as a sentence
    function errorText(source){
        var texts = {
            hostnotfound: "This address was not found. Check it, and the internet connection of this server.",
            network: "No connection to the store.",
            timeout: "The store did not answer in time.",
            status: "The store answered with error {detail}.",
            private: "The store redirects to an address in the local network ({detail}).",
            notzip: "There is no store at this address. It has to be the address of a zip file.",
            version2: "This is a version 2 store (store.json), which is not supported yet. Look for the zip address of the store.",
            noapps: "The file at this address holds no apps.",
            toobig: "The store is too large.",
            internal: "The store could not be saved: {detail}"
        };
        var fallback = texts[source.ErrorCode] || source.ErrorCode;
        return T("stores/error/" + source.ErrorCode, fallback, {detail: source.ErrorDetail});
    }

    /* ---------------- Data ---------------- */
    function loadInfo(done){
        var request = ++infoRequest;
        $.get(API + "info", {lang: lang}, function(data){
            if (!data || data.error !== undefined){
                if (done){ done(false); }
                return;
            }
            var before = info;
            info = data;
            info.Sources = info.Sources || [];
            renderSources();
            renderStores();
            renderNotices();
            //The list changed when a download ended, also one that was over
            //before it was ever seen running
            var ended = info.Sources.some(function(now){
                var old = before.Sources.filter(function(s){ return s.ID === now.ID; })[0];
                if (now.Refreshing){ return false; }
                return old ? old.Refreshing || old.CheckedAt !== now.CheckedAt : now.CheckedAt > 0;
            });
            //Two checks within a second look the same, so an accepted one counts too
            if (awaiting && request >= awaiting && !busy()){
                awaiting = 0;
                ended = true;
            }
            if (ended){
                loadApps();
                if (asked && !busy()){
                    asked = false;
                    if (!info.Sources.some(function(s){ return s.Enabled && s.ErrorCode; })){
                        toast(T("store/updated", "The app lists are up to date"), true);
                    }
                }
            }
            poll();
            if (done){ done(true); }
        }).fail(function(){
            if (done){ done(false); }
        });
    }
    function busy(){
        return info.Sources.some(function(s){ return s.Refreshing; });
    }
    //Follows running downloads until the last one ends
    function poll(){
        clearTimeout(pollTimer);
        if (busy()){
            pollTimer = setTimeout(function(){
                loadInfo(function(ok){ if (!ok){ poll(); } });
            }, 1000);
        }
        $("#stRefresh").prop("disabled", busy()).find("i").toggleClass("loading", busy());
    }
    function loadApps(){
        var request = ++appsRequest;
        $.get(API + "apps", {lang: lang}, function(list){
            if (request !== appsRequest){ return; }
            apps = Array.isArray(list) ? list : [];
            renderApps();
        });
    }
    //id is one store, or empty for every store that is on
    function refresh(id, quiet){
        post("sources/refresh", id ? {id: id} : {}, function(){
            asked = !quiet;
            awaiting = infoRequest + 1;
            loadInfo();
        });
    }

    /* ---------------- App list ---------------- */
    function renderSources(){
        var enabled = info.Sources.filter(function(s){ return s.Enabled; });
        if (filter.source && !enabled.some(function(s){ return s.ID === filter.source; })){
            filter.source = "";
        }
        var select = $("#stSource").empty();
        select.append(el("option", "", T("store/allStores", "All stores")).val(""));
        enabled.forEach(function(source){
            select.append(el("option", "", sourceName(source)).val(source.ID));
        });
        select.val(filter.source);
    }
    function inSource(app){
        return !filter.source || app.Source === filter.source;
    }
    function renderCategories(list){
        var names = {};
        list.forEach(function(app){ names[categoryKey(app.Category)] = app.Category; });
        var keys = Object.keys(names).sort(function(a, b){
            var x = CATEGORIES.indexOf(a), y = CATEGORIES.indexOf(b);
            if (x >= 0 && y >= 0){ return x - y; }
            if (x >= 0 || y >= 0){ return x >= 0 ? -1 : 1; }
            return a < b ? -1 : 1;
        });
        var installed = ContainerAppInstall.installed().length;
        if (installed){ keys.unshift(INSTALLED); }
        if (filter.category && keys.indexOf(filter.category) < 0){
            filter.category = "";
        }
        var bar = $("#stCategories").empty();
        if (keys.length === 0){ return; }
        [""].concat(keys).forEach(function(key){
            var label = key === INSTALLED ? T("store/installed", "Installed ({n})", {n: installed})
                : (key ? categoryName(names[key]) : T("store/allCategories", "All"));
            bar.append(el("button", "st-chip" + (key === filter.category ? " active" : ""), label)
                .attr("aria-pressed", key === filter.category)
                .on("click", function(){ filter.category = key; renderApps(); }));
        });
    }
    function renderApps(){
        var here = apps.filter(inSource);
        var hidden = here.filter(function(app){ return app.Unsupported; }).length;
        $("#stUnsupportedRow").toggleClass("hidden", hidden === 0);
        $("#stUnsupportedText").text(T("store/showUnsupported", "Show {n} apps that cannot run on this server", {n: hidden}));
        var usable = here.filter(function(app){ return filter.unsupported || !app.Unsupported; });
        renderCategories(usable);
        if (filter.category === INSTALLED){
            renderInstalled();
            return;
        }

        var words = filter.text.toLowerCase().split(/\s+/).filter(Boolean);
        var shown = usable.filter(function(app){
            if (filter.category && categoryKey(app.Category) !== filter.category){ return false; }
            var text = [app.Title, app.Tagline, app.Developer, app.ID].join(" ").toLowerCase();
            return words.every(function(word){ return text.indexOf(word) >= 0; });
        });
        $("#stCount").text(here.length === 0 ? "" : (shown.length === usable.length
            ? T("store/count", "{n} apps", {n: shown.length})
            : T("store/countOf", "{n} of {total} apps", {n: shown.length, total: usable.length})));

        var severalStores = !filter.source && info.Sources.filter(function(s){ return s.Enabled; }).length > 1;
        var grid = $("#stGrid").empty();
        shown.forEach(function(app){
            var tile = $('<div class="st-tile" tabindex="0" role="button"></div>').toggleClass("off", !!app.Unsupported);
            var details = el("div", "st-info").append(el("div", "st-name", app.Title).attr("title", app.Title), el("div", "st-tag", app.Tagline));
            var pills = el("div").append(el("span", "pill", categoryName(app.Category)));
            if (severalStores && sourceOf(app.Source)){ pills.append(el("span", "pill", sourceName(sourceOf(app.Source)))); }
            if (app.Unsupported){ pills.append(el("span", "pill warn", unsupportedLabel(app))); }
            if (ContainerAppInstall.copiesOf(app).length){ pills.append(el("span", "pill blue", T("installed/title", "Installed"))); }
            tile.append(iconImage(app), details.append(pills));
            tile.on("click", function(){ openApp(app); });
            tile.on("keydown", function(e){
                if (e.key === "Enter" || e.key === " "){ e.preventDefault(); openApp(app); }
            });
            grid.append(tile);
        });
        renderEmpty(shown.length, here.length);
    }
    //Also apps of a store that is gone or turned off
    function renderInstalled(){
        var words = filter.text.toLowerCase().split(/\s+/).filter(Boolean);
        var shown = ContainerAppInstall.installed().filter(function(item){
            var text = (item.Title + " " + item.Name).toLowerCase();
            return words.every(function(word){ return text.indexOf(word) >= 0; });
        });
        $("#stUnsupportedRow").addClass("hidden");
        $("#stCount").text(T("store/count", "{n} apps", {n: shown.length}));
        var grid = $("#stGrid").empty();
        shown.forEach(function(item){
            var app = apps.filter(function(a){ return a.Source === item.Source && a.ID === item.App; })[0];
            var icon = app ? iconImage(app) : $('<img class="st-icon" alt="">').on("error", function(){ $(this).off("error").attr("src", DEFAULT_ICON); })
                .attr("src", item.Slug ? "../system/appproxy/icon?" + $.param({slug: item.Slug}) : DEFAULT_ICON);
            var tile = $('<div class="st-tile" tabindex="0" role="button"></div>');
            tile.append(icon, el("div", "st-info").append(el("div", "st-name", item.Title), el("div", "st-tag", item.Name), ContainerAppInstall.stateLabel(item)));
            tile.on("click", function(){ if (app){ openApp(app); }else{ openInstalled(item); } });
            tile.on("keydown", function(e){
                if (e.key === "Enter" || e.key === " "){ e.preventDefault(); tile.trigger("click"); }
            });
            grid.append(tile);
        });
        renderEmpty(shown.length, 1);
    }
    function renderEmpty(shown, available){
        $("#stEmpty").toggleClass("hidden", shown > 0);
        if (shown > 0){ return; }
        var text;
        if (available > 0){
            text = T("store/noMatch", "No app matches.");
        }else if (busy()){
            text = T("store/downloading", "Downloading the app lists...");
        }else if (!info.Sources.some(function(s){ return s.Enabled; })){
            text = T("store/noStores", "No store is turned on. Use Stores to turn one on or to add one.");
        }else{
            text = T("store/noApps", "There are no apps to show. Use Check for updates to download the app lists.");
        }
        $("#stEmptyText").text(text);
    }
    function unsupportedLabel(app){
        return app.Unsupported === "casaos" ? T("store/needsCasaOS", "Needs CasaOS") : T("store/otherArch", "Other processor");
    }
    //Running downloads and stores that could not be updated
    function renderNotices(){
        var area = $("#stNotices").empty();
        info.Sources.forEach(function(source){
            if (!source.Enabled){ return; }
            if (source.Refreshing){
                area.append(el("div", "ca-note info", T("store/progress", "Downloading {name}: {size}", {name: sourceName(source), size: sizeText(source.Received)})));
            }else if (source.ErrorCode){
                var text = T("store/failed", "{name} could not be updated.", {name: sourceName(source)}) + " " + errorText(source);
                if (source.UpdatedAt > 0){
                    text += " " + T("store/oldList", "You see its list of {date}.", {date: dateText(source.UpdatedAt)});
                }
                area.append(el("div", "ca-note warn", text));
            }
        });
        if (apps.length === 0){ renderEmpty(0, 0); }
    }

    /* ---------------- App page ---------------- */
    function section(icon, title){
        var node = el("div", "ca-section");
        node.append(el("div", "ca-section-title").append($("<i>").addClass(icon + " icon"), el("span", "", title)));
        return node;
    }
    function openApp(app){
        var request = ++detailRequest;
        $("#stDetailTitle").text(app.Title);
        $("#stDetailFoot").empty();
        $("#stDetailBody").empty().append(el("div", "ca-empty", T("common/loading", "Loading...")));
        openDrawer("#stDetail");
        $.get(API + "app", {source: app.Source, app: app.ID, lang: lang}, function(data){
            if (request !== detailRequest){ return; }
            if (!data || data.error !== undefined){
                $("#stDetailBody").empty().append(el("div", "ca-empty", serverMessage(data ? data.error : "")));
                return;
            }
            renderDetail(data);
        }).fail(function(){
            if (request === detailRequest){ closeDrawers(); }
            failed();
        });
    }
    function openInstalled(item){
        detailRequest++;
        $("#stDetailTitle").text(item.Title);
        $("#stDetailFoot").empty();
        $("#stDetailBody").empty().append(
            el("div", "ca-note", T("installed/nostore", "Its store is no longer in the list, so there is nothing more to show.")),
            section("check circle outline", T("installed/title", "Installed")).append(ContainerAppInstall.installedCard(item)));
        openDrawer("#stDetail");
    }
    function renderDetail(app){
        shownApp = app;
        ContainerAppInstall.footer(app);
        var body = $("#stDetailBody").empty().scrollTop(0);
        body.append(el("div", "st-head").append(iconImage(app), el("div").append(el("b", "", app.Title), el("span", "", app.Tagline))));

        if (app.Unsupported === "casaos"){
            body.append(el("div", "ca-note warn", T("detail/casaosWarning", "This app works on CasaOS itself, so it cannot run on ArozOS.")));
        }else if (app.Unsupported){
            body.append(el("div", "ca-note warn", T("detail/archWarning", "This app is made for {list} processors. This server has {arch}.",
                {list: (app.Architectures || []).join(", "), arch: info.Architecture})));
        }

        ContainerAppInstall.sections(app).forEach(function(part){ body.append(part); });

        var facts = el("div", "st-facts");
        function fact(label, value){
            if (value){ facts.append(el("div").append(el("label", "", label), el("span", "", value))); }
        }
        var source = sourceOf(app.Source);
        fact(T("detail/version", "Version"), app.Version);
        fact(T("detail/category", "Category"), categoryName(app.Category));
        fact(T("detail/developer", "Developer"), app.Developer);
        fact(T("detail/author", "Packaged by"), app.Author);
        fact(T("detail/store", "Store"), source ? sourceName(source) : "");
        fact(T("detail/architectures", "Processors"), (app.Architectures || []).join(", "));
        fact(T("detail/updated", "Updated"), app.UpdatedOn);
        var links = el("div", "st-links");
        [[app.Website, T("detail/website", "Website")], [app.Repo, T("detail/repo", "Source code")], [app.Docs, T("detail/docs", "Documentation")]].forEach(function(link){
            if (link[0]){
                links.append(el("a", "", link[1]).attr({href: link[0], target: "_blank", rel: "noopener noreferrer"}));
            }
        });
        var about = section("info circle", T("detail/about", "About")).append(facts);
        if (links.children().length){ about.append(links); }
        body.append(about);

        if (app.Tips && app.Tips.length){
            var tips = section("lightbulb outline", T("detail/tips", "Good to know"));
            app.Tips.forEach(function(tip){ tips.append(el("div", "st-text", tip)); });
            body.append(tips);
        }
        if (app.Description){
            body.append(section("align left", T("detail/description", "Description")).append(el("div", "st-text", app.Description)));
        }
        if (app.Screenshots > 0){
            var shots = el("div", "st-shots");
            var pictures = section("image outline", T("detail/screenshots", "Screenshots")).append(shots);
            for (var i = 0; i < app.Screenshots; i++){
                shots.append(screenshot(app, i, shots, pictures));
            }
            body.append(pictures);
        }
        if (app.ReleaseNotes){
            body.append(section("bullhorn", T("detail/notes", "Release notes")).append(el("div", "st-text", app.ReleaseNotes)));
        }
        var images = section("cube", T("detail/images", "Container images"));
        (app.Images || []).forEach(function(image){ images.append(el("div", "st-text ca-mono", image)); });
        images.append($('<details class="st-compose"></details>').append(
            el("summary", "", T("detail/compose", "Show compose file")), el("pre", "ca-mono", app.Compose)));
        body.append(images);
    }
    function screenshot(app, index, shots, pictures){
        var url = imageURL(app, "screenshot", index);
        var link = $('<a target="_blank" rel="noopener"></a>').attr("href", url);
        return link.append($('<img alt="" loading="lazy">').on("error", function(){
            link.remove();
            if (shots.children().length === 0){ pictures.remove(); }
        }).attr("src", url));
    }

    /* ---------------- Stores and settings ---------------- */
    function renderStores(){
        var list = $("#stStoreList").empty();
        if (info.Sources.length === 0){
            list.append(el("div", "ca-hint", T("stores/none", "There are no stores in the list.")));
        }
        info.Sources.forEach(function(source){
            var row = el("div", "st-store");
            var name = sourceName(source);
            var toggle = $('<input type="checkbox">').prop("checked", source.Enabled)
                .attr({title: T("stores/show", "Show the apps of this store"), "aria-label": T("stores/show", "Show the apps of this store") + ": " + name});
            toggle.on("change", function(){ setEnabled(source, this.checked); });
            var details = el("div", "st-info").append(el("b", "", name));
            details.append(el("div", "ca-mono", source.URL));
            if (source.Refreshing){
                details.append(el("div", "", T("store/progress", "Downloading {name}: {size}", {name: name, size: sizeText(source.Received)})));
            }else{
                var state = source.UpdatedAt > 0 ? T("store/count", "{n} apps", {n: source.Apps}) : T("stores/never", "Not downloaded yet");
                if (source.Skipped > 0){ state += ", " + T("stores/skipped", "{n} could not be read", {n: source.Skipped}); }
                if (source.CheckedAt > 0){ state += " · " + T("stores/checked", "Last checked: {date}", {date: dateText(source.CheckedAt)}); }
                details.append(el("div", "", state));
                if (source.ErrorCode){ details.append(el("div", "st-error", errorText(source))); }
            }
            var check = $('<button class="ca-btn sm"><i class="sync icon"></i></button>').prop("disabled", source.Refreshing)
                .attr({title: T("store/check", "Check for updates"), "aria-label": T("store/check", "Check for updates") + ": " + name});
            check.on("click", function(){ refresh(source.ID); });
            var remove = $('<button class="ca-btn sm danger"><i class="trash alternate outline icon"></i></button>')
                .attr({title: T("stores/remove", "Remove"), "aria-label": T("stores/remove", "Remove") + ": " + name});
            remove.on("click", function(){ removeStore(source); });
            list.append(row.append(toggle, details, el("div", "ca-actions").append(check, remove)));
        });
        $("#stAuto").prop("checked", !!(info.Settings && info.Settings.AutoRefresh));
        renderDataFolder();
    }
    //Shown once a folder was chosen, which the first install asks for
    function renderDataFolder(){
        var folder = info.Settings && info.Settings.DataFolder;
        $("#stFolder").toggleClass("hidden", !folder);
        if (!folder || dataFolder.val() === folder || dataFolder.is(":focus")){ return; }
        dataFolder.val(folder);
    }
    function setEnabled(source, enabled){
        post("sources/enable", {id: source.ID, enabled: enabled}, function(){
            loadInfo(function(){
                loadApps();
                downloadNew();
            });
        });
    }
    function removeStore(source){
        ssConfirm({
            title: T("stores/removeTitle", "Remove {name}?", {name: sourceName(source)}),
            text: T("stores/removeText", "Its apps are no longer listed. Containers you already have stay as they are."),
            confirmLabel: T("stores/remove", "Remove"),
            danger: true
        }, function(){
            post("sources/remove", {id: source.ID}, function(){
                loadInfo(loadApps);
            });
        });
    }
    function addStore(){
        var input = $("#stAddURL");
        var button = $("#stAdd").prop("disabled", true);
        setTimeout(function(){ button.prop("disabled", false); }, 800);
        post("sources/add", {url: input.val().trim()}, function(){
            input.val("");
            asked = false;
            awaiting = infoRequest + 1;
            loadInfo();
        });
    }
    //The first download of a store that was never asked, not an update
    function downloadNew(){
        info.Sources.forEach(function(source){
            if (source.Enabled && source.CheckedAt === 0 && !source.Refreshing){
                refresh(source.ID, true);
            }
        });
    }

    /* ---------------- Drawers ---------------- */
    function openDrawer(id){
        closeDrawers();
        $("#stShade, " + id).removeClass("hidden");
    }
    function closeDrawers(){
        $("#stShade, .st-drawer").addClass("hidden");
        ContainerAppInstall.closed();
    }
    //When the user closes one, who may have filled in a form
    function leaveDrawer(){
        if (ContainerAppInstall.busy()){
            ContainerAppInstall.leave();
        }else{
            closeDrawers();
        }
    }

    /* ---------------- Entry points ---------------- */
    //helpers: {T, toast, lang, apps}. apps opens, pins and edits the apps of
    //Container Apps by their slug. available is called when there is a store to show
    function init(helpers, available){
        T = helpers.T;
        toast = helpers.toast;
        lang = helpers.lang || lang;
        ContainerAppInstall.init({
            T: T, toast: toast, apps: helpers.apps, el: el, section: section, dateText: dateText, get: get, post: post,
            openDrawer: openDrawer, closeDrawers: closeDrawers, reload: loadInfo,
            lang: function(){ return lang; }, info: function(){ return info; },
            installedChanged: function(){
                renderApps();
                if (shownApp && !$("#stDetail").hasClass("hidden")){ renderDetail(shownApp); }
            }
        });
        var folder = ContainerAppInstall.folderInput("");
        dataFolder = folder.field.attr("aria-label", T("datafolder/title", "Folder for the data of apps"));
        $("#stFolderRow").append(folder.row.append($('<button class="ca-btn primary" style="flex:0 0 auto;"></button>').text(T("common/save", "Save")).on("click", function(){
            var save = $(this).prop("disabled", true);
            ContainerAppInstall.saveDataFolder(dataFolder.val(), function(){ toast(T("stores/saved", "Saved"), true); }, function(){ save.prop("disabled", false); });
        })));
        $("#stSearch").attr("placeholder", T("store/search", "Search apps"));

        $("#stSource").on("change", function(){ filter.source = this.value; renderApps(); });
        $("#stSearch").on("input", function(){ filter.text = this.value; renderApps(); });
        $("#stUnsupported").on("change", function(){ filter.unsupported = this.checked; renderApps(); });
        $("#stRefresh").on("click", function(){ refresh(""); });
        $("#stStores").on("click", function(){ renderStores(); openDrawer("#stManage"); });
        $("#stAdd").on("click", addStore);
        $("#stAddURL").on("keydown", function(e){ if (e.key === "Enter"){ addStore(); } });
        $("#stAuto").on("change", function(){
            var enabled = this.checked;
            post("settings", {autorefresh: enabled}, function(){
                info.Settings.AutoRefresh = enabled;
                toast(T("stores/saved", "Saved"), true);
            });
        });
        $("#stShade, .stClose").on("click", leaveDrawer);
        $(document).on("keydown", function(e){
            if (e.key === "Escape" && $(".ss-dialog-back").length === 0){ leaveDrawer(); }
        });

        loadInfo(function(ok){
            if (ok && info.Available){ available(); }
        });
    }
    function show(){
        loadApps();
        ContainerAppInstall.show();
        if (!opened){
            opened = true;
            downloadNew();
        }
    }

    return {init: init, show: show};
})();
