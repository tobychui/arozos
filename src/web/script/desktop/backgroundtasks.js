/*
    ArozOS Desktop - Background tasks

    The background task panel of the tray: every file operation of this user
    that is still running, with its progress, pause / resume and cancel. A
    row or "Show details" opens the file operation dialog, which reads every
    operation of the user from the server, so it also brings the dialog back
    after the desktop was reloaded while a copy was still running
    (SystemAO/file_system/js/file_operation/dialog.js).

    Below them the downloads of the Web Downloader that are running, queued
    or paused (system/downloader/tasks, src/downloader.go), with the same
    controls. A download row opens the Web Downloader.

    Also startFileOperation, which hands every move, copy, zip and unzip
    request to that single dialog.

    Kept for other code: updateBackgroundgTaskList (sic), showBackgroundTaskPanel,
    hideBackgroundTaskPanel, startFileOperation, openFileOperationDialog and
    fileOperationWindowUID.

    Part of desktop.html, see README.md in this folder for the load order.
*/

/*
    System wide file operation dialog

    Only one file operation dialog is opened at a time. Every move, copy,
    zip and unzip request is handed over to the running dialog so the
    desktop never ends up with a stack of windows each holding their own
    status connection. See SystemAO/file_system/file_operation.html
*/
var fileOperationWindowUID = "arozFileOperationDialog";
var FILE_OPERATION_DIALOG_URL = "SystemAO/file_system/file_operation.html";

function startFileOperation(oprConfig, retryCount=0){
    var fw = getFloatWindowByID(fileOperationWindowUID);
    if (fw != undefined && $(fw).length > 0){
        var dialogFrame = $(fw).find("iframe")[0];
        if (dialogFrame != undefined && dialogFrame.contentWindow != null &&
            typeof dialogFrame.contentWindow.addFileOperation == "function"){
            dialogFrame.contentWindow.addFileOperation(oprConfig);

            //Bring the dialog back into view in case it was minimized
            $(fw).fadeIn(100);
            MoveFloatWindowToTop(fw);
            backgroundTaskSoon();
            return;
        }

        //The dialog window exists but its page is still loading. Wait for it.
        if (retryCount < 40){
            setTimeout(function(){
                startFileOperation(oprConfig, retryCount + 1);
            }, 250);
            return;
        }
    }

    newFloatWindow({
        uid: fileOperationWindowUID,
        url: FILE_OPERATION_DIALOG_URL + "#" + encodeURIComponent(JSON.stringify(oprConfig)),
        width: 480,
        height: 430,
        appicon: "SystemAO/file_system/img/selector.png",
        title: applocale.getString("fileOperation/title", "File Operation")
    });
    backgroundTaskSoon();
}

//Show the file operation dialog with every running operation of this user:
//the open one comes to the front, otherwise a new one starts with no launch
//config and picks the operations up from the server
function openFileOperationDialog(){
    hideBackgroundTaskPanel();
    var fw = getFloatWindowByID(fileOperationWindowUID);
    if (fw != undefined && $(fw).length > 0){
        $(fw).fadeIn(100);
        MoveFloatWindowToTop(fw);
        if (typeof dockUpdateFocus == "function"){
            dockUpdateFocus();
        }
        return;
    }
    newFloatWindow({
        uid: fileOperationWindowUID,
        url: FILE_OPERATION_DIALOG_URL,
        width: 480,
        height: 430,
        appicon: "SystemAO/file_system/img/selector.png",
        title: applocale.getString("fileOperation/title", "File Operation")
    });
}

/*
    Task listing

    While something moves the list is fetched every second, which also keeps
    the tray icon spinning; while everything listed waits (paused or queued)
    every few seconds; with nothing listed it is fetched when the panel opens
    and shortly after a new operation starts.
*/
var rapidIntervalTaskListing = undefined;
var backgroundTaskBusy = {}; //row key (oprid, or "dl:" + download id) -> true while a pause / resume / cancel is on its way
var backgroundTaskLast = {files: [], downloads: [], backups: []}; //Last good answer of each list, used when one request fails

