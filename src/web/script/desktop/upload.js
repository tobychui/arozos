/*
    ArozOS Desktop - Upload

    Uploading files from the local computer to the desktop: POST, chunked
    WebSocket and large file modes.

    Part of desktop.html, see README.md in this folder for the load order.
*/

function initUploadCuttoffValues(){
     //Get the avaible space on tmp disk and decide the cutoff file size that need to directly write to disk
    $.ajax({
        url: "system/disk/space/tmp",
        method: "POST",
        data: {},
        success: function(data){
            if (data.error !== undefined){
                console.log("%c[Desktop] Unable to auto-detect huge file cutoff size: " + data.error, 'color: #e64747');
            }else{
                if (!isNaN(data.Available) && data.Available > 0){
                    largeFileCutoffSize = data.Available/16 - 4096;
                    console.log("%c[Desktop] Setting huge file cutoff size at: " + ao_module_utils.formatBytes(data.Available/16), 'color: #036ffc');
                }else if (isNaN(data.Available)){
                    console.log("%c[Desktop] Unable to read available tmp disk size. Using default huge file cutoff size.", 'color: #e64747');
                }

            }
        },
        error: function(){
            //Hardware mode disabled. Use default value.
        }
    });
}

//Check if this server is a low memory one
function initUploadMode(){
    $.ajax({
        url: "system/info/getRAMinfo",
        success: function(data){
            if (data.error !== undefined){
                //Permission denied or other reasons that cannot access harwdare info. Use default mode
                lowMemoryMode = true;
            }else{
                //Check if ramsize > 3.8 GB (4GB). If yes, switch to large memory upload mode
                var memsize = JSON.parse(data);
                if (parseFloat(memsize)/ 1024 / 1024 / 1024 >= 3.8){
                    console.log("%c[Desktop] Setting upload mode to large memory mode", 'color: #036ffc');
                    lowMemoryMode = false;
                }
            }
        },
        error: function(){
            //Hardware mode disabled. Always use low memory upload mode instead
            lowMemoryMode = true;
        }
    });
}

//Generate a loading icon for this upload task
let uploadIconCount = 0;
function generateUploadingIcon(filename, position){
    //Get position for appending
    var onScreenLocation = getLocationFromGridIndex(position[0], position[1]);
    //Append to UI. The time alone is the same for files dropped together.
    var uploadIconUUID = Date.now() + "-" + (++uploadIconCount);
    var icon = $(`<div href="javascript:void(0);" class="${uploadIconUUID} launchIcon" type="dummy" style="width:70px; height:106px;left:${onScreenLocation[0]}px; top:${onScreenLocation[1]}px;">
        <span class="launchIconWrapper">
            <img class="launchIconImage medium" src="img/desktop/files_icon/${desktopIconPack}/file upload.png" draggable="false">
            <p class="launchIconText ${desktopIconSize}" >${applocale.getString( "upload/message/uploading", "Uploading")}</p>
            <div class="ui tiny primary progress" style="margin-top: -4px;">
                <div class="bar" style="min-width: 0px !important; width: 0%;"></div>
            </div>
        </span>
    </div>`);
    icon.attr({filename: filename, filepath: "user:/Desktop/" + filename});
    $("#iconwrapper").append(icon);
    return uploadIconUUID;
}

function getUploadingIcon(uploadingIconUUID){
    return $("." + uploadingIconUUID + ".launchIcon");
}

function setUploadingIconProgress(uploadingIconUUID, percent){
    let icon = getUploadingIcon(uploadingIconUUID);
    icon.find(".bar").css("width", percent + "%");
    icon.find(".progress").toggleClass("indeterminate", percent >= 100);
}

//Tell the user what went wrong, and let the icon fade away
function showUploadingIconFailed(uploadingIconUUID, message){
    sendNotification(applocale.getString("upload/message/failed", "Upload Failed"), message, "remove");
    let icon = getUploadingIcon(uploadingIconUUID);
    icon.find(".progress").removeClass("primary indeterminate").addClass("error");
    icon.find(".launchIconText").text(applocale.getString("upload/message/failed", "Failed!"));
    setTimeout(function(){
        icon.fadeOut(3000, function() { $(this).remove(); });
    }, 2000);
}

function upload(){
    var input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.onchange = e => { 
        var files = e.target.files; 
        for (var i = 0; i < files.length; i++){
            uploadFile(files[i], function(){
                refresh(undefined, true);
            });
        }
    }
    input.click();
    hideAllContextMenus();
}

//Upload one file to the desktop
function uploadFile(file, callback=undefined, uploadingIconUUID = undefined) {
    sendFileTo(file, "user:/Desktop/", function(loaded, total){
        setUploadingIconProgress(uploadingIconUUID, total > 0 ? loaded / total * 100 : 100);
    }, function(error){
        if (error !== null){
            showUploadingIconFailed(uploadingIconUUID, file.name + ": " + error);
            return;
        }
        getUploadingIcon(uploadingIconUUID).remove();
        if (callback !== undefined){
            callback();
        }
    });
}

