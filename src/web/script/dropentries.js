/*
    dropentries.js

    Reads the files and folders someone drags in from their own computer.
    Shared by the File Manager and the desktop.

        let items = DropEntries.list(event.dataTransfer);
            Has to be called in the drop event itself, the browser empties the
            list right after it. Gives [{name, folder, file}]: folder is the
            directory entry of a dropped folder, file the File of anything else.

        DropEntries.read(items, function(file, path){...})
            Calls back with every File, also those inside the folders, and the
            folder it was in below the drop, "" or like "Photos/2026/". Return
            false from it to stop reading. The promise gives the number of
            files and folders that could not be read.
*/

(function (global) {
    "use strict";

    function list(dataTransfer) {
        let found = [];
        let items = dataTransfer.items || [];
        for (let i = 0; i < items.length; i++) {
            if (items[i].kind != "file") {
                continue;
            }
            let entry = items[i].webkitGetAsEntry ? items[i].webkitGetAsEntry() : null;
            if (entry && entry.isDirectory) {
                found.push({name: entry.name, folder: entry, file: null});
                continue;
            }
            let file = items[i].getAsFile();
            if (file) {
                found.push({name: file.name, folder: null, file: file});
            }
        }
        return found;
    }

    function readBatch(reader) {
        return new Promise(function (resolve, reject) {
            reader.readEntries(resolve, reject);
        });
    }

    function fileOf(entry) {
        return new Promise(function (resolve) {
            entry.file(resolve, function () { resolve(null); });
        });
    }

    /*
        Firefox gives a file from a folder its path as webkitRelativePath and
        sends that as the name of the upload. The path is passed on separately
        here, so without this the folders would be made twice.
    */
    function withoutPath(file) {
        if (!file.webkitRelativePath) {
            return file;
        }
        return new File([file], file.name, {type: file.type, lastModified: file.lastModified});
    }

    async function read(items, onFile) {
        let unreadable = 0;
        let stopped = false;

        function found(file, path) {
            if (!stopped && onFile(withoutPath(file), path) === false) {
                stopped = true;
            }
        }

        async function readFolder(folder, path) {
            let reader = folder.createReader();
            let folders = [];
            while (!stopped) {
                let batch;
                try {
                    //At most 100 entries at a time. Only an empty answer is the end.
                    batch = await readBatch(reader);
                } catch (ex) {
                    unreadable++;
                    break;
                }
                if (batch.length == 0) {
                    break;
                }
                let files = [];
                batch.forEach(function (entry) {
                    (entry.isDirectory ? folders : files).push(entry);
                });
                (await Promise.all(files.map(fileOf))).forEach(function (file) {
                    if (file == null) {
                        unreadable++;
                    } else {
                        found(file, path);
                    }
                });
            }
            for (let i = 0; i < folders.length && !stopped; i++) {
                await readFolder(folders[i], path + folders[i].name + "/");
            }
        }

        for (let i = 0; i < items.length && !stopped; i++) {
            if (items[i].folder) {
                await readFolder(items[i].folder, items[i].name + "/");
            } else {
                found(items[i].file, "");
            }
        }
        return unreadable;
    }

    global.DropEntries = {
        list: list,
        read: read
    };
})(window);