var BACKGROUND_DOWNLOADER_MODULE = "Web Downloader";
var BACKGROUND_DOWNLOAD_PREFIX = "dl:";
var BACKGROUND_BACKUP_MODULE = "Backup Center";
var BACKGROUND_BACKUP_PREFIX = "bk:";

var BACKGROUND_TASK_ICONS = {
    "copy": "copy outline",
    "move": "cut",
    "zip": "file archive outline",
    "unzip": "folder open outline"
};

var BACKGROUND_TASK_VERBS = {
    "copy": ["backgroundTasks/op/copy", "Copying"],
    "move": ["backgroundTasks/op/move", "Moving"],
    "zip": ["backgroundTasks/op/zip", "Compressing"],
    "unzip": ["backgroundTasks/op/unzip", "Extracting"]
};

//Tasks of the Backup Center, by kind; anything else is a backup
var BACKGROUND_BACKUP_VERBS = {
    "verify": ["check square outline", "backgroundTasks/op/verify", "Checking"],
    "scrub": ["check square outline", "backgroundTasks/op/verify", "Checking"],
    "drill": ["check square outline", "backgroundTasks/op/verify", "Checking"],
    "repair": ["wrench", "backgroundTasks/op/repair", "Repairing"],
    "fix": ["wrench", "backgroundTasks/op/repair", "Repairing"],
    "restore": ["undo", "backgroundTasks/op/restore", "Restoring"],
    "sync": ["shield alternate", "backgroundTasks/op/protect", "Protecting"],
    "rebuild": ["wrench", "backgroundTasks/op/rebuild", "Rebuilding"],
    "dissolve": ["trash alternate outline", "backgroundTasks/op/remove", "Removing"]
};

//Fetches a list; resolves with the array, [] for a non array answer (signed
//out, no access, an error message) and null when the request failed
function fetchBackgroundTaskList(url){
    var result = $.Deferred();
    $.ajax({url: url, method: "GET", dataType: "json"})
        .done(function(data){
            result.resolve(Array.isArray(data) ? data : []);
        })
        .fail(function(){
            result.resolve(null);
        });
    return result.promise();
}

function updateBackgroundgTaskList(){
    $.when(
        fetchBackgroundTaskList("system/file_system/ongoing"),
        fetchBackgroundTaskList("system/downloader/tasks"),
        fetchBackgroundTaskList("system/backup/tasks")
    ).done(function(tasks, downloads, backups){
        if (tasks == null && downloads == null && backups == null){
            //The server is unreachable: leave the panel as it is
            return;
        }
        tasks = (tasks == null) ? backgroundTaskLast.files : tasks;
        downloads = (downloads == null) ? backgroundTaskLast.downloads : downloads;
        backups = (backups == null) ? backgroundTaskLast.backups : backups;
        backgroundTaskLast = {files: tasks, downloads: downloads, backups: backups};

        tasks.sort(function(a, b){
            var byStart = (a.StartTime || 0) - (b.StartTime || 0);
            if (byStart != 0){
                return byStart;
            }
            return a.ID < b.ID ? -1 : (a.ID > b.ID ? 1 : 0);
        });
        renderBackgroundTasks(tasks, downloads, backups);
        if (typeof widgetFilesUpdate == "function"){
            //The file operations widget (widgets.js)
            widgetFilesUpdate(tasks, downloads);
        }

        if (rapidIntervalTaskListing != undefined){
            clearTimeout(rapidIntervalTaskListing);
            rapidIntervalTaskListing = undefined;
        }
        if (tasks.length + downloads.length + backups.length > 0){
            //Spinning while something moves, a pause sign when all of it waits
            var moving = tasks.some(function(task){
                return backgroundTaskState(task) != "paused";
            }) || downloads.some(function(download){
                return download.state == "running";
            }) || backups.some(function(backup){
                return backup.state == "running" || backup.state == "canceling";
            });
            rapidIntervalTaskListing = setTimeout(function(){
                updateBackgroundgTaskList();
            }, moving ? 1000 : 4000);
            $("#backgroundtaskBtn").addClass("running").find("i").attr("class", moving ? "loading circle notch icon" : "pause circle outline icon");
        }else{
            $("#backgroundtaskBtn").removeClass("running").find("i").attr("class", "tasks icon");
        }
    });
}

