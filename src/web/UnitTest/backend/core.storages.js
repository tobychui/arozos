/*
    core.storages.js
    LOADED_STORAGES and USER_VROOTS list the drives
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var found = {};
    for (var i = 0; i < USER_VROOTS.length; i++) {
        found[USER_VROOTS[i].UUID] = USER_VROOTS[i].Name;
    }
    t.ok("The user has a user:/ drive", !!found.user);
    t.ok("The user has a tmp:/ drive", !!found.tmp);
    t.ok("LOADED_STORAGES is set", typeof LOADED_STORAGES === "object" && LOADED_STORAGES !== null);
    t.log(found);
});
