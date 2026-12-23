# Unit Tester

Checks that the AGI functions of this server work, by running a small script
for each of them. It is an internal tool: it is in the menu that a right click
on the start button opens, and users other than administrators need a
permission group with the module `Unit Tester`.

## Files

| | |
|---|---|
| `backend/<library>.<function>.js` | the tests, one script each; the part before the first dot is the group (`core` = System, `db` = Database, `user` = Accounts) |
| `lib/unittest.js` | what every test starts with, see below |
| `lib/child.js`, `lib/included.js` | scripts that tests of `execd` and `includes` run |
| `fixtures/*.b64` | files tests need, in base64 |
| `list.agi` | lists the tests, from the comment at the top of each script |
| `cleanup.agi` | removes what a run left behind |
| `devmode/`, `special/`, `ao_backend.js`, `appdata.txt` | scripts and a file that the tests in `js/suites.js` use |
| `js/suites.js` | tests that need a browser: `ao_backend`, WebSocket, error reports |
| `js/runner.js` | the queue: four tests at once, 60 seconds each |
| `js/app.js`, `js/console.js`, `js/common.js` | the page, the WebSocket console, helpers |

## Writing a test

```js
/*
    filelib.md5.js
    The MD5 checksum of a file
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("filelib");
    var file = t.write("hello.txt", "Hello");
    t.equal("md5() of a text", filelib.md5(file), "8b1a9953c4611296a827abf8c47804d7");
    t.throws("A missing file throws", function () {
        filelib.md5(t.path("not_there.txt"));
    }, "FileLibError");
});
```

The comment is the description in the list. Two lines in it have a meaning:

- `@needs admin, ffmpeg`: shown with the test. The script still has to call
  `t.needAdmin()` or `t.needLib("ffmpeg")`, which skip it when that is missing.
- `@request json`: the parameters are sent as a JSON body.

A test stops at the first check that fails. Scripts are ES5, as every AGI script.

| | |
|---|---|
| `t.ok(label, value)` | value has to be true |
| `t.equal(label, actual, expected)` | the same with `===` |
| `t.same(label, actual, expected)` | the same as JSON, for lists and objects |
| `t.throws(label, fn, errorName)` | fn has to throw that error |
| `t.skip(reason)`, `t.needAdmin()`, `t.needLib(name, why)` | end the test as skipped |
| `t.log(text)` | a line for the result page |
| `t.dir`, `t.path(name)` | the folder of this test on `tmp:/`, and a path in it |
| `t.write(name, text)`, `t.fixture(file, saveAs)` | make a file there and return its path |
| `t.table()`, `t.account()` | a database table and an account name for this test only |
| `t.server()` | the address of this server, for tests of requests |
| `t.cleanup(label, fn)` | undo something else at the end |

## Cleaning up

- Everything a test makes belongs in `t.dir`, `t.table()` or `t.account()`.
  They are removed when the test ends, whether it passed or not. Anything else
  (a share, a file elsewhere) needs a `t.cleanup()` right after it is made.
- What cannot be removed makes the test fail and is listed.
- When a test takes too long or the run is stopped, the page ends its script
  through the Task Manager. After every run `cleanup.agi` removes what such
  scripts left, and what runs older than an hour left.
- The only thing that stays is one notification of low priority, sent by
  `notification.send`.