//A new operation takes a moment to show up on the server
function backgroundTaskSoon(){
    setTimeout(updateBackgroundgTaskList, 1200);
}

function backgroundTaskName(path){
    path = String(path || "").replace(/\/+$/, "");
    var name = path.substring(path.lastIndexOf("/") + 1);
    if (name == ""){
        //A drive root such as "user:"
        return path;
    }
    return name;
}

//"running", "paused" or "stopping"
function backgroundTaskState(task){
    if (task.FileOperationSignal == 2){
        return "stopping";
    }
    if (task.FileOperationSignal == 1){
        return "paused";
    }
    return "running";
}

function renderBackgroundTasks(tasks, downloads=[], backups=[]){
    var list = $("#btList");
    //The details dialog shows file operations only
    $("#btShowDetails").toggle(tasks.length > 0);

    if (tasks.length + downloads.length + backups.length == 0){
        backgroundTaskBusy = {};
        var empty = list.children(".btEmpty");
        if (empty.length == 0){
            empty = $('<div class="btEmpty"><i class="check circle outline icon"></i><span class="btEmptyText"></span><a class="btRefresh"></a></div>');
            list.empty().append(empty);
        }
        //Set on every render: the first listing (boot.js) can arrive before
        //the locale file, and the placeholder would otherwise stay in English
        setBackgroundTaskText(empty.find(".btEmptyText"), applocale.getString("backgroundTasks/noTasks", "No running background tasks"));
        setBackgroundTaskText(empty.find(".btRefresh"), applocale.getString("backgroundTasks/refresh", "Refresh"));
        return;
    }

    list.children(".btEmpty").remove();
    var shown = {};
    tasks.forEach(function(task){
        var oprid = String(task.ID);
        shown[oprid] = true;
        var row = findBackgroundTaskRow(oprid);
        if (row.length == 0){
            row = createBackgroundTaskRow(oprid);
            list.append(row);
        }
        updateBackgroundTaskRow(row, task);
    });
    downloads.forEach(function(download){
        var key = BACKGROUND_DOWNLOAD_PREFIX + download.id;
        shown[key] = true;
        var row = findBackgroundTaskRow(key);
        if (row.length == 0){
            row = createBackgroundTaskRow(key);
            row.attr("data-kind", "download");
            list.append(row);
        }
        updateBackgroundDownloadRow(row, download);
    });
    backups.forEach(function(backup){
        var key = BACKGROUND_BACKUP_PREFIX + backup.id;
        shown[key] = true;
        var row = findBackgroundTaskRow(key);
        if (row.length == 0){
            row = createBackgroundTaskRow(key);
            row.attr("data-kind", "backup");
            list.append(row);
        }
        updateBackgroundBackupRow(row, backup);
    });
    //Operations that finished leave the list
    list.children(".btRow").each(function(){
        var oprid = $(this).attr("data-oprid");
        if (!shown[oprid]){
            delete backgroundTaskBusy[oprid];
            $(this).remove();
        }
    });
}

function findBackgroundTaskRow(key){
    return $("#btList").children(".btRow").filter(function(){
        return $(this).attr("data-oprid") == key;
    });
}

function isBackgroundDownloadKey(key){
    return String(key).indexOf(BACKGROUND_DOWNLOAD_PREFIX) == 0;
}

function isBackgroundBackupKey(key){
    return String(key).indexOf(BACKGROUND_BACKUP_PREFIX) == 0;
}

