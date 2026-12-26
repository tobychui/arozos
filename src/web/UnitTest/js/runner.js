/*
    Unit Tester - running tests

    A test is an object {id, suite, group, name, desc, needs, run(ctx)}. run
    returns a promise of its result:

        status    "passed", "failed" or "skipped"
        checks    [{label, ok, actual, expected}]
        error     {name, message, stack}, when something was thrown
        reason    why it was skipped
        log       lines the test wrote
        response  what a script answered that is not written for the Unit Tester
        cleaned   what the test made and removed again
        left      what could not be removed

    A run ends with cleanup.agi, which removes what tests left that were ended.
*/

UT.runner = (function () {
    var PARALLEL = 4;
    var TIMEOUT = 60000; //ms a test may take
    var R = { running: false };

    var stopped = false;
    var requests = []; //open requests of this run
    var sockets = [];

    /*
        Requests
    */

    function scriptURL(script, devMode) {
        return "../system/ajgi/interface?" + (devMode ? "agi_devmode=true&" : "") + "script=" + encodeURIComponent(script);
    }

    // call runs an AGI script and resolves with {status, type, text}, whatever
    // the status is. It rejects with "timeout", "stopped" or "offline"
    R.call = function (script, data, options) {
        options = options || {};
        return new Promise(function (resolve, reject) {
            var xhr = $.ajax({
                url: scriptURL(script, options.devMode !== false),
                method: "POST",
                data: options.json ? JSON.stringify(data) : data,
                contentType: options.json ? "application/json" : "application/x-www-form-urlencoded; charset=UTF-8",
                dataType: "text",
                timeout: options.timeout || TIMEOUT
            });
            requests.push(xhr);
            xhr.always(function () {
                requests.splice(requests.indexOf(xhr), 1);
            }).then(function () {
                resolve(answer(xhr));
            }, function (_, why) {
                if (why === "error" && xhr.status > 0) {
                    resolve(answer(xhr));
                } else {
                    reject(new Error(why === "timeout" ? "timeout" : why === "abort" ? "stopped" : "offline"));
                }
            });
        });
    };

    function answer(xhr) {
        return { status: xhr.status, type: xhr.getResponseHeader("Content-Type") || "", text: xhr.responseText || "" };
    }

    R.parse = function (text) {
        try {
            return JSON.parse(text);
        } catch (e) {
            return null;
        }
    };

    // socket opens a WebSocket script. It is closed with the run, unless keep is set
    R.socket = function (script, keep) {
        var url = new URL(scriptURL(script, false), location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        var socket = new WebSocket(url.href);
        if (!keep) {
            sockets.push(socket);
        }
        return socket;
    };

    /*
        Checks of tests that run in this page, named like those of
        lib/unittest.js
    */

    var FAILED = new Error("check failed");

    R.Skip = function (reason) {
        this.reason = reason;
    };

    // here runs a test written in JavaScript of this page
    R.here = function (body) {
        return function (ctx) {
            var result = { status: "passed", checks: [], log: [], cleaned: [], left: [] };
            var show = function (v) { return v === undefined ? "undefined" : JSON.stringify(v); };
            var check = function (label, ok, actual, expected) {
                result.checks.push(ok ? { label: label, ok: true } : { label: label, ok: false, actual: actual, expected: expected });
                if (!ok) {
                    throw FAILED;
                }
            };
            var t = {
                run: ctx.run,
                origin: location.origin,
                ok: function (label, value) { check(label, !!value); },
                equal: function (label, actual, expected) { check(label, actual === expected, show(actual), show(expected)); },
                same: function (label, actual, expected) { check(label, show(actual) === show(expected), show(actual), show(expected)); },
                log: function (text) { result.log.push(typeof text === "string" ? text : show(text)); },
                skip: function (reason) { throw new R.Skip(reason); }
            };
            return Promise.resolve().then(function () {
                return body(t);
            }).catch(function (e) {
                if (e instanceof R.Skip) {
                    result.status = "skipped";
                    result.reason = e.reason;
                    return;
                }
                if (e && (e.message === "stopped" || e.message === "offline" || e.message === "timeout")) {
                    throw e;
                }
                result.status = "failed";
                if (e !== FAILED) {
                    result.error = { name: e.name || "Error", message: e.message || String(e), stack: e.stack || "" };
                }
            }).then(function () {
                return result;
            });
        };
    };

    // script runs a test script of the backend folder
    R.script = function (test) {
        return function (ctx) {
            return R.call(test.script, {
                foo: "Hello",
                bar: "World",
                unittest_run: ctx.run,
                unittest_origin: location.origin
            }, { json: test.request === "json" }).then(function (reply) {
                var data = R.parse(reply.text);
                if (data && data.unittest === 1) {
                    return data;
                }
                if (reply.status === 200) {
                    //A plain script that does not use the helper: it ran, so it passed
                    return { status: "passed", checks: [], response: reply.text };
                }
                if (data && data.error && data.message) {
                    return { status: "failed", checks: [], error: { name: "HTTP " + reply.status, message: data.message, stack: data.stacktrace } };
                }
                return { status: "failed", checks: [], error: { name: "HTTP " + reply.status, message: reply.text.substring(0, 500) } };
            });
        };
    };

    /*
        Ending scripts and cleaning up
    */

    function wait(ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    }

    // endScripts ends the user's scripts that are still running and waits until
    // they are gone, through the Task Manager. files are "backend/name.js".
    // Without the Task Manager they run to their end
    function endScripts(files) {
        var find = function () {
            return $.ajax({ url: "../system/taskmgr/processes", dataType: "json", timeout: 10000 }).then(function (data) {
                return (data.scripts || []).filter(function (s) {
                    return s.app === "Unit Tester" && s.username === UT.user && files.indexOf(s.scriptFile) >= 0;
                }).map(function (s) { return s.execID; });
            });
        };
        var tries = 0;
        var gone = function () {
            return find().then(function (ids) {
                if (ids.length > 0 && tries++ < 20) {
                    return wait(150).then(gone);
                }
            });
        };
        return Promise.resolve(find()).then(function (ids) {
            if (ids.length === 0) {
                return;
            }
            return $.ajax({ url: "../system/csrf/new", cache: false, timeout: 10000 }).then(function (token) {
                return $.ajax({
                    url: "../system/taskmgr/stop", method: "POST", timeout: 10000,
                    data: { execids: JSON.stringify(ids), csrft: String(token).replace(/"/g, "").trim() }
                });
            }).then(gone);
        }).catch(function () { /* cleaning up goes on all the same */ });
    }

    // cleanup removes what a run left behind, or one test of it
    R.cleanup = function (run, name) {
        var data = { unittest_run: run };
        if (name) {
            data.unittest_name = name;
        }
        return R.call("UnitTest/cleanup.agi", data).then(function (reply) {
            var out = R.parse(reply.text);
            if (!out || !out.cleaned) {
                throw new Error(out && out.message || "HTTP " + reply.status);
            }
            return out;
        });
    };

    /*
        The queue
    */

    // start runs tests, a few at a time. on.change is called for every change
    // of a test, the promise resolves with {ms, stopped, cleaned, left}
    R.start = function (tests, on) {
        var run = Math.random().toString(36).replace(/[^a-z0-9]/g, "").substring(1, 9) || "run";
        var began = performance.now();
        var queue = tests.slice();
        var ended = []; //scripts that did not answer and have to be ended
        R.running = true;
        R.run = run;
        stopped = false;

        tests.forEach(function (test) {
            test.state = "waiting";
            test.result = null;
            on.change(test);
        });

        function settle(test, result, ms) {
            result.ms = ms;
            test.result = result;
            test.state = result.status;
            on.change(test);
        }

        function one(test) {
            var start = performance.now();
            var timer;
            test.state = "running";
            on.change(test);
            var limit = new Promise(function (_, reject) {
                timer = setTimeout(function () { reject(new Error("timeout")); }, TIMEOUT + 1000);
            });
            return Promise.race([test.run({ run: run }), limit]).then(function (result) {
                settle(test, result, performance.now() - start);
            }).catch(function (e) {
                if (test.file) {
                    ended.push("backend/" + test.file);
                }
                if (stopped || e.message === "stopped") {
                    test.state = "idle";
                    on.change(test);
                    return;
                }
                var messages = {
                    timeout: UT.T("error/timeout", "No answer within {n} seconds. The script was ended.", { n: TIMEOUT / 1000 }),
                    offline: UT.T("error/offline", "The server cannot be reached")
                };
                settle(test, {
                    status: "failed", checks: [],
                    error: { name: UT.T("error/title", "No result"), message: messages[e.message] || e.message }
                }, performance.now() - start);
            }).then(function () {
                clearTimeout(timer);
            });
        }

        function worker() {
            var test = stopped ? null : queue.shift();
            return test ? one(test).then(worker) : Promise.resolve();
        }

        var workers = [];
        for (var i = 0; i < PARALLEL; i++) {
            workers.push(worker());
        }
        return Promise.all(workers).then(function () {
            queue.forEach(function (test) {
                test.state = "idle";
                on.change(test);
            });
            closeSockets();
            return ended.length > 0 ? endScripts(ended) : null;
        }).then(function () {
            return R.cleanup(run);
        }).catch(function (e) {
            return { cleaned: [], left: [UT.T("error/cleanup", "Cleaning up did not work: {error}", { error: e.message })] };
        }).then(function (out) {
            out.ms = performance.now() - began;
            out.stopped = stopped;
            R.running = false;
            return out;
        });
    };

    function closeSockets() {
        sockets.splice(0).forEach(function (socket) { socket.close(); });
    }

    R.stop = function () {
        stopped = true;
        requests.slice().forEach(function (xhr) { xhr.abort(); });
        closeSockets();
    };

    // Closing the page in the middle of a run: scripts clean up after
    // themselves, this takes the folder they shared
    window.addEventListener("pagehide", function () {
        if (R.running && navigator.sendBeacon) {
            navigator.sendBeacon(scriptURL("UnitTest/cleanup.agi", false), new URLSearchParams({ unittest_run: R.run }));
        }
    });

    return R;
})();