/*
    Upload a dropped folder with everything in it to the desktop, as one icon.
    A folder cannot be sent like a file: it is read first (script/dropentries.js)
    and its files then follow, a few at a time.
*/
const MAX_FOLDER_UPLOADS = 2;
async function uploadFolder(item, callback, uploadingIconUUID){
    let queue = [];
    let totalBytes = 0;
    let failed = await DropEntries.read([item], function(file, path){
        queue.push({file: file, path: path});
        totalBytes += file.size;
    });
    let count = queue.length + failed;
    let sentBytes = 0;
    let uploaded = 0;
    let lastError = "";

    async function sendNext(){
        while (queue.length > 0){
            let next = queue.shift();
            let counted = 0; //How much of this file is in sentBytes
            await new Promise(function(resolve){
                sendFileTo(next.file, "user:/Desktop/" + next.path, function(loaded){
                    //The form around a small file counts as sent bytes too
                    loaded = Math.min(loaded, next.file.size);
                    sentBytes += loaded - counted;
                    counted = loaded;
                    setUploadingIconProgress(uploadingIconUUID, Math.min(99, sentBytes / (totalBytes || 1) * 100));
                }, function(error){
                    sentBytes += next.file.size - counted;
                    if (error === null){
                        uploaded++;
                    }else{
                        failed++;
                        lastError = next.file.name + ": " + error;
                        console.error("[Desktop Upload] " + next.path + lastError);
                    }
                    resolve();
                });
            });
        }
    }

    let senders = [];
    for (let i = 0; i < MAX_FOLDER_UPLOADS; i++){
        senders.push(sendNext());
    }
    await Promise.all(senders);

    if (count == 0){
        //Nothing inside: there is no upload that would make the folder
        requestCSRFToken(function(token){
            $.post("system/file_system/newItem", {type: "folder", src: "user:/Desktop/", filename: item.name, csrft: token}, function(data){
                if (data.error !== undefined){
                    showUploadingIconFailed(uploadingIconUUID, item.name + ": " + data.error);
                    return;
                }
                getUploadingIcon(uploadingIconUUID).remove();
                callback();
            }).fail(function(xhr){
                showUploadingIconFailed(uploadingIconUUID, item.name + ": HTTP " + xhr.status);
            });
        });
        return;
    }
    if (failed > 0){
        showUploadingIconFailed(uploadingIconUUID, applocale.getString("upload/message/folderFailed",
            "%s: %d of %t files could not be uploaded").replace("%d", failed).replace("%t", count).replace("%s", function(){ return item.name; }) +
            (lastError != "" ? " (" + lastError + ")" : ""));
    }else{
        getUploadingIcon(uploadingIconUUID).remove();
    }
    if (uploaded > 0){
        callback();
    }
}

/*
    Send one file into targetDir, which ends with a slash. The server makes the
    folders that are missing. onProgress gets the bytes sent and in total, onEnd
    null or the reason it failed, once.
*/
function sendFileTo(file, targetDir, onProgress, onEnd) {
    if (file.size > postUploadModeCutoff && lowMemoryMode){
        /*
            Low Memory Upload Mode
        */
        //Open the websocket
        let protocol = "wss://";
        if (location.protocol !== 'https:') {
            protocol = "ws://";
        }

        var port = window.location.port;
        if (window.location.port == ""){
            if (location.protocol !== 'https:') {
                port = "80";
            }else{
                port = "443";
            }
        }

        let hugeFileMode = "";
        if (file.size > largeFileCutoffSize){
            //Filesize over cutoff line. Use huge file mode
            hugeFileMode = "&hugefile=true";
        }

        //Chunking, pipelining, checksums and retries live in
        //script/chunkupload.js, shared with the File Manager
        let completed = false;
        let failMessage = "Connection lost";
        ChunkUpload.start({
            url: protocol + window.location.hostname + ":" + port + "/system/file_system/lowmemUpload?filename=" + encodeURIComponent(file.name) + "&path=" + encodeURIComponent(targetDir) + hugeFileMode,
            file: file,
            chunkSize: uploadFileChunkSize,
            windowSize: uploadWindowSize,
            ackTimeout: CHUNK_TIMEOUT_MS,
            maxRetries: MAX_CHUNK_RETRIES,
            onProgress: onProgress,
            onDone: function(){
                completed = true;
            },
            onError: function(message){
                failMessage = message;
            },
            onClose: function(){
                //Every upload ends here, whatever happened before
                onEnd(completed ? null : failMessage);
            },
            onSocketError: function(error){
                console.error("[Desktop Upload] WebSocket error:", error);
            }
        });
    }else{
        let url = 'system/file_system/upload'
        let formData = new FormData();
        let xhr = new XMLHttpRequest();
        formData.append('file', file);
        formData.append('path', targetDir);

        xhr.open('POST', url, true)
        xhr.upload.addEventListener("progress", function(e) {
            onProgress(e.loaded, e.total);
        })

        xhr.addEventListener('loadend', function() {
            let error = null;
            if (xhr.status != 200){
                console.log("Upload failed :" + xhr.status);
                error = xhr.status == 0 ? "Connection lost" : "HTTP " + xhr.status;
            }else{
                try {
                    let resp = JSON.parse(xhr.responseText);
                    if (resp.error !== undefined){
                        error = resp.error;
                    }
                } catch (ex) {
                    //Not from the upload handler, such as the login page
                    error = "Unexpected answer from the server";
                }
            }
            onEnd(error);
        })
        xhr.send(formData);
    }
}