function createBackgroundTaskRow(oprid){
    var row = $('<div class="btRow" role="button">' +
        '<div class="btIcon"><i class="icon"></i></div>' +
        '<div class="btBody">' +
            '<div class="btHead"><span class="btName"></span><span class="btState"></span></div>' +
            '<div class="btPath"></div>' +
            '<div class="btBar"><div class="btFill"></div></div>' +
        '</div>' +
        '<div class="btActions">' +
            '<div class="btAction btPause" role="button"><i class="pause icon"></i></div>' +
            '<div class="btAction btCancel" role="button"><i class="close icon"></i></div>' +
        '</div>' +
    '</div>');
    row.attr("data-oprid", oprid);
    return row;
}

function updateBackgroundTaskRow(row, task){
    var oprid = String(task.ID);
    var state = backgroundTaskState(task);
    var busy = backgroundTaskBusy[oprid] === true;
    var progress = Math.max(0, Math.min(100, Math.floor(parseFloat(task.Progress) || 0)));
    var opr = String(task.Operation || "").toLowerCase();

    var iconClass = (BACKGROUND_TASK_ICONS[opr] || "tasks") + " icon";
    var icon = row.find(".btIcon i");
    if (icon.attr("class") != iconClass){
        icon.attr("class", iconClass);
    }

    var verb = BACKGROUND_TASK_VERBS[opr];
    verb = verb ? applocale.getString(verb[0], verb[1]) : "";
    var file = task.LatestFile ? backgroundTaskName(task.LatestFile) : backgroundTaskName(task.Src);
    var name = (verb + " " + file).trim();
    var path = backgroundTaskName(task.Src) + "  →  " + backgroundTaskName(task.Dest);
    setBackgroundTaskText(row.find(".btName"), name);
    row.find(".btName").attr("title", name);
    setBackgroundTaskText(row.find(".btPath"), path);
    row.find(".btPath").attr("title", String(task.Src || "") + "  →  " + String(task.Dest || ""));

    var stateText = progress + "%";
    if (state == "paused"){
        stateText = applocale.getString("backgroundTasks/paused", "Paused");
    }else if (state == "stopping"){
        stateText = applocale.getString("backgroundTasks/stopping", "Stopping");
    }
    setBackgroundTaskText(row.find(".btState"), stateText);
    row.find(".btFill").css("width", progress + "%");
    row.removeClass("indeterminate");

    row.toggleClass("paused", state == "paused");
    row.toggleClass("stopping", state == "stopping");
    row.toggleClass("busy", busy);

    var pauseBtn = row.find(".btPause");
    var pauseIcon = busy ? "circle notch loading icon" : (state == "paused" ? "play icon" : "pause icon");
    if (pauseBtn.find("i").attr("class") != pauseIcon){
        pauseBtn.find("i").attr("class", pauseIcon);
    }
    pauseBtn.attr("title", state == "paused" ?
        applocale.getString("backgroundTasks/resume", "Resume") :
        applocale.getString("backgroundTasks/pause", "Pause"));
    pauseBtn.attr("data-paused", state == "paused" ? "true" : "false");
    pauseBtn.toggleClass("disabled", busy || state == "stopping");
    row.find(".btCancel").toggleClass("disabled", busy || state == "stopping")
        .attr("title", applocale.getString("backgroundTasks/cancel", "Cancel"));
}

