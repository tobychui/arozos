/*
    unittest.js

    The helper of the Unit Tester's scripts. A test includes it and hands its
    checks to unittest():

        includes("../lib/unittest.js");
        unittest(function (t) {
            var path = t.write("hello.txt", "Hello");
            t.equal("The text comes back", filelib.readFile(path), "Hello");
        });

    Whatever a test makes is removed again, also when it fails: its folder
    (t.dir), its database table (t.table()), its account (t.account()) and
    everything it hands to t.cleanup(). A script that is ended from outside
    cannot do that, so cleanup.agi sweeps up after a run. It finds what to
    remove from the names below, which is why a test must not write anywhere
    else.
*/

requirelib("filelib");

/*
    Names of the things a test makes
*/

var UNITTEST_ROOT = "tmp:/UnitTest";
var UNITTEST_TMP_PREFIX = "arozos-unittest-"; //files that ziplib puts right into tmp:/

function unittestSafeName(text) {
    return String(text).replace(/[^A-Za-z0-9._]/g, "_");
}

//The run a test belongs to, given by the page. It has no "-", so a folder
//name can be taken apart again
function unittestRun() {
    var run = typeof unittest_run === "string" ? unittest_run.replace(/[^A-Za-z0-9]/g, "") : "";
    return run.substring(0, 16) || "manual";
}

function unittestFolder(run, name) {
    return UNITTEST_ROOT + "/" + run + "-" + unittestSafeName(name);
}

function unittestTable(run, name) {
    return "unittest_" + run + "_" + unittestSafeName(name);
}

function unittestAccount(run) {
    return "unittest_" + run;
}

/*
    Removing them
*/

//removeTree deletes a file, or a folder with everything in it, and returns
//how many files it held. Hidden folders (thumbnail caches) go too
function unittestRemoveTree(path) {
    if (!filelib.fileExists(path)) {
        return 0;
    }
    var files = 0;
    if (filelib.isDir(path)) {
        filelib.readdir(path, "default", true).forEach(function (item) {
            files += unittestRemoveTree(path + "/" + item.Filename);
        });
    } else {
        files = 1;
    }
    filelib.deleteFile(path);
    return files;
}

function unittestRemoveTable(table) {
    return DBTableExists(table) && dropDBTable(table);
}

function unittestRemoveAccount(account) {
    return userIsAdmin() && userExists(account) && removeUser(account);
}

/*
    Running a test
*/

function unittest(body) {
    var FAILED = {}; //thrown to leave the test after a check failed
    var SKIPPED = {};
    var run = unittestRun();
    var name = __FILE__.split("/").pop().replace(/\.(js|agi)$/, "");
    var result = { unittest: 1, status: "passed", checks: [], log: [], cleaned: [], left: [] };
    var undo = [];

    function show(value) {
        var text = value === undefined ? "undefined" : JSON.stringify(value);
        return text.length > 2000 ? text.substring(0, 2000) + "..." : text;
    }

    function check(label, ok, actual, expected) {
        var entry = { label: label, ok: !!ok };
        if (!ok && arguments.length > 2) {
            entry.actual = actual;
            entry.expected = expected;
        }
        result.checks.push(entry);
        if (!ok) {
            throw FAILED;
        }
    }

    var t = {
        run: run,
        dir: unittestFolder(run, name),

        //checks, the first one that fails ends the test
        ok: function (label, value) {
            check(label, value);
        },
        equal: function (label, actual, expected) {
            check(label, actual === expected, show(actual), show(expected));
        },
        same: function (label, actual, expected) {
            check(label, JSON.stringify(actual) === JSON.stringify(expected), show(actual), show(expected));
        },
        //throws runs fn, which has to throw an error (named errorName if given)
        throws: function (label, fn, errorName) {
            var value;
            try {
                value = fn();
            } catch (e) {
                if (errorName) {
                    check(label, e.name === errorName, e.name + ": " + e.message, errorName);
                } else {
                    check(label, true);
                }
                return e;
            }
            check(label, false, "no error, returned " + show(value), errorName || "an error");
        },

        log: function (text) {
            result.log.push(typeof text === "string" ? text : show(text));
        },
        skip: function (reason) {
            result.reason = reason;
            throw SKIPPED;
        },
        needAdmin: function () {
            if (!userIsAdmin()) {
                t.skip("Only administrators can run this test");
            }
        },
        needLib: function (lib, why) {
            if (!requirelib(lib)) {
                t.skip(why || "The " + lib + " library is not available on this server");
            }
        },

        //files in the folder of this test
        path: function (file) {
            return t.dir + "/" + file;
        },
        write: function (file, content) {
            filelib.writeFile(t.path(file), content);
            return t.path(file);
        },
        //fixture unpacks a file of UnitTest/fixtures into the folder
        fixture: function (file, saveAs) {
            requirelib("appdata");
            var data = appdata.readFile("UnitTest/fixtures/" + file + ".b64").replace(/\s/g, "");
            filelib.writeBinaryFile(t.path(saveAs || file), data, "base64");
            return t.path(saveAs || file);
        },

        //cleanup calls fn when the test is over; true says it removed something
        cleanup: function (label, fn) {
            undo.push({ label: label, fn: fn });
        },
        table: function () {
            var table = unittestTable(run, name);
            t.cleanup("Database table " + table, function () { return unittestRemoveTable(table); });
            return table;
        },
        account: function () {
            var account = unittestAccount(run);
            t.cleanup("Account " + account, function () { return unittestRemoveAccount(account); });
            return account;
        },
        //server returns the address of this server, for the tests of requests.
        //Users who are not administrators may not reach local addresses
        server: function () {
            t.needAdmin();
            var origin = typeof unittest_origin === "string" ? unittest_origin : "";
            if (!/^https?:\/\/[^\/]+$/.test(origin)) {
                t.skip("The page did not send the address of this server");
            }
            //Behind a proxy or with a certificate of its own a server may not
            //reach itself by its public name, which says nothing about the library
            if (!/^http:\/\/(localhost|[\d.]+|\[[0-9a-f:]+\])(:\d+)?$/i.test(origin)) {
                try {
                    http.getCode(origin + "/robots.txt");
                } catch (e) {
                    t.skip("This server cannot reach itself at " + origin + " (" + e.message + ")");
                }
            }
            return origin;
        }
    };

    try {
        unittestRemoveTree(t.dir);
        filelib.mkdir(t.dir);
        body(t);
    } catch (e) {
        if (e === SKIPPED) {
            result.status = "skipped";
        } else {
            result.status = "failed";
            if (e !== FAILED) {
                result.error = { name: String(e && e.name || "Error"), message: String(e && e.message || e), stack: String(e && e.stack || "") };
            }
        }
    }

    //Clean up, last thing first. Something that stays behind fails the test
    undo.unshift({
        label: "Folder " + t.dir,
        fn: function () {
            var files = unittestRemoveTree(t.dir);
            if (filelib.fileExists(t.dir)) {
                throw new Error("still there");
            }
            return files === 1 ? "1 file" : files + " files";
        }
    });
    undo.reverse().forEach(function (item) {
        try {
            var removed = item.fn();
            if (removed) {
                result.cleaned.push(item.label + (typeof removed === "string" ? " (" + removed + ")" : ""));
            }
        } catch (e) {
            result.left.push(item.label + ": " + e.message);
            result.status = "failed";
        }
    });

    sendJSONResp(JSON.stringify(result));
}
