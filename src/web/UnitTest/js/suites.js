/*
    Unit Tester - the tests

    The AGI functions are tested by the scripts in backend/, listed by
    list.agi. What needs a browser is tested here: the ao_backend wrapper of
    ao_module.js, WebSocket scripts and the error reports of the gateway.
*/

UT.suites = (function () {
    var R = UT.runner;

    // Scripts are grouped by the first part of their name
    var GROUPS = {
        core: ["group/core", "System"],
        db: ["group/db", "Database"],
        user: ["group/user", "Accounts"]
    };

    function groupOf(file) {
        var prefix = file.split(".").length > 2 ? file.split(".")[0] : "";
        if (GROUPS[prefix]) {
            return UT.T(GROUPS[prefix][0], GROUPS[prefix][1]);
        }
        return prefix || UT.T("group/other", "Other");
    }

    function scripts(list) {
        return list.map(function (item) {
            var test = {
                suite: "agi",
                group: groupOf(item.file),
                name: item.file.replace(/\.(js|agi)$/, ""),
                desc: item.desc,
                needs: item.needs,
                file: item.file,
                script: item.script,
                request: item.request,
                source: item.script.replace(/^UnitTest\//, "")
            };
            test.run = R.script(test);
            return test;
        });
    }

    // page makes a test that runs in this page, body is shown as its source
    function page(suite, name, desc, body, options) {
        return $.extend({
            suite: suite, group: suite, name: name, desc: desc, needs: [],
            code: body.toString(), run: R.here(body)
        }, options || {});
    }

    /*
        ao_backend
    */

    // backend gives a test the wrapper as a WebApp uses it, with promises
    // instead of callbacks and a folder of its own that is removed at the end
    function backend(name, desc, body, options) {
        var folder = "ao_backend." + name;
        var test = page("ao_backend", name, desc, body, options);
        test.run = function (ctx) {
            var dir = "tmp:/UnitTest/" + ctx.run + "-" + folder;
            var run = R.here(function (t) {
                t.dir = dir;
                return call("file", "mkdir", dir).then(function () {
                    return body(t, call);
                });
            });
            return run(ctx).then(function (result) {
                return R.cleanup(ctx.run, folder).then(function (out) {
                    result.cleaned = out.cleaned;
                    result.left = out.left;
                    if (out.left.length > 0) {
                        result.status = "failed";
                    }
                    return result;
                });
            });
        };
        return test;
    }

    function call(lib, fn) {
        var args = Array.prototype.slice.call(arguments, 2);
        return new Promise(function (resolve, reject) {
            var wrapper = ao_module_backend();
            var send = wrapper._agi_run;
            wrapper.timeout = 30000;
            wrapper._agi_run = function (data, callback) {
                return send.call(wrapper, data, callback, function () {
                    reject(new Error(lib + "." + fn + "() got no answer"));
                });
            };
            wrapper.start("UnitTest/ao_backend.js");
            wrapper[lib][fn].apply(wrapper[lib], args.concat(function (answer) {
                if (answer && answer.error) {
                    reject(new Error(answer.error));
                } else {
                    resolve(answer);
                }
            }));
        });
    }

    // ownServer skips a test of requests where they cannot work
    function ownServer(t) {
        if (!UT.isAdmin) {
            t.skip(UT.T("skip/admin", "Only administrators can run this test"));
        }
        return call("http", "get", t.origin + "/robots.txt").catch(function (e) {
            if (!/^http:\/\/(localhost|[\d.]+|\[[0-9a-f:]+\])(:\d+)?$/i.test(t.origin)) {
                t.skip(UT.T("skip/self", "This server cannot reach itself at {url}", { url: t.origin }) + " (" + e.message + ")");
            }
            throw e;
        });
    }

    function backendTests() {
        return [
            backend("appdata.readFile", "Reads a file of a WebApp", async function (t, call) {
                var text = await call("appdata", "readFile", "UnitTest/appdata.txt");
                t.ok("The text of the file", text.indexOf("Hello World!") === 0);
            }),
            backend("appdata.listDir", "Lists a folder of a WebApp", async function (t, call) {
                var files = await call("appdata", "listDir", "UnitTest/");
                t.ok("The page is in the list", files.indexOf("UnitTest/index.html") >= 0);
            }),
            backend("file.writeFile", "Writes a file and reads it back", async function (t, call) {
                var path = t.dir + "/hello.txt";
                t.equal("writeFile()", await call("file", "writeFile", path, "Hello World!"), "ok");
                t.equal("readFile()", await call("file", "readFile", path), "Hello World!");
            }),
            backend("file.deleteFile", "Deletes a file", async function (t, call) {
                var path = t.dir + "/hello.txt";
                await call("file", "writeFile", path, "x");
                t.equal("The file is there", await call("file", "fileExists", path), true);
                t.equal("deleteFile()", await call("file", "deleteFile", path), "ok");
                t.equal("The file is gone", await call("file", "fileExists", path), false);
            }),
            backend("file.error", "An error of the script comes back as text", async function (t, call) {
                var message = "";
                await call("file", "readFile", t.dir + "/not_there.txt").catch(function (e) { message = e.message; });
                t.ok("It names the library", message.indexOf("FileLibError") === 0);
                t.log(message);
            }),
            backend("file.mkdir", "Makes a folder", async function (t, call) {
                t.equal("mkdir()", await call("file", "mkdir", t.dir + "/folder"), "ok");
                t.equal("isDir() for the folder", await call("file", "isDir", t.dir + "/folder"), true);
                await call("file", "writeFile", t.dir + "/file.txt", "x");
                t.equal("isDir() for a file", await call("file", "isDir", t.dir + "/file.txt"), false);
            }),
            backend("file.readdir", "Lists a folder", async function (t, call) {
                await call("file", "writeFile", t.dir + "/file.txt", "12345");
                var list = await call("file", "readdir", t.dir);
                t.equal("One entry", list.length, 1);
                t.equal("Its name", list[0].Filename, "file.txt");
                t.equal("Its size", list[0].Filesize, 5);
            }),
            backend("file.walk", "Lists a folder with everything below it", async function (t, call) {
                await call("file", "mkdir", t.dir + "/a/b");
                await call("file", "writeFile", t.dir + "/a/b/deep.txt", "x");
                t.same("Files only", await call("file", "walk", t.dir, "file"), [t.dir + "/a/b/deep.txt"]);
            }),
            backend("file.glob", "Finds files by a pattern", async function (t, call) {
                await call("file", "writeFile", t.dir + "/one.mp3", "1");
                await call("file", "writeFile", t.dir + "/two.txt", "2");
                t.same("glob()", await call("file", "glob", t.dir + "/*.mp3", "default"), [t.dir + "/one.mp3"]);
                t.same("aglob()", await call("file", "aglob", t.dir + "/*.mp3", "default"), [t.dir + "/one.mp3"]);
            }),
            backend("file.info", "The size, time and drive of a file", async function (t, call) {
                var path = t.dir + "/hello.txt";
                await call("file", "writeFile", path, "Hello World!");
                t.equal("filesize()", await call("file", "filesize", path), 12);
                t.ok("mtime() is a time in seconds", await call("file", "mtime", path) > 1600000000);
                t.equal("rootName()", await call("file", "rootName", path), "tmp");
            }),
            backend("http.get", "GET and POST requests, and the headers of a reply", async function (t, call) {
                var text = await ownServer(t);
                t.ok("get() returns the body", text.length > 0);
                t.ok("post() returns the body", (await call("http", "post", t.origin + "/api/ajgi/interface", "{}")).indexOf("401") === 0);
                t.ok("head() returns the headers", !!(await call("http", "head", t.origin + "/robots.txt", ""))["Content-Type"]);
            }, { needs: ["admin"] }),
            backend("http.download", "Downloads a file into a folder", async function (t, call) {
                var text = await ownServer(t);
                t.equal("download()", await call("http", "download", t.origin + "/robots.txt", t.dir, "saved.txt"), "ok");
                t.equal("The file holds the body of the page", await call("file", "readFile", t.dir + "/saved.txt"), text);
            }, { needs: ["admin"] })
        ];
    }

    /*
        WebSocket: special/websocket.js echoes in three modes
    */

    // open connects and resolves with a small client
    function open(script) {
        return new Promise(function (resolve, reject) {
            var socket = R.socket(script);
            var inbox = [];
            var waiting = null;
            var closed = false;
            var look = function () {
                if (!waiting) {
                    return;
                }
                while (inbox.length > 0) {
                    var text = inbox.shift();
                    if (waiting.match(text)) {
                        waiting.done(text);
                        return;
                    }
                }
                if (closed) {
                    waiting.fail(new Error("The connection was closed"));
                }
            };
            socket.onmessage = function (e) {
                inbox.push(e.data);
                look();
            };
            socket.onerror = function () { reject(new Error("The connection could not be opened")); };
            var over = new Promise(function (done) {
                socket.onclose = function (e) {
                    closed = true;
                    look();
                    done(e);
                };
            });
            socket.onopen = function () {
                resolve({
                    send: function (text) { socket.send(text); },
                    // next resolves with the next message that match accepts
                    next: function (match) {
                        return new Promise(function (done, fail) {
                            waiting = { match: match, done: done, fail: fail };
                            look();
                        });
                    },
                    closed: over
                });
            };
        });
    }

    function starts(text) {
        return function (message) { return message.indexOf(text) === 0; };
    }

    function echoes(name, desc, mode) {
        return page("websocket", name, desc, async function (t) {
            var socket = await open("UnitTest/special/websocket.js");
            t.ok("The script greets", await socket.next(starts("[Mode 1]")));
            if (mode > 1) {
                socket.send("mode" + mode);
                t.ok("It changes the mode", await socket.next(starts("[Mode " + mode + "]")));
            }
            socket.send("echo Hello \u4f60\u597d");
            t.ok("It sends the text back", await socket.next(starts("Hello \u4f60\u597d")));
            socket.send("stop");
            t.ok("It says goodbye", await socket.next(starts("Bye!")));
            var end = await socket.closed;
            t.ok("The connection is closed", end);
            t.log("Closed with code " + end.code);
        }, { source: "special/websocket.js" });
    }

    function socketTests() {
        return [
            echoes("websocket.read", "Waiting for each message with read()", 1),
            echoes("websocket.available", "Asking for waiting messages with available()", 2),
            echoes("websocket.onMessage", "Getting messages through a callback", 3)
        ];
    }

    /*
        Error reports: scripts that fail on purpose
    */

    function errorTests() {
        return [
            page("errors", "error.undefined", "Calling a function that does not exist, in developer mode", async function (t) {
                var reply = await R.call("UnitTest/devmode/runtime_error.js", {});
                var report = R.parse(reply.text) || {};
                t.equal("The status is 500", reply.status, 500);
                t.equal("The report says it is an error", report.error, true);
                t.ok("The message names the function", /ReferenceError.*undefinedFunction/.test(report.message));
                t.ok("The script is named", /runtime_error\.js$/.test(report.script));
                t.equal("The user is named", report.user, UT.user);
                t.log(report);
            }, { source: "devmode/runtime_error.js" }),
            page("errors", "error.thrown", "An error thrown inside nested functions, in developer mode", async function (t) {
                var reply = await R.call("UnitTest/devmode/throw_error.js", {});
                var report = R.parse(reply.text) || {};
                t.equal("The status is 500", reply.status, 500);
                t.ok("The message is that of the error", report.message.indexOf("deliberate test error") >= 0);
                t.ok("The stack names both functions", /inner[\s\S]*outer/.test(report.stacktrace));
                t.log(report.stacktrace);
            }, { source: "devmode/throw_error.js" }),
            page("errors", "error.page", "Without developer mode an error page is sent", async function (t) {
                var reply = await R.call("UnitTest/devmode/runtime_error.js", {}, { devMode: false });
                t.equal("The status is 500", reply.status, 500);
                t.equal("It is no report", R.parse(reply.text), null);
                t.ok("It is a page", /<html/i.test(reply.text));
            }, { source: "devmode/runtime_error.js" }),
            page("errors", "error.none", "Developer mode changes nothing for a script that works", async function (t) {
                var dev = await R.call("UnitTest/devmode/working_script.js", {});
                var plain = await R.call("UnitTest/devmode/working_script.js", {}, { devMode: false });
                t.equal("The status is 200", dev.status, 200);
                t.equal("Both answers are the same", dev.text, plain.text);
            }, { source: "devmode/working_script.js" })
        ];
    }

    return {
        // load resolves with every test
        load: function () {
            return R.call("UnitTest/list.agi", {}).then(function (reply) {
                var data = R.parse(reply.text);
                if (!data || !data.tests) {
                    throw new Error(data && data.message || reply.text.substring(0, 200) || "HTTP " + reply.status);
                }
                UT.user = data.username;
                UT.isAdmin = data.isAdmin;
                UT.version = data.version;
                var tests = scripts(data.tests).concat(backendTests(), socketTests(), errorTests());
                tests.forEach(function (test, i) {
                    test.id = i;
                    test.state = "idle";
                });
                return tests;
            });
        }
    };
})();