//A download of the Web Downloader: running, queued or paused
function updateBackgroundDownloadRow(row, download){
    var key = BACKGROUND_DOWNLOAD_PREFIX + download.id;
    var busy = backgroundTaskBusy[key] === true;
    var state = String(download.state || "");
    var paused = (state == "paused");
    var progress = parseFloat(download.progress);
    var sizeKnown = isFinite(progress) && progress >= 0;
    progress = sizeKnown ? Math.max(0, Math.min(100, Math.floor(progress))) : 0;

    var kind = String(download.kind || "");
    var iconClass = (kind == "torrent" ? "magnet" : "download") + " icon";
    var icon = row.find(".btIcon i");
    if (icon.attr("class") != iconClass){
        icon.attr("class", iconClass);
    }

    var verb = applocale.getString("backgroundTasks/op/download", "Downloading");
    var name = (verb + " " + String(download.name || "")).trim();
    setBackgroundTaskText(row.find(".btName"), name);
    row.find(".btName").attr("title", name);
    var folder = String(download.folder || "");
    var path = folder;
    if (state == "running" && download.speed > 0){
        path = folder + "  \u00b7  " + formatBytes(download.speed, 1) + "/s";
    }
    setBackgroundTaskText(row.find(".btPath"), path);
    row.find(".btPath").attr("title", folder);

    var stateText = sizeKnown ? progress + "%" : (download.done > 0 ? formatBytes(download.done, 1) : "");
    if (paused){
        stateText = applocale.getString("backgroundTasks/paused", "Paused");
    }else if (state == "queued"){
        stateText = applocale.getString("backgroundTasks/queued", "Queued");
    }
    setBackgroundTaskText(row.find(".btState"), stateText);
    row.find(".btFill").css("width", progress + "%");
    //No size to measure against: a sliding bar while it runs
    row.toggleClass("indeterminate", !sizeKnown && state == "running");

    row.toggleClass("paused", paused);
    row.removeClass("stopping");
    row.toggleClass("busy", busy);

    var pauseBtn = row.find(".btPause");
    var pauseIcon = busy ? "circle notch loading icon" : (paused ? "play icon" : "pause icon");
    if (pauseBtn.find("i").attr("class") != pauseIcon){
        pauseBtn.find("i").attr("class", pauseIcon);
    }
    pauseBtn.attr("title", paused ?
        applocale.getString("backgroundTasks/resume", "Resume") :
        applocale.getString("backgroundTasks/pause", "Pause"));
    pauseBtn.attr("data-paused", paused ? "true" : "false");
    pauseBtn.toggleClass("disabled", busy);
    row.find(".btCancel").toggleClass("disabled", busy)
        .attr("title", applocale.getString("backgroundTasks/cancel", "Cancel"));
}

//A backup or other task of the Backup Center: queued, running, waiting for the
//owner's decision on a safety check, or stopping. Backups cannot pause.
function updateBackgroundBackupRow(row, backup){
    var key = BACKGROUND_BACKUP_PREFIX + backup.id;
    var busy = backgroundTaskBusy[key] === true;
    var state = String(backup.state || "");
    var task = BACKGROUND_BACKUP_VERBS[backup.kind] || ["history", "backgroundTasks/op/backup", "Backing up"];
    var percent = parseFloat(backup.percent);
    var known = isFinite(percent) && percent >= 0;
    percent = known ? Math.max(0, Math.min(100, Math.floor(percent))) : 0;

    var iconClass = task[0] + " icon";
    var icon = row.find(".btIcon i");
    if (icon.attr("class") != iconClass){
        icon.attr("class", iconClass);
    }
    var verb = applocale.getString(task[1], task[2]);
    var name = (verb + " " + String(backup.name || "")).trim();
    setBackgroundTaskText(row.find(".btName"), name);
    row.find(".btName").attr("title", name);
    var path = backgroundTaskName(backup.source) + "  \u2192  " + backgroundTaskName(backup.target);
    setBackgroundTaskText(row.find(".btPath"), path);
    row.find(".btPath").attr("title", String(backup.source || "") + "  \u2192  " + String(backup.target || ""));

    var stateText = known ? percent + "%" : "";
    if (state == "queued"){
        stateText = applocale.getString("backgroundTasks/queued", "Queued");
    }else if (state == "waiting"){
        stateText = applocale.getString("backgroundTasks/waiting", "Needs you");
    }else if (state == "canceling"){
        stateText = applocale.getString("backgroundTasks/stopping", "Stopping");
    }
    setBackgroundTaskText(row.find(".btState"), stateText);
    row.find(".btFill").css("width", percent + "%");
    row.toggleClass("indeterminate", !known && state == "running");
    row.toggleClass("paused", state == "queued" || state == "waiting");
    row.toggleClass("stopping", state == "canceling");
    row.toggleClass("busy", busy);
    row.find(".btPause").hide();
    row.find(".btCancel").toggleClass("disabled", busy || state == "canceling")
        .attr("title", applocale.getString("backgroundTasks/cancel", "Cancel"));
}

