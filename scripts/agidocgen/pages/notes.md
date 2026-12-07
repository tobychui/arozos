---
title: Notes and caveats
group: Guides
order: 90
summary: How errors work, and conventions to keep in mind.
---

## Errors

A function that fails throws an `Error` the script can catch, and writes one
line to the system log naming the error, the script, the line and the user:

```
[AGI] FileLibError in MyApp/backend/save.agi:12:20 (user: alice): open user:/Docs/a.txt: no such file or directory
```

```javascript
requirelib("filelib");
try {
    filelib.writeFile("user:/Docs/a.txt", "hello");
    sendOK();
} catch (e) {
    //e.name is "FileLibError", e.message says what went wrong
    sendJSONResp({error: e.message});
}
```

An error nobody catches ends the script; the front end receives it as the
response (HTTP 500), as for any other script error.

Each library throws its own error name, so a `catch` can tell them apart:

| Error name | Thrown by |
|---|---|
| `PermissionDenied` | Any function given a path the user may not read or write (`Path access denied: <vpath>`), and admin-only functions called by other users |
| `AGIError` | Core functions: database, users, `includes`, `execd`, `registerModule`, ... |
| `FileLibError`, `ImageLibError`, `ZipLibError`, `HTTPError`, `AppdataError`, `ShareError` | `filelib`, `imagelib`, `ziplib` (7z included), `http`, `appdata`, `share` |
| `SQLiteError`, `OfficeError`, `FFmpegError`, `AudioError`, `DownloaderError` | `sqlite`, `office`, `ffmpeg`, `audio`, `downloader` |
| `SharedSpaceError`, `MeetRoomError`, `NotificationError`, `SchedulerError`, `WebSocketError` | `sharedspace`, `meetroom`, `notification`, `scheduler`, `websocket` |
| `LLMError`, `CNNError`, `ClusterError` | `llm`, `cnn`, `cluster` |

Answers to a yes/no question are not failures and stay plain values:
`filelib.fileExists` and `filelib.isDir` return `false` for a missing path,
`readDBItem` returns `false` for a missing key, `share.getFileShareUUID` returns
`null` for a file that is not shared, `imagelib.loadThumbString` returns `false`
when there is no thumbnail, `websocket.read` returns `null` on timeout and
`false` once the connection is closed, and `websocket.send` returns `false` once
it is closed.

## JavaScript built-ins

AGI scripts are ECMAScript 5 for their syntax, but every script also gets
the built-ins of later editions that need no new syntax:

- `Array.from`, `Array.of`, and on arrays `includes`, `find`, `findIndex`,
  `findLast`, `findLastIndex`, `fill`, `copyWithin`, `flat`, `flatMap`, `at`,
  `keys`, `values`, `entries`, `toSorted`, `toReversed`, `toSpliced`, `with`
- `Object.assign`, `entries`, `values`, `fromEntries`, `is`, `hasOwn`,
  `getOwnPropertyDescriptors`, `groupBy`
- on strings `includes`, `startsWith`, `endsWith`, `repeat`, `padStart`,
  `padEnd`, `at`, `codePointAt`, `normalize`, `replaceAll`, `matchAll`, and
  `String.fromCodePoint`
- `Number.isInteger`, `isSafeInteger`, `isFinite`, `isNaN`, `parseInt`,
  `parseFloat`, `EPSILON`, `MAX_SAFE_INTEGER`, `MIN_SAFE_INTEGER`
- `Math.sign`, `hypot`, `fround`, `clz32`, `imul` (Otto already has `trunc`,
  `log2`, `log10`, `cbrt` and the hyperbolic functions)
- `Map`, `Set`, `WeakMap`, `WeakSet` and `globalThis`. The weak ones hold
  their keys until the script ends, which in AGI is soon.

They also fix four Otto built-ins: `sort` is stable (items the compare
function calls equal keep their order), `startsWith` honours its position,
`Number.isNaN("x")` is `false` and `Math.log10(1e15)` is `15`.

