/*
    Installing and removing store apps (mod/appstore, /system/appstore/*).

    An install runs on the server as a job, so the page can be closed while it
    works. The server checks every answer of the install form again and says
    which dangerous access has to be agreed to, so nothing here is relied on.

    store.js calls init() with the helpers both files use, and asks for the
    parts of the app page that depend on what is installed.
*/
var ContainerAppInstall = (function(){
    "use strict";

    var OTHER_PORT = "other";
    //The steps of a job, in order
    var STAGES = {install: ["folders", "pull", "start", "check", "publish"], uninstall: ["stop", "delete"]};
    //English texts of the codes the server sends
    var ACCESS = {
        privileged: "Full control of this server (privileged container)",
        docker: "Docker itself, and with it full control of this server",
        hostnetwork: "The network of this server, without separation",
        namespace: "What runs on this server ({detail})",
        container: "Another container ({detail})",
        capability: "The system right {detail}",
        unconfined: "Works without a protection of the system ({detail})",
        device: "A device of this server: {detail}",
        alldata: "The data of all apps: {detail}",
        shared: "Files that {by} already uses: {detail}",
        folder: "The folder {detail}",
        volume: "Storage outside the folder for app data: {detail}",
        setting: "A special setting: {detail}"
    };
    var PROBLEMS = {
        name: "The name \"{detail}\" cannot be used. Use small letters, digits, - and _, starting with a letter or digit.",
        nameused: "The name {detail} is already in use. Choose another one.",
        architecture: "This app is not made for the processor of this server.",
        casaos: "This app works on CasaOS itself, so it cannot run on ArozOS.",
        badport: "\"{detail}\" is not a port. Use a number from 1 to 65535.",
        badfolder: "\"{detail}\" is not the full path of a folder.",
        compose: "Docker does not accept the compose file: {detail}",
        portused: "Port {detail} is already used by {by}. Choose another one.",
        portrepeated: "Port {detail} is entered more than once.",
        webport: "The app does not publish port {detail}, which was chosen for its web page.",
        containername: "There is already a container named {detail}.",
        missingfile: "The file {detail} does not exist on this server. Create it first, or empty the field if the app works without it.",
        missingfolder: "The folder {detail} does not exist on this server. Create it first, or empty the field if the app works without it."
    };
    var STAGE_TEXTS = {
        folders: "Creating folders", pull: "Downloading", start: "Starting", check: "Checking that it keeps running",
        publish: "Adding it to Container Apps", stop: "Stopping", "delete": "Deleting"
    };

    var ui, T, el;
    var installed = [], jobs = [];
    var form = null;                            //The install that is being filled in
    var watched = {id: "", next: 0, timer: null}; //The job on the screen
    var jobsTimer = null;

    /* ---------------- Installed apps ---------------- */
    function loadInstalled(done){
        ui.get("installed", {}, function(list){
            installed = Array.isArray(list) ? list : [];
            ui.installedChanged();
            if (done){ done(); }
        });
    }
    function copiesOf(app){
        return installed.filter(function(item){ return item.Source === app.Source && item.App === app.ID; });
    }
    function stateLabel(item){
        var texts = {running: "Running", restarting: "Keeps restarting", stopped: "Stopped"};
        return el("span", "pill " + (item.State === "running" ? "green" : "warn"), T("state/" + item.State, texts[item.State] || item.State));
    }
    //What to do with one installed app
    function installedCard(item){
        var card = el("div", "st-installed");
        var name = el("div", "st-info").append(el("b", "", item.Title), stateLabel(item));
        name.append(el("div", "ca-hint", T("installed/facts", "Stack {name}, version {version}, installed on {date}",
            {name: item.Name, version: item.Version || "-", date: ui.dateText(item.InstalledAt)})));
        var actions = el("div", "st-buttons");
        if (item.Slug){
            actions.append(
                button("external alternate", T("manage/open", "Open"), "primary", function(){ ui.apps.open(item.Slug); }),
                button("thumbtack", T("apps/pin", "Add to desktop"), "", function(){ ui.apps.pin(item.Slug); }),
                button("linkify", T("installed/how", "How it opens"), "", function(){ ui.closeDrawers(); ui.apps.edit(item.Slug); }));
        }
        actions.append(button("trash alternate outline", T("installed/uninstall", "Uninstall"), "danger", function(){ uninstall(item); }));
        return card.append(name, actions);
    }
    function button(icon, label, className, click){
        return el("button", "ca-btn " + (className || "")).append($("<i>").addClass(icon + " icon"), document.createTextNode(" " + label)).on("click", click);
    }
    function uninstall(item){
        var folders = item.DataFolders || [];
        var options = {
            title: T("uninstall/title", "Uninstall {name}?", {name: item.Title}),
            text: T("uninstall/text", "Its containers are removed, and it disappears from Container Apps. Desktop shortcuts to it stop working."),
            confirmLabel: T("installed/uninstall", "Uninstall"),
            danger: true
        };
        if (folders.length){
            options.choices = [
                {value: "keep", label: T("uninstall/keep", "Keep its data"), note: T("uninstall/keepNote", "It is used again when you install the app again."), checked: true},
                {value: "delete", label: T("uninstall/delete", "Delete its data too"),
                    note: T("uninstall/deleteNote", "This cannot be undone. Deleted: {list}", {list: folders.join(", ")})}
            ];
        }else{
            options.text += "\n\n" + T("uninstall/noData", "Folders with its data are not deleted.");
        }
        ssConfirm(options, function(choice){
            ui.post("uninstall", {name: item.Name, deletedata: choice === "delete"}, function(reply){
                showJob(reply.Job);
                loadJobs();
            });
        });
    }

    /* ---------------- App page ---------------- */
    function accessList(list){
        var box = el("div", "st-access");
        var several = distinct(list.map(function(item){ return item.Service; }).filter(Boolean)).length > 1;
        list.forEach(function(item){
            var row = el("div", "st-access-row" + (item.Danger ? " danger" : ""));
            row.append($("<i>").addClass((item.Danger ? "exclamation triangle" : "check") + " icon"), el("span", "", accessText(item)));
            if (several && item.Service){ row.append(el("span", "pill", item.Service)); }
            box.append(row);
        });
        return box;
    }
    function accessText(item){
        return T("access/" + item.Kind, ACCESS[item.Kind] || item.Kind, {detail: item.Detail, by: item.By});
    }
    function distinct(list){
        return list.filter(function(value, i){ return list.indexOf(value) === i; });
    }
    //The sections of the app page that are about this server
    function sections(app){
        var parts = [];
        var copies = copiesOf(app);
        if (copies.length){
            var here = ui.section("check circle outline", T("installed/title", "Installed"));
            copies.forEach(function(item){ here.append(installedCard(item)); });
            parts.push(here);
        }
        if (app.Access && app.Access.length){
            var access = ui.section("shield alternate", T("access/title", "What it can use on this server"));
            access.append(accessList(app.Access));
            if (app.Access.some(function(item){ return item.Danger; })){
                access.append(el("div", "ca-hint st-last", T("access/hint", "Marked entries reach beyond the app itself. You are asked before it is installed.")));
            }
            parts.push(access);
        }
        return parts;
    }
    function footer(app){
        var foot = $("#stDetailFoot").empty();
        var copies = copiesOf(app).length;
        foot.append(el("div", "spacer"));
        foot.append(button("download", copies ? T("install/another", "Install another copy") : T("install/install", "Install"), copies ? "" : "primary", function(){ start(app); })
            .prop("disabled", !!app.Unsupported));
    }

    /* ---------------- Install form ---------------- */
    function start(app){
        form = {app: app, touched: false};
        $("#stInstallTitle").text(T("install/title", "Install {name}", {name: app.Title}));
        problems([]);
        ui.openDrawer("#stInstall");
        if (ui.info().Settings.DataFolder){
            loadPlan();
        }else{
            askDataFolder();
        }
    }
    //Asked once, before the first install
    function askDataFolder(){
        var body = $("#stInstallBody").empty();
        var part = ui.section("folder open outline", T("datafolder/title", "Folder for the data of apps"));
        part.append(el("div", "st-text", T("datafolder/text", "Apps keep their files on this server, each in a folder of its own. Choose where these folders are made. Pick a drive with enough space: moving them later is manual work.")));
        var input = folderInput(ui.info().DefaultDataFolder);
        body.append(part.append(input.row, el("div", "ca-hint st-last", T("datafolder/hint", "You can change it later in Stores. Apps that are already installed keep theirs."))));
        foot(T("common/continue", "Continue"), "arrow right", function(ready){
            saveDataFolder(input.field.val(), loadPlan, ready);
        });
    }
    function saveDataFolder(folder, done, ended){
        ui.post("settings", {datafolder: folder.trim()}, function(){
            ui.reload(done);
        }, ended);
    }
    function foot(label, icon, click){
        var confirm = button(icon, label, "primary", function(){
            confirm.prop("disabled", true);
            click(function(){ confirm.prop("disabled", false); });
        });
        $("#stInstallFoot").empty().append(el("div", "spacer"), button("close", T("common/cancel", "Cancel"), "", leave), confirm);
    }
    function loadPlan(){
        var current = form;
        $("#stInstallBody").empty().append(el("div", "ca-empty", T("common/loading", "Loading...")));
        $("#stInstallFoot").empty();
        ui.get("plan", {source: form.app.Source, app: form.app.ID, lang: ui.lang()}, function(plan){
            if (current !== form){ return; }
            form.plan = plan;
            renderForm();
        }, function(message){
            if (current === form){ $("#stInstallBody").empty().append(el("div", "ca-note warn", message)); }
        });
    }
    //A path of this server, typed or picked on a drive
    function folderInput(value){
        var field = $('<input class="ca-input ca-mono" autocomplete="off" spellcheck="false">').val(value);
        var choose = button("folder open outline", T("common/choose", "Choose"), "", function(){
            ao_module_openFileSelector(function(files){
                if (!files || !files.length){ return; }
                ui.get("hostpath", {path: files[0].filepath}, function(result){
                    field.val(result.Path).trigger("input");
                });
            }, "user:/", "folder", false, {path_memory_key: "appstore_folder"});
        }).css("flex", "0 0 auto");
        return {field: field, row: el("div", "ca-row").append(field, choose)};
    }
    function fieldRow(label, description, service, pills){
        var row = el("div", "ca-field");
        var head = el("label").append(el("span", "ca-mono", label));
        if (form.several){ head.append(" ", el("span", "pill", service)); }
        (pills || []).forEach(function(pill){ head.append(" ", pill); });
        row.append(head);
        if (description){ row.append(el("div", "ca-hint st-above", description)); }
        return row;
    }
    function renderForm(){
        var plan = form.plan;
        var fields = plan.Ports.concat(plan.Folders, plan.Settings);
        form.several = distinct(fields.map(function(field){ return field.Service; })).length > 1;
        form.ports = {}; form.folders = {}; form.settings = {}; form.compose = null;

        var body = $("#stInstallBody").empty().scrollTop(0);
        if (plan.Remembered){
            body.append(el("div", "ca-note info", T("install/remembered", "The data of an earlier install is still there, so the settings are filled in as they were. A database only opens with the password it was made with.")));
        }
        if (plan.HostNetwork){
            body.append(el("div", "ca-note info", T("install/hostnetwork", "This app uses the network of this server directly, so its ports cannot be changed here.")));
        }
        form.area = el("div").appendTo(body);
        if (plan.Ports.length){ form.area.append(portSection(plan)); }
        if (plan.Folders.length){ form.area.append(folderSection(plan)); }
        if (plan.Settings.length){ form.area.append(settingSection(plan)); }
        body.append(webSection(plan), nameSection(plan), composeSection());
        body.find(".ca-field:last-child").addClass("st-last");
        foot(T("install/install", "Install"), "download", function(ready){ submit([], ready); });
        $("#stInstallBody").off("input.form change.form").on("input.form change.form", function(){ form.touched = true; });
    }
    function portSection(plan){
        var part = ui.section("plug", T("install/ports", "Ports"));
        plan.Ports.forEach(function(port){
            var row = fieldRow(port.Target + "/" + port.Protocol, port.Description, port.Service);
            //Text, as a range such as 7000-7002 would be blanked in a number field and close the port
            var field = $('<input class="ca-input ca-mono" type="text" autocomplete="off" spellcheck="false">').val(port.Value)
                .attr("aria-label", port.Target + "/" + port.Protocol).on("input", updateWebPorts);
            form.ports[port.Key] = field;
            row.append(field);
            if (port.Wanted !== port.Value && port.Wanted){
                row.append(el("div", "ca-hint", T("install/portmoved", "The store suggests {port}, which is in use or not suitable.", {port: port.Wanted})));
            }
            part.append(row);
        });
        return part.append(el("div", "ca-hint st-last", T("install/portshint", "The ports of this server the app is reached at. An empty field keeps a port closed.")));
    }
    function folderSection(plan){
        var part = ui.section("folder outline", T("install/folders", "Folders"));
        plan.Folders.forEach(function(folder){
            var pills = folder.ReadOnly ? [el("span", "pill", T("install/readonly", "Read only"))] : [];
            var row = fieldRow(folder.Target, folder.Description, folder.Service, pills);
            var input = folderInput(folder.Value);
            input.field.attr("aria-label", folder.Target);
            form.folders[folder.Key] = input.field;
            row.append(input.row);
            if (folder.HasData){
                row.append(el("div", "ca-hint", T("install/hasdata", "There are files in this folder, which the app will use.")));
            }
            part.append(row);
        });
        return part.append(el("div", "ca-hint st-last", T("install/foldershint", "Above each field is the folder as the app sees it, in the field the one on this server. Missing folders are created.")));
    }
    function settingSection(plan){
        var part = ui.section("sliders horizontal", T("install/settings", "Settings"));
        var secrets = plan.Settings.filter(function(setting){ return setting.Secret; });
        if (secrets.length){
            var note = el("div", "ca-note warn", T("install/publicpasswords", "Marked passwords come from the store, where everybody can read them.") + " ");
            note.append($("<br>"), button("key", T("install/generate", "Generate new passwords"), "sm", function(){
                generatePasswords(secrets);
                note.removeClass("warn").addClass("info").text(T("install/generated", "New passwords were filled in. Write down the ones you need to sign in with."));
            }).css("margin-top", "8px"));
            part.append(note);
        }
        plan.Settings.forEach(function(setting){
            var pills = setting.Secret ? [el("span", "pill warn", T("install/publicpassword", "Public password"))] : [];
            var row = fieldRow(setting.Name, setting.Description, setting.Service, pills);
            var field = $('<input class="ca-input ca-mono" autocomplete="off" spellcheck="false">').val(setting.Value).attr("aria-label", setting.Name);
            form.settings[setting.Key] = field;
            part.append(row.append(field));
        });
        return part;
    }
    //The page the app opens with. It follows the port field it belongs to
    function webSection(plan){
        var part = ui.section("window maximize outline", T("install/web", "Web page"));
        form.webPort = $('<select class="ca-input"></select>');
        form.webOther = $('<input class="ca-input ca-mono" type="number" min="1" max="65535">').attr("aria-label", T("install/webother", "Another port"));
        form.webPath = $('<input class="ca-input ca-mono" autocomplete="off" spellcheck="false">').val(plan.Web.Path || "/").attr("placeholder", "/");
        form.webSecure = $('<input type="checkbox">').prop("checked", plan.Web.Secure);

        plan.Ports.forEach(function(port){
            if (port.Protocol === "tcp"){ form.webPort.append($("<option>").val("port:" + port.Key)); }
        });
        form.webPort.append($("<option>").val(OTHER_PORT).text(T("install/webother", "Another port")), $("<option>").val("").text(T("install/webnone", "It has no web page")));
        if (plan.WebKey){
            form.webPort.val("port:" + plan.WebKey);
        }else{
            form.webPort.val(plan.Web.Port ? OTHER_PORT : "");
            form.webOther.val(plan.Web.Port || "");
        }
        updateWebPorts();

        var details = el("div");
        details.append(el("div", "ca-row").append(
            el("div", "ca-field").append(el("label", "", T("editor/startPath", "Start path")), form.webPath),
            el("div", "st-https").append($('<label class="ca-check"></label>').append(form.webSecure, el("b", "", "HTTPS")))));
        details.append(el("div", "ca-note", T("install/webhint", "It opens at its own port of this server, in a new tab. That port has to be reachable, so this does not work through Cloudflare or a single forwarded port, and the ArozOS sign in does not protect it. Only install apps you trust: browsers also send the ArozOS sign in cookie to other ports of this address. You can choose another way with How it opens after the install.")));
        //Desktop programs of LinuxServer: the store names their HTTP port, on which browsers refuse the video
        var secure = plan.Ports.filter(function(port){ return port.Key === plan.SecureKey; })[0];
        var secureHint = secure ? el("div", "ca-note warn", T("install/needshttps", "Over plain HTTP the page of this app usually stays black. Choose the port with \"in the app: {target}\" above and tick HTTPS. The browser then warns about its certificate once.", {target: secure.Target})) : el("div", "hidden");
        function update(){
            var chosen = form.webPort.val();
            form.webOther.toggleClass("hidden", chosen !== OTHER_PORT);
            details.toggleClass("hidden", chosen === "");
            if (secure){
                secureHint.toggleClass("hidden", chosen === OTHER_PORT || (chosen === "port:" + secure.Key && form.webSecure.prop("checked")));
            }
        }
        form.webPort.add(form.webSecure).on("change", update);
        update();
        part.append(el("div", "ca-field").append(el("label", "", T("install/webport", "Port of the page")), el("div", "ca-row").append(form.webPort, form.webOther)), secureHint);
        return part.append(details);
    }
    function updateWebPorts(){
        if (!form.webPort){ return; }
        form.plan.Ports.forEach(function(port){
            var value = form.ports[port.Key].val();
            form.webPort.find("option").filter(function(){ return this.value === "port:" + port.Key; })
                .text(value ? T("install/webportoption", "{port} (in the app: {target})", {port: value, target: port.Target}) : T("install/portclosed", "Closed (in the app: {target})", {target: port.Target}));
        });
    }
    function nameSection(plan){
        var part = ui.section("tag", T("install/nameandusers", "Name and users"));
        form.name = $('<input class="ca-input ca-mono" autocomplete="off" spellcheck="false" maxlength="63">').val(plan.Name);
        part.append(el("div", "ca-field").append(el("label", "", T("install/name", "Stack name")), form.name,
            el("div", "ca-hint", T("install/namehint", "What Docker Manager calls it."))));
        form.groups = el("div", "ca-groups");
        part.append(el("div", "ca-field").append(el("label", "", T("install/groups", "Who sees it in Container Apps")), form.groups,
            el("div", "ca-hint", T("editor/groupsHint", "None selected means every user can see it and pin it to their desktop."))));
        var groups = form.groups;
        $.get("../system/permission/listgroup", function(names){
            (Array.isArray(names) ? names : []).forEach(function(name){
                groups.append($("<label>").append($('<input type="checkbox">').val(name), el("span", "", name)));
            });
        });
        return part;
    }
    function composeSection(){
        var part = ui.section("file code outline", T("install/compose", "Compose file"));
        var text = $('<textarea class="ca-input ca-mono st-editor" spellcheck="false" wrap="off"></textarea>');
        var hint = el("div", "ca-hint", T("install/composehint", "This is what Docker gets. If you change it, the ports, folders and settings above no longer apply."));
        var box = el("div", "ca-field hidden").append(text, hint);
        var show = button("eye", T("install/showcompose", "Show and edit"), "sm", function(){
            show.prop("disabled", true);
            ui.post("preview", {request: JSON.stringify(request([]))}, function(reply){
                problems(reply.Problems);
                if (!reply.Compose){ return; }
                text.val(reply.Compose);
                form.shown = reply.Compose;
                box.removeClass("hidden");
                show.addClass("hidden");
                reset.removeClass("hidden");
            }, function(){ show.prop("disabled", false); });
        });
        var reset = button("undo", T("install/resetcompose", "Discard the changes and close"), "sm hidden", function(){
            setCompose(null);
            box.addClass("hidden");
            reset.addClass("hidden");
            show.removeClass("hidden");
        });
        function setCompose(content){
            form.compose = content;
            form.area.toggleClass("st-off", content !== null).find("input, button").prop("disabled", content !== null);
        }
        text.on("input", function(){ setCompose(text.val() === form.shown ? null : text.val()); });
        //An answer above changed, so the shown file is no longer the one
        form.area.on("input", function(){ if (form.compose === null && !box.hasClass("hidden")){ reset.trigger("click"); } });
        return part.append(box, el("div", "ca-field").append(show, reset));
    }

    //Equal passwords stay equal, as the parts of an app use them to find each other
    function generatePasswords(secrets){
        var made = {};
        secrets.forEach(function(setting){
            if (!made[setting.Value]){ made[setting.Value] = newPassword(setting.Value); }
            form.settings[setting.Key].val(made[setting.Value]);
        });
        //Also inside addresses, such as postgres://user:password@db
        form.plan.Settings.forEach(function(setting){
            if (setting.Secret){ return; }
            var field = form.settings[setting.Key];
            Object.keys(made).forEach(function(old){
                field.val(field.val().split(":" + old + "@").join(":" + made[old] + "@"));
            });
        });
        form.touched = true;
        form.area.trigger("input");
    }
    //Of the same kind as the old one if that is a key, which may have a fixed size
    function newPassword(old){
        var hex = /^[0-9a-f]{32,}$/i.test(old);
        var letters = hex ? "0123456789abcdef" : "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
        var length = old.length >= 16 ? old.length : 20;
        var result = "";
        while (result.length < length){
            var random = window.crypto.getRandomValues(new Uint8Array(length));
            for (var i = 0; i < random.length && result.length < length; i++){
                //Without the rest at the end every letter is equally likely
                if (random[i] < 256 - 256 % letters.length){ result += letters.charAt(random[i] % letters.length); }
            }
        }
        return result;
    }

    function values(fields){
        var result = {};
        Object.keys(fields).forEach(function(key){ result[key] = fields[key].val().trim(); });
        return result;
    }
    function request(accepted){
        var settings = {};
        //A space in a setting may be meant
        Object.keys(form.settings).forEach(function(key){ settings[key] = form.settings[key].val(); });
        var web = form.webPort.val(), port = 0;
        if (web === OTHER_PORT){
            port = parseInt(form.webOther.val(), 10) || 0;
        }else if (web){
            port = parseInt(form.ports[web.slice(5)].val(), 10) || 0;
        }
        return {
            Source: form.app.Source, App: form.app.ID, Lang: ui.lang(), Compose: form.compose || "", Accepted: accepted,
            Answers: {
                Name: form.name.val().trim(), Ports: values(form.ports), Folders: values(form.folders), Environment: settings,
                Web: {Port: port, Path: form.webPath.val().trim() || "/", Secure: form.webSecure.prop("checked")},
                Groups: form.groups.find("input:checked").map(function(){ return this.value; }).get()
            }
        };
    }
    function problems(list){
        var box = $("#stInstallProblems").empty().toggleClass("hidden", !list || list.length === 0);
        (list || []).forEach(function(problem){
            var by = problem.By === "?" ? T("problem/otherprogram", "another program") : problem.By;
            var text = PROBLEMS[problem.Code] || problem.Code + " {detail}";
            box.append(el("div", "", T("problem/" + problem.Code, text, {detail: problem.Detail, by: by})));
        });
    }
    function submit(accepted, ready){
        var current = form;
        ui.post("install", {request: JSON.stringify(request(accepted))}, function(reply){
            if (current !== form){ return; }
            problems(reply.Problems);
            if (reply.Problems && reply.Problems.length){ return; }
            if (reply.Access && reply.Access.length){
                askAccess(reply.Access, accepted, ready);
                return;
            }
            form = null;
            showJob(reply.Job);
            loadJobs();
            loadInstalled();
        }, ready);
    }
    function askAccess(list, accepted, ready){
        ssConfirm({
            title: T("access/ask", "Allow {name} to use this?", {name: form.app.Title}),
            text: list.map(function(item){ return "• " + accessText(item); }).join("\n") + "\n\n" +
                (list.every(function(item){ return item.Kind === "shared"; }) ?
                    T("access/sharedwarning", "Two apps that write to the same files can damage them. Only continue if they are meant to work together.") :
                    T("access/warning", "With this access the app can reach beyond its own files. Only continue if you trust it.")),
            confirmLabel: T("access/allow", "Allow and install"),
            danger: true
        }, function(){
            submit(accepted.concat(list.map(function(item){ return item.ID; })), ready);
        });
    }
    //Leaves the form, after asking if something was filled in
    function leave(){
        if (!form || !form.touched){
            form = null;
            ui.closeDrawers();
            return;
        }
        ssConfirm({
            title: T("install/leave", "Close without installing?"), text: T("install/leavetext", "What you entered is lost."),
            confirmLabel: T("install/leavebutton", "Close"), danger: true
        }, function(){
            form = null;
            ui.closeDrawers();
        });
    }
    function busy(){
        return form !== null && !$("#stInstall").hasClass("hidden");
    }

    /* ---------------- Jobs ---------------- */
    function loadJobs(){
        clearTimeout(jobsTimer);
        ui.get("jobs", {}, function(list){
            var before = jobs;
            jobs = Array.isArray(list) ? list : [];
            renderJobs();
            var ended = before.some(function(old){
                return old.State === "running" && jobs.some(function(job){ return job.ID === old.ID && job.State !== "running"; });
            });
            if (ended){
                loadInstalled();
                ui.apps.changed();
            }
            if (jobs.some(function(job){ return job.State === "running"; })){
                jobsTimer = setTimeout(loadJobs, 2000);
            }
        }, function(){ jobsTimer = setTimeout(loadJobs, 5000); });
    }
    //The jobs that run, and those that did not go well
    function renderJobs(){
        var area = $("#stJobs").empty();
        jobs.forEach(function(job){
            if (job.State === "canceled" || (job.State === "done" && !job.Warning)){ return; }
            var note = el("div", "ca-note st-job " + (job.State === "running" ? "info" : "warn"));
            note.append(el("span", "st-info", job.State === "running" ? job.Title + ": " + stageText(job) : summary(job)));
            note.append(button("eye", T("job/show", "Details"), "sm", function(){ showJob(job.ID); }));
            if (job.State !== "running"){
                note.append(button("close", T("job/dismiss", "Hide"), "sm", function(){ ui.post("jobs/dismiss", {id: job.ID}, loadJobs); }));
            }
            area.append(note);
        });
    }
    function stageText(job){
        var text = T("stage/" + job.Stage, STAGE_TEXTS[job.Stage] || job.Stage);
        if (job.Stage === "pull" && job.Layers > 0){
            text += " " + T("job/layers", "({done} of {total} parts)", {done: job.LayersDone, total: job.Layers});
        }
        return text;
    }
    //How a job ended
    function summary(job){
        var name = {name: job.Title, detail: job.Detail};
        var install = job.Kind === "install";
        if (job.State === "failed"){
            return install ? T("job/installfailed", "{name} could not be installed.", name) : T("job/uninstallfailed", "{name} could not be uninstalled.", name);
        }
        if (job.State === "canceled"){ return T("job/canceled", "The install of {name} was canceled.", name); }
        switch (job.Warning){
            case "restarting": return T("job/restarting", "{name} is installed, but {detail} keeps restarting. Its messages may say why.", name);
            case "exited": return T("job/exited", "{name} is installed, but {detail} stopped with an error. Its messages may say why.", name);
            case "publish": return T("job/notpublished", "{name} runs, but could not be added to Container Apps: {detail}", name);
            case "data": return T("job/datakept", "{name} is uninstalled, but not all of its data could be deleted: {detail}", name);
        }
        return install ? T("job/installed", "{name} is installed.", name) : T("job/uninstalled", "{name} is uninstalled.", name);
    }
    function showJob(id){
        ui.openDrawer("#stJob"); //Ends watching another one
        $("#stJobBody").empty();
        $("#stJobFoot").empty();
        $("#stJobTitle").text("");
        watched.id = id;
        watched.next = 0;
        watch();
    }
    function stopWatching(){
        clearTimeout(watched.timer);
        watched.id = "";
    }
    function watch(){
        var id = watched.id;
        ui.get("job", {id: id, from: watched.next}, function(job){
            if (id !== watched.id){ return; }
            renderJob(job);
            if (job.State === "running"){
                watched.timer = setTimeout(watch, 1000);
            }
        }, function(message, lost){
            if (id !== watched.id){ return; }
            if (lost){
                watched.timer = setTimeout(watch, 3000);
            }else{
                $("#stJobBody").empty().append(el("div", "ca-empty", message));
            }
        });
    }
    function renderJob(job){
        var body = $("#stJobBody");
        if (body.children().length === 0){
            body.append(el("div", "", "").attr("id", "stJobResult"), el("div", "ca-section").append(el("div", "st-steps").attr("id", "stJobSteps")),
                ui.section("terminal", T("job/messages", "Messages")).append($('<pre class="ca-mono st-log" id="stJobLog"></pre>')));
        }
        $("#stJobTitle").text(job.Title);

        var stages = STAGES[job.Kind] || [], at = stages.indexOf(job.Stage);
        var steps = $("#stJobSteps").empty();
        stages.forEach(function(stage, i){
            var icon = "circle outline", state = "";
            if (job.State === "done" || i < at){
                icon = "check circle"; state = "done";
            }else if (i === at){
                icon = job.State === "running" ? "notched circle loading" : "times circle";
                state = job.State === "running" ? "now" : "bad";
            }
            var text = i === at ? stageText(job) : T("stage/" + stage, STAGE_TEXTS[stage]);
            steps.append(el("div", "st-step " + state).append($("<i>").addClass(icon + " icon"), el("span", "", text)));
        });
        if (job.State === "running" && job.Stage === "pull" && job.Layers > 0){
            steps.append(el("div", "st-bar-outer").append(el("div", "st-bar-inner").css("width", Math.round(100 * job.LayersDone / job.Layers) + "%")));
        }

        var log = $("#stJobLog");
        var atEnd = log[0].scrollTop + log[0].clientHeight >= log[0].scrollHeight - 20;
        if (job.Lines && job.Lines.length){
            log.append(document.createTextNode(job.Lines.join("\n") + "\n"));
            if (atEnd){ log.scrollTop(log[0].scrollHeight); }
        }
        watched.next = job.Next;

        var foot = $("#stJobFoot").empty();
        if (job.State === "running"){
            foot.append(el("span", "ca-hint", T("job/background", "You can close this. It goes on in the background.")), el("div", "spacer"));
            if (job.Kind === "install" && at < stages.indexOf("publish")){
                foot.append(button("close", T("job/cancel", "Cancel the install"), "danger", function(){ ui.post("jobs/cancel", {id: job.ID}); }));
            }
            return;
        }
        renderResult(job);
        foot.append(el("div", "spacer"), button("check", T("common/close", "Close"), "", function(){ stopWatching(); ui.closeDrawers(); }));
        loadJobs();
        ui.apps.changed();
        loadInstalled(function(){ if (watched.id === job.ID){ renderResult(job); } });
    }
    function renderResult(job){
        var good = job.State === "done" && !job.Warning;
        var box = $("#stJobResult").empty();
        var note = el("div", "ca-note " + (good ? "info" : "warn"), summary(job));
        if (job.Error){ note.append(el("div", "ca-mono st-error-text", job.Error)); }
        if (job.State === "failed" && job.Kind === "install"){
            note.append(el("div", "", T("job/undone", "Its containers were removed again. Your settings are kept if it already saved data.")));
        }
        box.append(note);
        if (job.State !== "done" || job.Kind !== "install"){ return; }
        installed.filter(function(item){ return item.Name === job.Name; }).forEach(function(item){
            if (good){
                note.append(" " + (item.Slug
                    ? T("job/openhint", "The first start can take a few minutes. If the page does not open, its port cannot be reached from where you are: choose another way with How it opens.")
                    : T("job/nopage", "It has no web page to open.")));
            }
            box.append(el("div", "ca-section").append(installedCard(item)));
        });
    }

    /* ---------------- Entry points ---------------- */
    function init(helpers){
        ui = helpers;
        T = ui.T;
        el = ui.el;
    }
    function show(){
        loadInstalled();
        loadJobs();
    }

    return {
        init: init, show: show, installed: function(){ return installed; }, copiesOf: copiesOf, stateLabel: stateLabel, installedCard: installedCard,
        sections: sections, footer: footer, folderInput: folderInput, saveDataFolder: saveDataFolder, busy: busy, leave: leave, closed: stopWatching
    };
})();