//Text that changes every second: only touch the DOM when it did
function setBackgroundTaskText(element, text){
    if (element.text() != text){
        element.text(text);
    }
}

//Send pause, continue or cancel to one operation or download, then list
//again. Cancelling a download also deletes what it downloaded so far.
function sendBackgroundTaskControl(oprid, flag){
    backgroundTaskBusy[oprid] = true;
    var row = findBackgroundTaskRow(oprid);
    row.addClass("busy");
    row.find(".btPause, .btCancel").addClass("disabled");
    row.find(".btPause i").attr("class", "circle notch loading icon");
    var request = {url: "system/file_system/ongoing", data: {"oprid": oprid, "flag": flag}};
    if (isBackgroundDownloadKey(oprid)){
        request = {
            url: "system/downloader/tasks",
            data: {"id": String(oprid).substring(BACKGROUND_DOWNLOAD_PREFIX.length), "flag": flag}
        };
    }else if (isBackgroundBackupKey(oprid)){
        request = {
            url: "system/backup/tasks",
            data: {"id": String(oprid).substring(BACKGROUND_BACKUP_PREFIX.length), "flag": flag}
        };
    }
    $.ajax({
        url: request.url,
        method: "POST",
        data: request.data,
        success: function(data){
            if (data && data.error != undefined){
                console.log("[Background tasks]", data.error);
            }
        },
        complete: function(){
            delete backgroundTaskBusy[oprid];
            updateBackgroundgTaskList();
        }
    });
}

function handleBackgroundTaskPauseToggle(oprid, btn=undefined, currentlyPaused=false){
    sendBackgroundTaskControl(oprid, currentlyPaused ? "continue" : "pause");
}

function handleBackgroundTaskCancel(oprid, btn=undefined){
    sendBackgroundTaskControl(oprid, "cancel");
}

/*
    The panel
*/
function showBackgroundTaskPanel(){
    var panel = $("#backgroundTaskPanel");
    if (typeof trayToggleAllowed == "function" && !trayToggleAllowed("tasks")){
        return;
    }
    if (panel.is(":visible")){
        hideBackgroundTaskPanel();
        return;
    }
    if (typeof trayClosePanels == "function"){
        trayClosePanels("#backgroundTaskPanel");
    }
    updateBackgroundgTaskList();
    panel.stop(true, true).fadeIn(120);
}

function hideBackgroundTaskPanel(){
    $("#backgroundTaskPanel").stop(true, true).fadeOut(120);
}

$("#btList").on("click", ".btPause", function(event){
    event.stopPropagation();
    if ($(this).hasClass("disabled")){
        return;
    }
    var oprid = $(this).closest(".btRow").attr("data-oprid");
    handleBackgroundTaskPauseToggle(oprid, this, $(this).attr("data-paused") == "true");
});

$("#btList").on("click", ".btCancel", function(event){
    event.stopPropagation();
    if ($(this).hasClass("disabled")){
        return;
    }
    handleBackgroundTaskCancel($(this).closest(".btRow").attr("data-oprid"), this);
});

$("#btList").on("click", ".btRow", function(){
    if (isBackgroundDownloadKey($(this).attr("data-oprid"))){
        hideBackgroundTaskPanel();
        openModule(BACKGROUND_DOWNLOADER_MODULE);
        return;
    }
    if (isBackgroundBackupKey($(this).attr("data-oprid"))){
        hideBackgroundTaskPanel();
        openModule(BACKGROUND_BACKUP_MODULE);
        return;
    }
    openFileOperationDialog();
});

$("#btList").on("click", ".btRefresh", function(){
    updateBackgroundgTaskList();
});

$("#btShowDetails").on("click", function(){
    openFileOperationDialog();
});
