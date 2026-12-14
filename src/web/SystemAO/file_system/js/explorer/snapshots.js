/*
    snapshots.js

    "Backup snapshots": the snapshots:/ drive, which shows every snapshot of
    the user's versioned backups in Backup Center as a folder, named by the
    time it was taken (mod/filesystem/abstractions/snapshotfs).

    Snapshots never change, so the server refuses every write on the drive.
    This only keeps the toolbar, the menus and the keyboard shortcuts from
    offering what cannot work: files can be opened, copied out, downloaded
    and inspected, and restoring goes through Backup Center or the Backups
    tab of the properties window.

    The drive is listed among the devices (only while the user has a
    versioned backup), so it has no sidebar entry of its own.

    Part of the ArozOS File Manager. Loaded as a plain script from
    file_explorer.html - see the <script> block at the end of that file.
*/

const SNAPSHOTS_ROOT = "snapshots:/";

function snapshotsDriveAllows(opr, paths){
    switch (opr){
        case "open":
        case "openwith":
        case "refresh":
        case "home":
        case "fileinfo":
        case "dirinfo":
        case "shortcut":
        case "copy":
        case "download":
            return true;
    }
    //cut, paste, rename, delete, upload, newfile, newfolder, zip, unzip, share
    return false;
}

function snapshotsDriveRefusal(opr){
    return applocale.getString("message/snapshots/readOnly",
        "Backup snapshots are read only. Restore files from Backup Center.");
}

registerSpecialView("%snapshots%", {
    icon: "snapshots",
    labelKey: "snapshots/title",
    labelFallback: "Backup snapshots",
    sidebar: false,
    root: SNAPSHOTS_ROOT,
    allows: snapshotsDriveAllows,
    refusal: snapshotsDriveRefusal
});