```javascript
var files = ["a.jpg", "b.png", "c.JPG", "notes.txt"];
var byType = new Map();
files.forEach(function (f) {
    var ext = f.split(".").pop().toLowerCase();
    if (!byType.has(ext)) {
        byType.set(ext, []);
    }
    byType.get(ext).push(f);
});
var labels = Array.from(byType.keys()).map(function (ext) {
    return ext.padEnd(4) + byType.get(ext).length;
});
sendJSONResp({ groups: Object.fromEntries(byType), labels: labels });
// {"groups": {"jpg": ["a.jpg", "c.JPG"], "png": ["b.png"], "txt": ["notes.txt"]},
//  "labels": ["jpg 2", "png 1", "txt 1"]}
```

Not available: `Promise`, `Symbol`, `Proxy`, `Reflect` and typed arrays.
Without `Symbol` there is no `for...of`; use `forEach`, or `Array.from` to
turn a `Map`, a `Set` or an iterator into an array. `JSON.stringify` writes
object keys in alphabetical order.

## Strings with non-ASCII characters

JavaScript counts string positions in UTF-16 code units, and so does AGI:
`length`, `charAt`, `indexOf`, `lastIndexOf`, `search` and the `index` of a
RegExp match agree on text with accents or CJK characters. Older ArozOS
builds got three of them wrong on such text, because Otto, the interpreter
behind AGI, counted bytes there: `indexOf` and `lastIndexOf` with a start
position, and `search`. A script that must also run on those builds can
split the text instead of walking it with `indexOf`:

```javascript
// Wrong on older builds: on "café\nnaïve\nend\n" this yielded "café", "", "aïve\n", "", "d\n"
var pos = 0, nl;
while ((nl = text.indexOf("\n", pos)) >= 0) { lines.push(text.substring(pos, nl)); pos = nl + 1; }

// Right everywhere, and faster on large text (see below)
var lines = text.split("\n");
```

Three differences from a browser remain:

- A surrogate pair written as escapes in a string literal (`"\uD83D\uDE00"`)
  becomes two U+FFFD characters. Write the character itself, or
  `String.fromCodePoint(0x1F600)`. `JSON.parse` reads escaped pairs right.

- `substring`, `slice`, `substr` and `split("")` count a character outside
  the Basic Multilingual Plane (most emoji, rare CJK characters) as one position, where
  everything else counts it as two. After such a character, a position from
  `indexOf` is one too high for them.
- The `lastIndex` of a global RegExp counts bytes. A
  `while ((m = re.exec(text)) !== null)` loop still finds every match and
  `m.index` is right; just don't use `lastIndex` itself as a position in
  non-ASCII text.

## Large strings

Every call on a string value (`text.length`, `text.charAt(i)`,
`text.indexOf(...)`, ...) makes Otto scan the whole string, and
`substring` and `slice` also copy all of it. On a 1.6 MB string one such call
takes about 0.4 ms, so a loop that calls them once per line or per character
gets slow fast: an `indexOf` loop over the lines of that string takes about
9 seconds. Split the text once and work on the short pieces:

```javascript
requirelib("filelib");
var lines = filelib.readFile("user:/logs/big.log").split("\n");   // one pass
for (var i = 0; i < lines.length; i++) {
    // lines[i] is short, so calls on it are cheap
}
```

## Conventions

- `git` and `email` report failures in their result objects
  (`{success: false, error}`), which the GitApp and Mail apps read, and log
  them; they do not throw, except `PermissionDenied`.
- Errors from background work (`execd`, `websocket.onMessage`, `audio` with
  `wait: false`) are only logged: there is no script left to catch them.
- Admin-only functions (`userExists`, `createUser`, `removeUser`, the `audio`
  library) throw for other users; check `userIsAdmin()` first when a script
  serves both.
- AGI 4.0 changed failures from `false` / `null` to thrown errors. A script
  written for 3.x that tests a result for `false` to detect a failure must catch
  the error instead.
