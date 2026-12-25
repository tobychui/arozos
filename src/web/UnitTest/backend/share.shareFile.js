/*
    share.shareFile.js
    Sharing a file, for a limited time and by hand
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("share");
    var path = t.write("shared.txt", "Hello");
    t.equal("The file is not shared yet", share.fileIsShared(path), false);

    //A share for a limited time
    var uuid = share.shareFile(path, 2);
    //Its entry stays until the nightly tasks remove it, or this
    t.cleanup("Share " + uuid, function () { return share.removeShare(uuid); });
    t.ok("The share exists", share.checkShareExists(uuid));
    t.log("Permission of the share: " + share.checkSharePermission(uuid));
    t.ok("The file is shared", share.fileIsShared(path));
    t.equal("getFileShareUUID() finds it", share.getFileShareUUID(path), uuid);
    delay(3000);
    t.equal("The file is no longer shared after its time", share.fileIsShared(path), false);
    t.equal("The share is gone as well", share.checkShareExists(uuid), false);
    t.equal("It has no permission any more", share.checkSharePermission(uuid), null);
    t.equal("The file has no share", share.getFileShareUUID(path), null);

    //A share without an end, which is removed by hand
    var second = share.shareFile(path, 0);
    t.ok("A new share does not reuse the expired one", second !== uuid);
    t.cleanup("Share " + second, function () { return share.checkShareExists(second) && share.removeShare(second); });
    t.ok("A second share", share.checkShareExists(second));
    t.ok("removeShare()", share.removeShare(second));
    t.equal("It is gone", share.checkShareExists(second), false);
});
