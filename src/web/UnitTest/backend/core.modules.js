/*
    core.modules.js
    LOADED_MODULES and USER_MODULES list the installed modules
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.ok("LOADED_MODULES is a list", typeof LOADED_MODULES.length === "number");
    t.ok("USER_MODULES is a list", USER_MODULES.length > 0);
    t.log("LOADED_MODULES: " + JSON.stringify(LOADED_MODULES));
    t.log("USER_MODULES: " + JSON.stringify(USER_MODULES));
});
