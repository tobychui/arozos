/*
    core.permission.js
    The permission group and administrator state of the user
*/
includes("../lib/unittest.js");

unittest(function (t) {
    var group = getUserPermissionGroup();
    t.ok("getUserPermissionGroup() is not empty", String(group).length > 0);
    t.equal("userIsAdmin() is true or false", typeof userIsAdmin(), "boolean");
    t.log(USERNAME + ": groups " + group + ", administrator: " + userIsAdmin());
});
