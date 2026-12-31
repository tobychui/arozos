# ArOZ Online JavaScript Gateway Interface (AGI)

AGI is the server-side JavaScript runtime used by ArozOS for module scripts (`.agi` / `.js`).
Scripts run in an Otto VM with sandboxed access to ArozOS functions.

This document is updated to match the current AGI implementation in `mod/agi/agi*.go`.

> **Maintainer note — keep Terminal in sync**
> The Terminal webapp ships an in-app API reference panel that is driven by a separate
> structured data file: **`src/web/Terminal/docs/api.json`**.
> Whenever this README is updated (new functions, changed signatures, new library, etc.)
> that file **must also be updated** to keep the in-app help accurate.
> The JSON mirrors this README's section structure — one object per library section,
> each with a `functions` array of `{ name, sig, desc, ret, since, changes, example }` entries.
> `since` is the `AgiVersion` a function first shipped in (`1.0` for anything older than
> the constant); `changes` (optional) lists `{ version, note }` for later versions that
> changed it. A new function gets the bumped `AgiVersion` as `since`.

## AGI Version

- Runtime version: `4.7` (`AgiVersion` in `agi.go`)
- 4.7 added the `mcp` library (see [mcp API](#mcp-api)) and the `mcp` option of `llm.chat` and `llm.chatWithFile`. Request fields no longer replace globals of the gateway (see [Request parameters](#request-parameters)).
- 4.6 added `llm.contextSize`.
- 4.5 gave `llm.request` and `llm.streamRequest` tool calls (`tools`, `tool_choice`) and thinking levels (`reasoning_effort`), and let the `onDelta` callback of `llm.streamRequest` stop the generation (`return false`, `tick_ms`).
- 4.4 added the `backup` library (see [backup API](#backup-api)).
- 4.3 added `changeUserPassword`, `sysinfo.getHostInfo`, `sysinfo.getSystemLoad` and `sysinfo.getProcesses`, and made the group of `createUser` optional.
- 4.2 added the server side file operations `filelib.copy`, `rename`, `readRange`, `appendFile`, `setMtime` and `sha256`, and the `showHidden` argument of `filelib.readdir`.
- 4.0 made every failing function throw a named error (see [Errors](#errors)), added the `audio` and `downloader` libraries and the `encoding` argument of `filelib.readBinaryFile` / `writeBinaryFile`, made `indexOf` / `lastIndexOf` with a start position and `search` count characters on non-ASCII text, and added the built-ins of newer JavaScript, such as `Map`, `Set`, `Array.from` and `padStart` (see [JavaScript language](#javascript-language)).

## Quick Start

```javascript
// Basic response
sendResp("Hello from AGI");

// JSON response
sendJSONResp({ ok: true, time: Date.now() });

// Load a library
if (requirelib("filelib")) {
    var files = filelib.glob("user:/Desktop/*");
    sendJSONResp(files);
}
```

## Runtime Globals

### System globals

- `BUILD_VERSION`
- `INTERNAL_VERSION`
- `LOADED_MODULES`
- `LOADED_STORAGES`
- `__FILE__`
- `HTTP_RESP`
- `HTTP_HEADER`

### User globals

- `USERNAME`
- `USERICON`
- `USERQUOTA_TOTAL`
- `USERQUOTA_USED`
- `USER_VROOTS`
- `USER_MODULES`

### Request parameters

A script called through `/system/ajgi/interface` (`ao_module_agirun`) gets every
form field of the request as a global variable of the same name. A JSON body
(`Content-Type: application/json`, compared exactly) sets one global per top-level
field instead, plus `POST_data` with the raw body.

- A field never replaces something that exists already: the globals above, every
  function of the gateway and the JavaScript built-ins keep their value, and so
  do names only some scripts have (`POST_data`, `REQ_METHOD`, `PARENT_PAYLOAD`,
  ...). Such a field is left out and noted in the system log. This is what makes
  `USERNAME` trustworthy, so keep it when changing `agi.request.go`.
- All other names are up to the request, so give your own variables a value
  before you read them (`var isAllowed = false;`).
- A POST made by a page of another website, port or subdomain is refused with
  403 (`origin.RequireOwn` in `mod/security/origin`), because the browser adds the login
  cookie to it. Calls with a token (`/api/ajgi/*`) and serverless endpoints use
  no cookie and may come from anywhere.

### Detached-script globals (`execd` child)

- `BUILD_VERSION`: Current system build version
- `INTERNAL_VERSION`: Internal version number
- `LOADED_MODULES`: Array of loaded system modules
- `LOADED_STORAGES`: Array of available storage pools
- `__FILE__`: Current script file path
- `HTTP_RESP`: Response content (automatically set)
- `HTTP_HEADER`: Response content type (automatically set)
- `USERNAME`: Current user's username
- `USERICON`: Current user's icon path
- `USERQUOTA_TOTAL`: User's total storage quota
- `USERQUOTA_USED`: User's used storage quota
- `USER_VROOTS`: User's accessible virtual root paths
- `USER_MODULES`: User's accessible modules
- `EXECUTION_ID`: UUIDv4 that uniquely identifies this script invocation — useful for correlating log lines across concurrent executions
- `PARENT_DETACHED` (`true`)
- `PARENT_PAYLOAD` (string payload)

## Path Rules

- Use virtual paths such as `user:/`, `tmp:/`, `extuuid:/...`.
- Many library functions auto-resolve relative paths against the running script.
- Permission checks are enforced (`CanRead` / `CanWrite`).

## Errors

A function that fails throws an `Error` the script can catch. Before it throws,
ArozOS writes one line to the system log with the error name, the script, the
line and the user:

```
[AGI] FileLibError in Photo/backend/listFolder.js:12:20 (user: alice): open user:/Photo/x.jpg: no such file or directory
```

```javascript
requirelib("filelib");
try {
    var text = filelib.readFile("user:/notes.txt");
} catch (e) {
    //e.name is "FileLibError", e.message says what went wrong
    sendJSONResp({error: e.message});
    exit();
}
```

An error nobody catches ends the script, and the front end receives the error
as the response (HTTP 500), as for any other script error.

Answers to a yes/no question are not failures and stay plain values:
`filelib.fileExists` and `filelib.isDir` return `false` for a path that does not
exist, `readDBItem` returns `false` for a missing key, `share.fileIsShared`,
`share.getFileShareUUID` (`null`), `imagelib.hasExif`, `imagelib.loadThumbString`
(`false` when there is no thumbnail), `ziplib.isValidZipFile`, `scheduler.registered`,
`websocket.read` (`null` on timeout, `false` once closed), `websocket.send` (`false`
once closed), `ffmpeg.cancel` and `git.isRepo` / `git.repoRoot`.

| Error name | Thrown by |
|---|---|
| `PermissionDenied` | Any function given a path the user may not read or write (`Path access denied: <vpath>`), `http` requests to the local network by users who are not administrators, and admin-only libraries called by other users |
| `AGIError` | Core functions: database, users, `includes`, `execd`, `registerModule`, ... |
| `FileLibError`, `ImageLibError`, `ZipLibError`, `HTTPError`, `AppdataError`, `ShareError` | `filelib`, `imagelib`, `ziplib` (7z included), `http`, `appdata`, `share` |
| `SQLiteError`, `OfficeError`, `FFmpegError`, `AudioError`, `DownloaderError`, `BackupError` | `sqlite`, `office`, `ffmpeg`, `audio`, `downloader`, `backup` |
| `SharedSpaceError`, `MeetRoomError`, `NotificationError`, `SchedulerError`, `WebSocketError` | `sharedspace`, `meetroom`, `notification`, `scheduler`, `websocket` |
| `LLMError`, `MCPError`, `CNNError`, `OCRError`, `ClusterError` | `llm`, `mcp`, `cnn`, `ocr`, `cluster` |

`git` and `email` keep their result objects (`{success: false, error}`), which
the GitApp and Mail apps read; a failure there is logged as `GitError` or
`EmailError` but not thrown. A path the user may not use still throws
`PermissionDenied`.

Errors thrown by a background task (`execd`, `websocket.onMessage`, a sound
played with `wait: false`) cannot reach the script that started it; they are
only logged.

## JavaScript language

Otto parses ECMAScript 5: declare variables with `var` and functions with
`function`. `let`, `const`, `class`, arrow functions, template literals,
destructuring, spread, `for...of` and `async` / `await` are syntax errors.

Every VM also gets the built-ins of later editions that need no new syntax
(`agi.polyfill.js`, installed with the string fixes by `installJSExtensions`
in `agi.polyfill.go`):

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

They also replace Otto built-ins that gave wrong answers: `sort` is stable,
`startsWith` honours its position, `Number.isNaN` no longer converts its
argument and `Math.log10` is exact for powers of ten. Not available:
`Promise`, `Symbol`, `Proxy`, `Reflect`, typed arrays. Without `Symbol`,
iterable objects keep their iterator under the key `"@@iterator"`, which
`Array.from`, `Object.fromEntries` and the `Map` / `Set` constructors use.

Other differences from a browser:

- String positions count UTF-16 code units, as in any JavaScript engine.
  Otto counted bytes in `indexOf` / `lastIndexOf` with a start position and
  in `search`; `agi.strings.go` corrects them. Still different: `substring`,
  `slice`, `substr` and `split("")` count an emoji (any character outside
  the Basic Multilingual Plane) as one position instead of two, and a global
  RegExp's `lastIndex` counts bytes (`m.index` from `exec` is right).
- A surrogate pair written as escapes in a string literal (`"\uD83D\uDE00"`)
  becomes two U+FFFD. Write the character itself or
  `String.fromCodePoint(0x1F600)`; `JSON.parse` decodes escaped pairs right.
- `JSON.stringify` writes object keys in alphabetical order.
- Regular expressions use Go's RE2: no lookahead, lookbehind or
  backreferences, and matches have no `groups`.

Each call on a string value scans the whole string in Otto, so loops of
`charAt` / `indexOf` / `substring` over a large text get slow. Split it once
(`text.split("\n")`) and work on the pieces.

## Core AGI Functions

### Response functions

#### `sendResp(content)`
Sets `HTTP_RESP`.

```javascript
sendResp("done");
```

#### `echo(content)`
Appends text to current `HTTP_RESP`.

```javascript
echo("Hello ");
echo("World");
```

#### `sendOK()`
Sets response to `ok`.

```javascript
sendOK();
```

#### `sendJSONResp(objectOrJsonString)`
Sets `HTTP_HEADER = application/json` and writes JSON response.

```javascript
sendJSONResp({ success: true, items: [1, 2, 3] });
```

### DB functions

#### `newDBTableIfNotExists(tableName)`
```javascript
newDBTableIfNotExists("my_table");
```

#### `DBTableExists(tableName)`
```javascript
if (DBTableExists("my_table")) sendOK();
```

#### `writeDBItem(tableName, key, value)`
```javascript
writeDBItem("my_table", "theme", "dark");
```

#### `readDBItem(tableName, key)`
```javascript
var v = readDBItem("my_table", "theme");
```

#### `listDBTable(tableName)`
Returns key-value object.

```javascript
var kv = listDBTable("my_table");
sendJSONResp(kv);
```

#### `deleteDBItem(tableName, key)`
```javascript
deleteDBItem("my_table", "theme");
```

#### `dropDBTable(tableName)`
```javascript
dropDBTable("my_table");
```

### Module and scheduling

#### `registerModule(jsonConfigString)`
Registers a module from JSON config.

```javascript
registerModule(JSON.stringify({
    Name: "MyApp",
    Desc: "Example module",
    Group: "Utilities",
    IconPath: "icon.png",
    Version: "1.0",
    StartDir: "index.html",
    SupportFW: true,
    LaunchFWDir: "index.html"
}));
```

`Group` decides where the desktop lists the module and who may open it: modules
of `Utilities` and `System Tools` are open to every user, the others only to
permission groups that are granted them, unless the module sets
`OpenToAll: true`. Modules of the group `Internals` (tools that look into the
system itself, like the Task Manager) are in the menu of the desktop's start
button and not in the app menu. `HideInLauncher: true` leaves a module out of
the launchers of the desktop and the mobile home, for one that is opened from
somewhere else.

#### `registerExtensionIcon(ext, iconPath)`
Sets the icon the File Manager shows for files with this extension when it
cannot draw a thumbnail of them, for example for the project files of your own
app. Call it from `init.agi`, next to `registerModule`. `ext` may start with a
dot, `iconPath` is relative to the folder of the module, and the last call for
an extension counts. Throws `AGIError` when one of them is missing.

```javascript
registerExtensionIcon(".myproj", "img/file_icon.png");
```

#### `addNightlyTask(scriptPath)`
Adds a valid AGI script to nightly task list.

```javascript
addNightlyTask("MyApp/nightly.agi");
```

### Utility and flow

#### `includes(scriptName)`
Loads and executes another script relative to current script directory.

```javascript
includes("helpers.js");
```

#### `delay(ms)`
Sleeps for milliseconds.

```javascript
delay(500);
```

#### `exit()`
Stops script execution.

```javascript
if (!userIsAdmin()) exit();
```

#### `execd(scriptName, payload)`
Executes another script asynchronously.

```javascript
execd("worker.agi", JSON.stringify({ job: "thumbs" }));
```

#### Deprecated (kept for compatibility)

- `requirepkg(...)` -> deprecated in AGI v3
- `execpkg(...)` -> deprecated in AGI v3
- `decodeVirtualPath(...)` -> deprecated
- `decodeAbsoluteVirtualPath(...)` -> deprecated
- `encodeRealPath(...)` -> deprecated

### User/permission functions

#### `pathCanWrite(vpath)`
```javascript
if (pathCanWrite("user:/Documents")) sendOK();
```

#### `getUserPermissionGroup()`
Returns JSON string.

```javascript
var group = JSON.parse(getUserPermissionGroup());
```

#### `userIsAdmin()`
```javascript
if (!userIsAdmin()) sendResp("admin only");
```

#### `userExists(username)` (admin only)
```javascript
if (userExists("alice")) echo("exists");
```

#### `createUser(username, password, defaultGroup)` (admin only)
```javascript
createUser("alice", "StrongPass", "default");
createUser("bob", "StrongPass");   // the group new accounts get by default (since 4.3)
```

#### `removeUser(username)` (admin only)
```javascript
removeUser("alice");
```

#### `changeUserPassword(username, newPassword, oldPassword)`
Changes a password and returns `true`. Your own password needs the current one
as `oldPassword` (even for an administrator; wrong guesses are slowed down like
failed logins); an administrator sets anyone else's without it. Other users get
`PermissionDenied` for someone else's account; a wrong current password, an
unknown user or an empty new password throw `AGIError`. In a cluster the change
also reaches the identity origin. On a server joined to an ArozAD directory,
people change the password of a directory account there with it, and nobody
can set someone else's.

```javascript
changeUserPassword(USERNAME, "NewPass", "OldPass");
if (userIsAdmin()) changeUserPassword("alice", "Temp1234");
```

#### `editUser(...)`
Currently stubbed and always returns false (non-admins get an `AGIError`).

## Loading Libraries

Use `requirelib(libName)`.

```javascript
requirelib("filelib");
```

Registered library IDs:

- `filelib`
- `imagelib`
- `http`
- `share`
- `appdata`
- `sysinfo`
- `ziplib` (includes 7z support via `ziplib.extract7zFile`, `ziplib.list7zFileContents`, etc., and reads RAR archives)
- `sqlite` (SQLite database access — not available on linux/mipsle or windows/arm/386)
- `llm` (LLM chat with Ollama, LM Studio, OpenAI, Anthropic ...: text & file based, with pricing & quota)
- `mcp` (MCP servers of the user: list, switch on or off, read and call their tools; servers are added in System Settings > AI Integration > MCP Servers)
- `cnn` (cnnaio vision inference: classification, detection, segmentation, pose, oriented detection, face analysis)
- `ocr` (read the text in pictures with the embedded Tesseract engine: no install on the host, languages managed by administrators)
- `sharedspace` (multi-user collaboration spaces: texts / images / files / documents, ACLs, persistence)
- `meetroom` (MeetRoom control: create / end meetings, attendance - requires MeetRoom module access)
- `office` (ArozOS Office suite: .pptx / .xlsx / .docx converters + native zip container pack/unpack)
- `notification` (raise notifications to users via the core notification system, with priority - requires the host to wire in a notification sender)
- `git` (version control for folders in the user's file system: clone / status / stage / commit / branch / diff / fetch / pull / push, with encrypted per-user HTTPS credentials — requires the host to wire in a git manager)
- `email` (IMAP / SMTP mail client: accounts with password or OAuth sign-in, folders, search, reading sanitised mail, drafts, sending with undo / scheduling, address book, labels, snooze — requires the host to wire in an email manager)
- `audio` (play tones, alarm presets and WAV / MP3 files on the server's own sound card or PC speaker - administrators only)
- `downloader` (server side downloads: web links with several connections and resume, FTP / SFTP, magnet links and .torrent files - the Web Downloader's backend; requires the host to wire in a download manager)
- `backup` (the user's backups in the Backup Center: list them and how they are doing, runs, snapshots, start a backup or a check, pause / resume)
- `ffmpeg` (only when ffmpeg exists on host)

Special case:

- `requirelib("websocket")` is injected only in HTTP request context.

## filelib API

Load:

```javascript
requirelib("filelib");
```

A function that fails throws `FileLibError` (`PermissionDenied` for a path the
user may not read or write), so wrap calls that may fail in `try` / `catch`.
`fileExists` and `isDir` answer `false` for a path that does not exist.

### `filelib.writeFile(vpath, content)`
```javascript
filelib.writeFile("user:/notes.txt", "hello");
```

### `filelib.readFile(vpath)`
```javascript
var t = filelib.readFile("user:/notes.txt");
```

### `filelib.deleteFile(vpath)`
```javascript
filelib.deleteFile("user:/notes.txt");
```

### `filelib.walk(vpath, mode)`
`mode`: `all`, `file`, `folder`

```javascript
var allFiles = filelib.walk("user:/", "file");
```

### `filelib.glob(pattern, sortMode)`
`sortMode` supports default and user modes from FS sort settings.

```javascript
var list = filelib.glob("user:/Desktop/*.jpg", "default");
```

### `filelib.aglob(pattern, sortMode)`
`*` and `?` also work in folder names, and `**` stands for any number of folders,
also none. Hidden files and folders are left out. Cannot list the drives (`/`).

```javascript
//PNG files on the Desktop and in every folder below it
var list = filelib.aglob("user:/Desktop/**/*.png", "default");
//In the folders directly on the Desktop only
var oneLevel = filelib.aglob("user:/Desktop/*/*.png", "default");
```

### `filelib.readdir(vpath, sortMode, showHidden)`
Returns array of objects: `{Filename, Filepath, Ext, Filesize, Modtime, IsDir}`.
Hidden entries (names starting with `.`, such as the `.metadata` folders) are
left out unless `showHidden` is `true`.

```javascript
var entries = filelib.readdir("user:/Desktop", "default");
var everything = filelib.readdir("user:/Desktop", "default", true);
```

### `filelib.filesize(vpath)`
```javascript
var size = filelib.filesize("user:/movie.mp4");
```

### `filelib.fileExists(vpath)`
```javascript
if (filelib.fileExists("user:/a.txt")) sendOK();
```

### `filelib.isDir(vpath)`
```javascript
if (filelib.isDir("user:/Desktop")) sendOK();
```

### `filelib.mkdir(vpath)`
```javascript
filelib.mkdir("user:/newfolder");
```

### `filelib.md5(vpath)`
```javascript
var hash = filelib.md5("user:/a.txt");
```

### `filelib.sha256(vpath)`
SHA-256 of the file as lowercase hex, streamed on the server.

```javascript
var hash = filelib.sha256("user:/setup.iso");
```

### `filelib.mtime(vpath, parseToUnix)`
`parseToUnix=true` returns Unix timestamp; otherwise formatted string.

```javascript
var ts = filelib.mtime("user:/a.txt", true);
```

### `filelib.rootName(vpath)`
Returns storage root display name.

```javascript
var root = filelib.rootName("user:/Desktop/a.txt");
```

### `filelib.readBinaryFile(vpath, encoding)`
Returns the file's bytes as a string: `encoding` is `"hex"` (the default,
lowercase, two characters per byte) or `"base64"`. Throws `FileLibError` when
the file does not exist. The whole file is loaded into memory, so keep it to
small files.

```javascript
var hex = filelib.readBinaryFile("user:/icon.png");
var firstByte = parseInt(hex.substr(0, 2), 16);

//base64 goes straight into a data URL
var b64 = filelib.readBinaryFile("user:/icon.png", "base64");
sendResp("<img src='data:image/png;base64," + b64 + "'>");
```

### `filelib.writeBinaryFile(vpath, content, encoding)`
Decodes `content` and writes the bytes to the file, replacing it if it exists.
`encoding` is `"hex"` (the default; upper or lower case, even length) or
`"base64"` (a `data:` URL is accepted too). Returns `true`; throws
`FileLibError` when the content does not decode, the quota is full or the write
fails.

```javascript
filelib.writeBinaryFile("user:/magic.bin", "89504e470d0a1a0a");
filelib.writeBinaryFile("user:/pixel.gif", "R0lGODlhAQABAAAAACw=", "base64");

//Copy any file byte for byte
filelib.writeBinaryFile("user:/copy.png", filelib.readBinaryFile("user:/icon.png", "base64"), "base64");
```

### `filelib.copy(src, dest, overwrite)`
Copies a file, or a folder with everything in it, on the server: nothing passes
through the script. `dest` is the full path of the copy, on any drive; its
folder must exist. Something already at `dest` is an error unless `overwrite`
is `true`: then a file replaces a file and a folder is merged into a folder,
replacing the files of the same name. A file never replaces a folder or the
other way round. Needs read access to `src` and write access to `dest`; copies
onto the user's own drive count toward the storage quota.

```javascript
filelib.copy("user:/Photos", "user:/Backup/Photos");
filelib.copy("user:/a.txt", "user:/b.txt", true);
```

### `filelib.rename(src, dest, overwrite)`
Moves a file or folder to `dest`, the full path it gets. On one drive it is a
rename, however large the folder; across drives it is a copy, then `src` is
removed. Something already at `dest` is an error, except a file when
`overwrite` is `true`. The root of a drive cannot be moved. Needs write access
to both paths.

```javascript
filelib.rename("user:/draft.txt", "user:/Documents/final.txt");
```

### `filelib.readRange(vpath, offset, length, encoding)`
Reads `length` bytes from `offset` without loading the rest of the file. A
negative `offset` counts back from the end; a missing or negative `length`
reads to the end, and a range past the end is cut short. `encoding` is
`"text"` (the default), `"hex"` or `"base64"`. Text cut in the middle of a
character shows it as a replacement character, so read bytes as hex or base64
when that matters. At most 64 MiB per call.

```javascript
var magic = filelib.readRange("user:/movie.mp4", 4, 4);
var lastKB = filelib.readRange("user:/log.txt", -1024);
var pngHeader = filelib.readRange("user:/icon.png", 0, 8, "hex");
```

### `filelib.appendFile(vpath, content, encoding)`
Adds `content` to the end of a file, creating it when it is not there (its
folder must exist). `encoding` is `"text"` (the default), `"hex"` or
`"base64"`.

```javascript
filelib.appendFile("user:/log.txt", new Date().toISOString() + " started\n");
```

### `filelib.setMtime(vpath, unixSeconds)`
Sets the modification time of an existing file or folder, in seconds since
1970 (fractions allowed). Throws `FileLibError` when the path does not exist or
the drive cannot store times.

```javascript
filelib.setMtime("user:/a.txt", Date.now() / 1000);
```

## imagelib API

Load:

```javascript
requirelib("imagelib");
```

### `imagelib.getImageDimension(vpath)`
Returns `[width, height]`.

```javascript
var dim = imagelib.getImageDimension("user:/img.jpg");
```

### `imagelib.resizeImage(src, dest, width, height)`
```javascript
imagelib.resizeImage("user:/img.jpg", "user:/img_small.jpg", 800, 600);
```

### `imagelib.resizeImageBase64(src, width, height, format)`
Returns data URL string.

```javascript
var b64 = imagelib.resizeImageBase64("user:/img.jpg", 320, 240, "jpeg");
```

### `imagelib.cropImage(src, dest, x, y, width, height)`
```javascript
imagelib.cropImage("user:/img.jpg", "user:/crop.jpg", 10, 10, 200, 200);
```

### `imagelib.loadThumbString(vpath)`
Returns cached thumbnail base64 string.

```javascript
var thumb = imagelib.loadThumbString("user:/img.jpg");
```

### `imagelib.hasExif(vpath)`
Reads JPEG, TIFF based RAW and HEIC / HEIF (iPhone) photos.

```javascript
if (imagelib.hasExif("user:/img.jpg")) echo("has exif");
```

### `imagelib.getExif(vpath)`
Returns JSON string. JPEG, TIFF based RAW and HEIC / HEIF photos.

```javascript
var exif = JSON.parse(imagelib.getExif("user:/img.jpg"));
```

### `imagelib.rawToJPEG(src, dest)`
Turns a RAW photo (ARW, CR2, DNG, NEF, RAF, ORF) into a JPEG in full size.
It takes the JPEG the camera put into the file, which is not compressed again;
a DNG without a large one is developed. `dest` must end in `.jpg` or
`.jpeg`. Returns `true`, and throws `ImageLibError` when `src` is not a
supported RAW photo.

```javascript
imagelib.rawToJPEG("user:/Photo/DSC0001.arw", "user:/Photo/DSC0001.jpg");
```

### `imagelib.renderPreview(src, dest, maxWidth, maxHeight)`
Draws a photo upright and scaled down to fit `maxWidth` x `maxHeight`, keeping
its shape (0 leaves a side free; smaller photos are not enlarged). Reads JPEG,
PNG, WebP, GIF, HEIC / HEIF and RAW (its embedded JPEG) and applies the EXIF
orientation. `dest` is a `.jpg` or `.png` path (folders are created); pass `""`
to get a JPEG data URL instead of writing a file. Returns
`{width, height}` (plus `dataURL` when `dest` is `""`). Pictures over 120 MP
are refused.

```javascript
var p = imagelib.renderPreview("user:/Photo/a.heic", "user:/.appdata/photo/previews/a.jpg", 720, 1440);
var inline = imagelib.renderPreview("user:/Photo/b.jpg", "", 480, 480).dataURL;
```

## http API

Load:

```javascript
requirelib("http");
```

Only administrators may reach the local network. For other users every
connection is checked when it is made: a host that resolves only to loopback,
private, link local, carrier grade NAT or other special purpose addresses
(also behind a redirect, or written as IPv4-mapped or NAT64 IPv6) is refused
before anything is sent, and the call throws `PermissionDenied`. Their
requests also ignore the server's proxy settings.

### `http.request(options)`
Curl-like request giving full control over the method, headers and body. Returns
a response object `{ok, status, statusText, headers, body}` for a reply with any
status code (`ok` is true for 2xx; `body` is base64 when `responseType` is
`"base64"`). A request that gets no reply (bad options, DNS, refused, timeout)
throws `HTTPError`.

Supported `options`:

| Field | Description |
|-------|-------------|
| `url` | Target URL (required) |
| `method` | HTTP method, default `GET` (case-insensitive) |
| `headers` | Object of request headers to set, e.g. `{"Authorization":"Bearer x"}` |
| `body` | Raw text request body |
| `json` | Object sent as a JSON body (sets `Content-Type: application/json`) |
| `form` | Object sent as `application/x-www-form-urlencoded` |
| `bodyBase64` | Binary request body, base64 encoded (sets `application/octet-stream`) |
| `contentType` | Override the `Content-Type` header |
| `username` / `password` | HTTP basic auth credentials |
| `timeout` | Timeout in seconds (`0` / omitted = no timeout) |
| `followRedirect` | Follow 3xx redirects (default `true`) |
| `responseType` | `"text"` (default) or `"base64"` for binary responses |

Body precedence when several are supplied: `bodyBase64` > `form` > `json` > `body`.

```javascript
var resp = http.request({
    url: "https://example.com/api",
    method: "POST",
    headers: {"Authorization": "Bearer TOKEN"},
    json: {a: 1, b: 2}
});
if (resp.ok){
    console.log(resp.status, resp.body);
}
```

Convenience helpers built on `http.request` (all return the response object):
`http.put(url, body, headers, contentType)`,
`http.patch(url, body, headers, contentType)`,
`http.delete(url, headers)`,
`http.postForm(url, formObject, headers)` and
`http.postJSON(url, object, headers)`.

### `http.readPage(url, options)`
Reads a web page as text. HTML is turned into Markdown with its links, without
menus, forms and hidden parts, and the character set is worked out. Scripts of
the page do not run, so a page built in the browser may come out nearly empty.

| Option | Description |
|--------|-------------|
| `timeout` | Seconds for the whole reply (default 20, at most 120) |
| `maxBytes` | How much of the page is read (default 3 MB, at most 16 MB) |
| `local` | `true` lets an administrator's script reach the local network, which this function otherwise refuses for everyone |

Returns `{url, ok, status, contentType, title, description, format, text, size,
truncated}`: `url` is the address after redirects, `format` is `"markdown"`,
`"text"` (sent as it is, such as JSON) or `"binary"` (`text` is empty then) and
`truncated` tells that the page was longer than `maxBytes`. A request without a
reply throws `HTTPError`.
```javascript
var page = http.readPage("https://example.com");
if (page.ok) sendResp(page.title + "\n\n" + page.text);
```

### `http.get(url, headers)`
`headers` is optional. Returns the response body string; throws `HTTPError`
when the request gets no reply (bad URL, DNS, refused, timeout).
```javascript
var body = http.get("https://example.com");
var body2 = http.get("https://example.com", {"Authorization": "Bearer x"});
```

### `http.post(url, body, headers, contentType)`
`headers` and `contentType` are optional. Without them the body is sent as JSON
(backward compatible); with them the given headers / content type are used.
Returns the response body string.
```javascript
var body = http.post("https://example.com/api", JSON.stringify({a:1}));
```

### `http.head(url, headerKey)`
- Without `headerKey`: returns JSON string of all headers.
- With `headerKey`: returns JSON string of that header value.

```javascript
var headers = JSON.parse(http.head("https://example.com"));
```

### `http.getCode(url)`
Returns status code.

```javascript
var code = http.getCode("https://example.com");
```

### `http.download(url, destDirVpath, filenameOptional)`
Downloads into destination directory.

```javascript
http.download("https://example.com/a.zip", "user:/Downloads", "a.zip");
```

### `http.getb64(url)`
```javascript
var raw = http.getb64("https://example.com/logo.png");
```

### `http.redirect(targetUrl, statusCode)`
Default status code is `307` when omitted.

```javascript
http.redirect("https://example.com/new", 302);
```

## share API

Load:

```javascript
requirelib("share");
```

### `share.shareFile(vpath, timeoutSec)`
`timeoutSec=0` returns the file's existing share link (creating an "anyone with
the link" share if there is none). `timeoutSec>0` always creates a separate share
that expires after that many seconds; the expiry survives restarts and the share
is cleaned up by the nightly maintenance task.

```javascript
var uuid = share.shareFile("user:/report.pdf", 3600);
```

### `share.removeShare(shareUUID)`
```javascript
share.removeShare(uuid);
```

### `share.checkShareExists(shareUUID)`
`true` while the link works. A share that has expired no longer exists for this
function, `share.getFileShareUUID` and `share.checkSharePermission`.

```javascript
if (share.checkShareExists(uuid)) sendOK();
```

### `share.fileIsShared(vpath)`
```javascript
if (share.fileIsShared("user:/report.pdf")) sendOK();
```

### `share.getFileShareUUID(vpath)`
```javascript
var sid = share.getFileShareUUID("user:/report.pdf");
```

### `share.checkSharePermission(shareUUID)`
```javascript
var perm = share.checkSharePermission(uuid);
```

## appdata API (read-only web root access)

Load:

```javascript
requirelib("appdata");
```

### `appdata.readFile(relativePathFromWebRoot)`
```javascript
var conf = appdata.readFile("MyApp/config.json");
```

### `appdata.listDir(relativeDirFromWebRoot)`
Returns relative path array.

```javascript
var files = appdata.listDir("MyApp");
```

### `appdata.getModuleList()`
Returns parsed module list array.

```javascript
var mods = appdata.getModuleList();
```

## sysinfo API

Load:

```javascript
requirelib("sysinfo");
```

### `sysinfo.getCPUUsage()`
Returns CPU usage percent.

```javascript
var cpu = sysinfo.getCPUUsage();
```

### `sysinfo.getRAMUsage()`
Returns `{used, total, percent}`.

```javascript
var ram = sysinfo.getRAMUsage();
```

### `sysinfo.getNetworkUsage()`
Returns `{rxRate, txRate, rxTotal, txTotal}` in bytes / bytes per second.

```javascript
var net = sysinfo.getNetworkUsage();
```

### `sysinfo.getDiskInfo()`
Returns logical disk info array.

```javascript
var disks = sysinfo.getDiskInfo();
```

### `sysinfo.getHostInfo()`
Returns `{os, arch, platform, kernel, cpu, threads}` for every user: Go's names
of the operating system and architecture (`linux`, `arm64`), the system's own
name (`Debian 12.5`, `Microsoft Windows 10 Pro`, `macOS 14.5`), the kernel
version, the processor model and the logical processors. Empty strings where a
value is unknown. Read once, without starting programs.

```javascript
var h = sysinfo.getHostInfo();
echo(h.platform + " on " + h.cpu + " (" + h.threads + " threads)");
```

### `sysinfo.getSystemLoad()`
Returns `{uptime, cores, load, cpu}` for every user: seconds since the host
booted, logical processors, the 1, 5 and 15 minute load average (`null` on
Windows) and `cpu` as `{user, system, idle, iowait, other}` in percent of all
processors since the previous reading (`null` when unknown).

```javascript
var l = sysinfo.getSystemLoad();
echo("up " + Math.floor(l.uptime / 3600) + " h, " + l.cpu.idle.toFixed(1) + "% idle");
```

### `sysinfo.getProcesses()` (admin only)
Returns every process of the host: `{pid, ppid, name, user, command, state, cpu,
time, rss, vms, mem, threads, started}`. `cpu` is the percent of one processor
used since the previous reading, `time` the processor seconds used so far, `rss`
/ `vms` bytes, `mem` the resident memory in percent of the RAM, `started` unix
milliseconds and `state` one letter (`R S D Z T I L`, Linux only, else `""`).
Readings are shared by all callers; when the last one is older than 30 seconds
the call takes 0.4 s longer to measure. Other users get `PermissionDenied`.

```javascript
var busy = sysinfo.getProcesses().sort(function (a, b) { return b.cpu - a.cpu; }).slice(0, 5);
sendJSONResp(busy);
```

## ziplib API

Load:

```javascript
requirelib("ziplib");
```

Entry names come from whoever made the archive, so no extraction call writes
outside `destDir`. An entry with `..` in its path, or with a name the server
cannot create, is skipped, and links are never created (in a tar, a hard link
to a file extracted before it becomes a copy). Skipped entries are noted in the
system log; the rest are extracted as usual.

The `create...` calls and `addFileToZip` throw when two files would have the
same path inside the archive (one source given twice, two files of one name, or a
file named like a folder), and nothing is written. Two folders of one name are
merged as long as their files differ.

### `ziplib.extractZipFile(src, destDir)`
```javascript
ziplib.extractZipFile("user:/a.zip", "user:/out/");
```

### `ziplib.createZipFile(sourcesArrayOrString, outputZip)`
```javascript
ziplib.createZipFile(["user:/a.txt", "user:/b.txt"], "user:/bundle.zip");
```

### `ziplib.createTarFile(sourcesArrayOrString, outputTar)`
```javascript
ziplib.createTarFile(["user:/folder"], "user:/bundle.tar");
```

### `ziplib.extractTarFile(srcTar, destDir)`
```javascript
ziplib.extractTarFile("user:/bundle.tar", "user:/out/");
```

### `ziplib.createTarGzFile(sourcesArrayOrString, outputTarGz)`
```javascript
ziplib.createTarGzFile(["user:/folder"], "user:/bundle.tar.gz");
```

### `ziplib.extractTarGzFile(srcTarGz, destDir)`
```javascript
ziplib.extractTarGzFile("user:/bundle.tar.gz", "user:/out/");
```

### `ziplib.createGzFile(srcFile, outputGz)`
```javascript
ziplib.createGzFile("user:/a.log", "user:/a.log.gz");
```

### `ziplib.extractGzFile(srcGz, outputFile)`
```javascript
ziplib.extractGzFile("user:/a.log.gz", "user:/a.log");
```

### `ziplib.isValidZipFile(vpath)`
Checks whether archive format is recognizable.

```javascript
var ok = ziplib.isValidZipFile("user:/a.zip");
```

### `ziplib.listZipFileContents(zipPath)`
Returns JSON tree string.

```javascript
var tree = JSON.parse(ziplib.listZipFileContents("user:/a.zip"));
```

### `ziplib.listZipFileDir(zipPath, dirPathInZip)`
Returns immediate child names array.

```javascript
var items = ziplib.listZipFileDir("user:/a.zip", "docs");
```

### `ziplib.getFileFromZip(zipPath, filePathInZip)`
Extracts one file to `tmp:/` and returns that virtual path.

```javascript
var tmp = ziplib.getFileFromZip("user:/a.zip", "docs/readme.txt");
```

### `ziplib.getCompressFileType(vpath)`
Returns one of `zip`, `7z`, `rar`, `tar`, `tar.gz`, `gz`, `unknown`.

```javascript
var t = ziplib.getCompressFileType("user:/a.tgz");
```

### `ziplib.extractAnyFile(srcArchive, destDir)`
Auto-detects format and extracts.

```javascript
ziplib.extractAnyFile("user:/archive.any", "user:/out/");
```

### `ziplib.createAnyZipFile(sourcesArrayOrString, outputPath, format)`
`format`: `zip`, `tar`, `tar.gz` (`tgz`), `gz`.

```javascript
ziplib.createAnyZipFile(["user:/folder"], "user:/bundle.tar.gz", "tar.gz");
```

### `ziplib.extractPartialZip(archivePath, paths, destDir)`
Extracts selected files or folders of a zip, 7z or RAR archive. `paths` is an
array of paths inside the archive: a folder keeps its own name, a file lands
directly in `destDir`, and `[""]` extracts everything. Existing files are
overwritten.

```javascript
ziplib.extractPartialZip("user:/archive.zip", ["docs/", "readme.txt"], "user:/out/");
```

### `ziplib.getZipFileInfo(archivePath)`
Returns counts and sizes of a zip, 7z or RAR archive as a JSON string:
`{ fileCount, dirCount, totalUncompressedSize, totalCompressedSize }`.
`dirCount` counts the folder entries stored in the archive, which some archives
leave out. `totalCompressedSize` is 0 for 7z.

```javascript
var info = JSON.parse(ziplib.getZipFileInfo("user:/archive.zip"));
console.log(info.fileCount + " files");
```

### `ziplib.addFileToZip(zipPath, sourcePath)`
Adds a file or folder to an existing zip, which is rebuilt. A folder goes in
under its own name, without its empty folders. Throws, leaving the zip
unchanged, when the zip already has a file at one of the new paths.

```javascript
ziplib.addFileToZip("user:/bundle.zip", "user:/notes.txt");
```

### RAR support

RAR archives (versions 1.5 to 5, solid and multi-part) are read by the same
functions as zip: `listZipFileContents`, `listZipFileDir`, `getFileFromZip`,
`getZipFileInfo`, `extractPartialZip` and `extractAnyFile`. They can't be
created or added to, and password protected ones are not supported. Open a
multi-part archive through its first part. Links stored in the archive are
left out. `extractAnyFile` stops at a file that already exists, as it does
for zip.

```javascript
requirelib("ziplib");
var items = ziplib.listZipFileDir("user:/archive.rar", "");
ziplib.extractAnyFile("user:/archive.rar", "user:/out/");
```

### 7z support (extensions on ziplib)

The following functions are registered alongside the standard ziplib functions and
operate on `.7z` archives. Load `ziplib` with `requirelib("ziplib")` as normal.

### `ziplib.extract7zFile(src, destDir)` → bool
Extracts all files from a 7z archive to `destDir`.

```javascript
requirelib("ziplib");
ziplib.extract7zFile("user:/archive.7z", "user:/out/");
```

### `ziplib.list7zFileDir(src, dirPathIn7z)` → string[]
Lists immediate children of a directory inside a 7z archive.
Directories are returned with a trailing `/`.

```javascript
requirelib("ziplib");
var items = ziplib.list7zFileDir("user:/archive.7z", "docs");
```

### `ziplib.list7zFileContents(src)` → string (JSON tree)
Returns the full contents of a 7z archive as a JSON tree (same schema as
`listZipFileContents`).

```javascript
requirelib("ziplib");
var tree = JSON.parse(ziplib.list7zFileContents("user:/archive.7z"));
```

### `ziplib.getFileFrom7z(src, filePathIn7z)` → string (vpath)
Extracts a single file from a 7z archive to `tmp:/` and returns its virtual path.

```javascript
requirelib("ziplib");
var tmp = ziplib.getFileFrom7z("user:/archive.7z", "docs/readme.txt");
```

### `ziplib.extractPartial7z(src, paths, destDir)` → bool
Extracts selected files or folders from a 7z archive.
`paths` may be a JS array or a JSON string array.
For folder selections the parent prefix is stripped; for file selections the file
is placed flat in `destDir` (matching `extractPartialZip` semantics).

```javascript
requirelib("ziplib");
ziplib.extractPartial7z("user:/archive.7z", ["docs/", "README.md"], "user:/out/");
```

### `ziplib.get7zFileInfo(src)` → string (JSON)
Returns metadata about a 7z archive:
`{ fileCount, dirCount, totalUncompressedSize, totalCompressedSize }`.
`totalCompressedSize` is always `0` because 7z uses solid compression.

```javascript
requirelib("ziplib");
var info = JSON.parse(ziplib.get7zFileInfo("user:/archive.7z"));
console.log(info.fileCount + " files, " + info.totalUncompressedSize + " bytes");
```

## sqlite API

Load:

```javascript
requirelib("sqlite");
```

> **Platform note:** the sqlite library is not available on `linux/mipsle`,
> `windows/arm`, or `windows/386` builds (excluded at compile time).

`sqlite.open()` returns a connection object. All SQL operations go through that
object. Connections are automatically closed when the script exits — including
when it throws or calls `exit()` — so a handle can never be leaked; you may also
call `db.close()` explicitly to release it early.

**Concurrency.** Databases are opened in WAL mode with a 5 second busy timeout, so
readers never block the writer and simultaneous requests queue for the write lock
instead of failing. If you are writing many rows in a loop, wrap them in
[`db.transaction()`](#dbtransactionfn--any) — a batch of N separate `db.exec()`
calls costs N lock cycles and N fsyncs, while one transaction costs one of each.

### `sqlite.open(vpath)` → db
Opens (or creates) a SQLite database file at the given virtual path.
Throws a `SQLiteError` on failure. A user who may only read the drive gets a
read only connection, and cannot create a database there.

```javascript
requirelib("sqlite");
var db = sqlite.open("user:/.appdata/myapp/data.sqlite");
```

### `db.exec(sql, params)` → `{lastInsertId, rowsAffected}`
Executes a statement that does not return rows (INSERT, UPDATE, DELETE, CREATE …).
`params` is an optional JS array of bound values.

```javascript
db.exec("CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, body TEXT)");
db.exec("INSERT INTO notes (body) VALUES (?)", ["Hello world"]);
```

### `db.query(sql, params)` → object[]
Executes a SELECT and returns all matching rows as an array of plain objects.

```javascript
var rows = db.query("SELECT * FROM notes WHERE id > ?", [0]);
rows.forEach(function(r) { console.log(r.id, r.body); });
```

### `db.queryRow(sql, params)` → object | null
Like `db.query()` but returns only the first row, or `null` if no rows matched.

```javascript
var row = db.queryRow("SELECT * FROM notes WHERE id = ?", [1]);
if (row) sendJSONResp(row);
```

### `db.tables()` → string[]
Returns the names of all user-created tables in the database.

```javascript
var tables = db.tables();
sendJSONResp(tables);
```

### `db.schema(tableName)` → object[]
Returns column metadata for the table as an array of
`{ cid, name, type, notnull, dflt_value, pk }` objects (from `PRAGMA table_info`).

```javascript
var cols = db.schema("notes");
sendJSONResp(cols);
```

### `db.transaction(fn)` → any
Runs `fn` inside a single write transaction, committing when it returns and
rolling back if it throws. `fn` receives the connection object, and whatever it
returns becomes the return value of `db.transaction()`.

Use this whenever you write more than a couple of rows at once: it collapses N
lock/fsync cycles into one, and keeps the database available to other requests
for far longer.

```javascript
db.transaction(function(tx) {
    for (var i = 0; i < items.length; i++) {
        tx.exec("INSERT INTO notes (body) VALUES (?)", [items[i]]);
    }
});
```

The transaction opens with `BEGIN IMMEDIATE`, so the busy timeout applies to
acquiring the write lock rather than deadlocking partway through. Transactions
cannot be nested — calling `transaction()` inside `fn` throws.

### `db.close()` → bool
Closes the database connection and releases the handle.

```javascript
db.close();
```

### Full sqlite example

```javascript
requirelib("sqlite");

var db = sqlite.open("user:/.appdata/myapp/tasks.sqlite");
db.exec("CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, title TEXT, done INTEGER DEFAULT 0)");

// Insert
var res = db.exec("INSERT INTO tasks (title) VALUES (?)", ["Buy milk"]);
console.log("new id:", res.lastInsertId);

// Bulk insert — one transaction instead of one per row
db.transaction(function(tx) {
    var titles = ["Walk dog", "Pay rent", "Call mum"];
    for (var i = 0; i < titles.length; i++) {
        tx.exec("INSERT INTO tasks (title) VALUES (?)", [titles[i]]);
    }
});

// Query
var pending = db.query("SELECT * FROM tasks WHERE done = 0");
sendJSONResp(pending);

db.close();
```

## llm API

Load:

```javascript
requirelib("llm");
```

The `llm` library connects to the AI server (Ollama or another
OpenAI-compatible one, LM Studio, OpenAI or Anthropic) configured by an admin in **System Settings > AI Integration > AI Model**
(the settings tab and its `/system/aimodel/...` routes kept their original
"AI Model" name; only the requirelib identifier changed from `aimodel` to
`llm`). Per-model pricing and an optional token/cost quota are also defined
there. The wire-protocol logic (request building and
response parsing) lives in the standalone `mod/aiservers/llm` Go package.

### `llm.chat(prompt, options)` → string
Sends a single-turn text prompt and returns the assistant's reply.
`options` is an optional object (see Options below).

```javascript
requirelib("llm");
var reply = llm.chat("What is the capital of France?");
sendResp(reply);
```

With a system prompt and model override:

```javascript
requirelib("llm");
var reply = llm.chat("Summarise this in one sentence.", {
    system: "You are a concise summariser.",
    model:  "gpt-4o-mini"
});
sendResp(reply);
```

With the tools of MCP servers (see the `mcp` library). The model calls them on
its own until it can answer; a server named by its id has to be reachable:

```javascript
requirelib("llm");
var reply = llm.chat("Which of my tickets are open?", { mcp: true });
sendResp(reply);
```

Nobody watches the model while it works, and a text it reads may talk it into
using a tool. So only tools run that their server marks as read only
(`readOnlyHint`); the model is told that it may not use the others. Give
`approve` to decide yourself: a function that is called before every tool and
returns `true` to let it run, or `true` for all tools without a question. It
gets `{server, serverName, tool, title, readOnly, args}`; an error it throws
ends the chat.

```javascript
requirelib("llm");
var reply = llm.chat("Close the tickets that are done.", {
    mcp: "tickets",
    approve: function (call) { return call.readOnly || call.tool === "close_ticket"; }
});
sendResp(reply);
```

### `llm.chatWithFile(prompt, files, options)` → string
Like `llm.chat()` but attaches one or more virtual-path files to the message.
Images are sent as base64 vision parts; text files are inlined as labelled text.
`files` may be a single vpath string or an array.

```javascript
requirelib("llm");
var reply = llm.chatWithFile(
    "Describe what you see in this image.",
    "user:/Photos/holiday.jpg"
);
sendResp(reply);
```

### `llm.request(messages, options)` → object
Low-level call. Accepts the full OpenAI-style messages array and returns the
raw response object (including `usage` and `choices`).

```javascript
requirelib("llm");
var resp = llm.request([
    { role: "system",    content: "You are helpful." },
    { role: "user",      content: "Hi!" },
    { role: "assistant", content: "Hello! How can I help?" },
    { role: "user",      content: "Tell me a joke." }
]);
sendResp(resp.choices[0].message.content);
```

When the model exposes its chain-of-thought, `choices[0].message.reasoning_content`
carries that "thinking" text separately from the answer (`content`). It is
populated from DeepSeek's `reasoning_content`, OpenRouter's `reasoning`,
Anthropic `thinking` content blocks or OpenAI's reasoning summaries, and is an
empty string for models that do not return reasoning.

### `llm.streamRequest(messages, options, onDelta)` → object
Like `llm.request()` but streams the completion: `onDelta` is called for every
incremental chunk as the model produces it, and the fully assembled response
(same shape as `llm.request`, including `usage`) is returned when the stream
ends. Each delta is `{ content, reasoning }` — `content` is new answer text and
`reasoning` is new chain-of-thought text; either may be empty for a given chunk.

The callback runs on the script's own goroutine, so it is safe to relay chunks
straight to a browser over `websocket.send()`:

```javascript
requirelib("llm");
requirelib("websocket");
websocket.upgrade(300);

var resp = llm.streamRequest([{ role: "user", content: "Explain gravity" }], {}, function(d){
    if (d.reasoning != "") websocket.send(JSON.stringify({ type: "reasoning", content: d.reasoning }));
    if (d.content   != "") websocket.send(JSON.stringify({ type: "delta",     content: d.content }));
});
websocket.send(JSON.stringify({ type: "done", usage: resp.usage }));
```

Token usage is recorded against the metrics/quota board exactly as for a
non-streaming call.

Return `false` from the callback to stop the generation. The call then returns
what had arrived, with `finish_reason` `"cancelled"`. While the model writes a
tool call the delta also has `tool: { index, name, arguments }`, the next piece
of it.

### Tool calls and thinking levels

With the `tools` option the model may answer with `tool_calls` instead of (or
along with) text. Run them, add the reply and one `tool` message per call to the
conversation, and ask again:

```javascript
requirelib("llm");
var tools = [{ type: "function", function: {
    name: "add", description: "Add two numbers",
    parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] }
}}];
var messages = [{ role: "user", content: "What is 17 + 25? Use the tool." }];
var reply = llm.request(messages, { tools: tools, reasoning_effort: "low" }).choices[0].message;
while (reply.tool_calls) {
    messages.push(reply);
    for (var i = 0; i < reply.tool_calls.length; i++) {
        var call = reply.tool_calls[i];
        var args = JSON.parse(call.function.arguments);   // written by the model: may be invalid
        messages.push({ role: "tool", tool_call_id: call.id, content: String(args.a + args.b) });
    }
    reply = llm.request(messages, { tools: tools }).choices[0].message;
}
sendResp(reply.content);
```

Push the reply as it came: with Anthropic or OpenAI's Responses API its
`provider_content` holds the signed or encrypted thinking, which they want back
unchanged. Delete the field when you edit the conversation before it.

A thinking level the endpoint refuses is lowered or left out instead of failing;
`reasoning_ignored: true` in the response says that it was left out.

### `llm.usage()` → object
Returns accumulated token / cost metrics across all models.

```javascript
requirelib("llm");
var u = llm.usage();
sendJSONResp(u);
// { totalTokens, totalCost, totalRequests, perModel: { ... }, currency, ... }
```

### `llm.models()` → object
Returns the configured default model name and a list of models that have
pricing entries defined in System Settings.

```javascript
requirelib("llm");
var m = llm.models();
sendJSONResp(m);
// { default: "gpt-4o", models: ["gpt-4o", "gpt-4o-mini", ...] }
```

### `llm.listModels()` → object
Queries the live endpoint for available models (does not consume tokens).

```javascript
requirelib("llm");
var m = llm.listModels();
sendJSONResp(m.models);
```

### `llm.contextSize(model)` → object
Asks the AI server how many tokens a model can take in (does not consume
tokens). Without a model it is about the default one.

```javascript
requirelib("llm");
var size = llm.contextSize("claude-opus-5-6");
sendJSONResp(size);
// { tokens: 1000000, inUse: true }
```

- `tokens` is `0` when the server does not say: OpenAI does not, while
  Anthropic, LM Studio, Ollama, OpenRouter, vLLM, llama.cpp, Groq and Mistral do.
- `inUse` is `false` when this is only the size the model was made for. A server
  that runs models itself often loads them with less, which it can tell once the
  model is loaded, so ask again after the first answer.
- `error` holds the reason when the server could not be asked.

### `llm.fileParts(files)` → object[]
Converts virtual-path file(s) into OpenAI-style content parts that can be
embedded in a `messages` array for `llm.request()`.
Images become `image_url` data-URI parts; text files become `text` parts.

```javascript
requirelib("llm");
var parts = llm.fileParts(["user:/report.txt"]);
var resp  = llm.request([
    { role: "user", content: parts }
]);
sendResp(resp.choices[0].message.content);
```

### Options object

All functions that accept `options` support the following fields (all optional):

| Field | Type | Description |
|-------|------|-------------|
| `model` | string | Override the configured default model |
| `system` | string | System prompt (prepended as a `system` role message) |
| `endpoint` | string | Override the global endpoint URL |
| `apikey` | string | Override the global API key |
| `apiFormat` | string | Kind of server, see below. Left out, the configured one is used |
| `temperature` | number | Sampling temperature |
| `max_tokens` | number | Maximum tokens to generate |
| `tools` | object[] | Tools the model may call, in the OpenAI format `{type: "function", function: {name, description, parameters}}`, for every kind of server |
| `tool_choice` | string | `"auto"` (default), `"none"` or `"required"` |
| `reasoning_effort` | string | How much a thinking model thinks: `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"` or `"max"`; the model's default when left out |
| `tick_ms` | number | `llm.streamRequest` only: also call `onDelta` with an empty delta this often (50 ms or more), so a script can stop a model that has not answered yet |
| `mcp` | boolean, string or string[] | `llm.chat` and `llm.chatWithFile` only: MCP servers whose tools the model may use while it answers. `true` for those the user switched on, or ids from `mcp.servers()` |
| `max_steps` | number | With `mcp`: how often the model may use tools before it has to answer (default 10, at most 50) |
| `approve` | function or `true` | With `mcp`: which tools may run, see `llm.chat`. Left out, only those their server marks as read only |

Kinds of servers (`apiFormat`):

| Value | Server |
|-------|--------|
| `"openai"` | Anything that speaks OpenAI's Chat Completions: Ollama, llama.cpp, vLLM, OpenRouter and others (default) |
| `"lmstudio"` | LM Studio, `http://localhost:1234/v1`. Lists only models that can chat, the loaded ones first |
| `"openai-responses"` | OpenAI itself (GPT and Codex models) through its Responses API, `https://api.openai.com/v1`, with an API key. Replies are not stored there |
| `"anthropic"` | Anthropic (Claude), `https://api.anthropic.com` |

Messages, tools and replies look the same for all of them.

## mcp API

Load:

```javascript
requirelib("mcp");
```

The MCP (Model Context Protocol) servers of the user, whose tools an AI model
or a script can call. There are two kinds: global servers, which an
administrator adds for everybody, and private ones, which a user adds for
themselves. Both are set up in **System Settings > AI Integration > MCP
Servers**, as that needs addresses and keys; a script never sees either.

Every call acts as the user running the script. A failure throws `MCPError`;
scripts without a user, such as `init.agi`, cannot use the library.

To let a model use the tools with one call, use the `mcp` option of
`llm.chat`. The functions here are for scripts that show or pick
the servers, or run the conversation with the model themselves.

### `mcp.servers()` → array

The servers the user can use: `id`, `name`, `description`, `scope` (`"global"`
or `"private"`) and `enabled`, which is what the user switched on. A script
may still use a server that is switched off when the user picks it there.

```javascript
requirelib("mcp");
var on = mcp.servers().filter(function (s) { return s.enabled; });
sendJSONResp(on);
```

### `mcp.enable(id)` / `mcp.disable(id)` → `true`

Switches a server on or off for the user, as the switch in System Settings
does. It changes nothing for other users.

### `mcp.tools(id)` → array

The tools of one server: `name`, `title`, `description`, `inputSchema` (JSON
Schema of the arguments) and `annotations`. All of it is written by the
server, so do not take a hint like `readOnlyHint` for a promise.

### `mcp.call(id, tool, args, options, onTick)` → object

Runs a tool and waits for the result:

| Field | Type | Description |
|-------|------|-------------|
| `ok` | boolean | `false` when the tool reports an error, which is then in `text` |
| `text` | string | The result in words: its texts, and a note for each picture or file |
| `content` | object[] | The parts as the server sent them: `{type: "text", text}`, `{type: "image", mimeType, data}` (base64) and others |
| `structured` | any | The result as data, when the tool gives one, else `null` |
| `stopped` | boolean | `true` when `onTick` ended the call |

Options: `timeout` in seconds (default 120, at most 3600), `data: false` to
leave out the pictures and files, and `tick_ms`, how often `onTick` runs
(default 500). `onTick({progress, total, message, ms})` gets the progress the
server reports and the time that passed; it ends the call by returning `false`.

```javascript
requirelib("mcp");
var r = mcp.call("docs", "search", { query: "backup" }, { timeout: 60 });
sendResp(r.ok ? r.text : "It did not work: " + r.text);
```

### `mcp.toolset(ids)` → object

The tools of several servers in one list, ready for `llm.request`. `ids` is an
id or a list of them; without it, the servers the user switched on.

| Field | Type | Description |
|-------|------|-------------|
| `definitions` | object[] | The tools for the `tools` option of `llm.request`. The names are unique, `<server id>__<tool>` |
| `tools` | object | What is behind each of these names: `{server, serverName, tool, title}` |
| `failed` | object[] | Servers that did not answer: `{server, name, code, error}`. They do not keep the others from being used |
| `hints` | object[] | What servers say about how to use them: `{server, name, instructions}` |

```javascript
requirelib("llm");
requirelib("mcp");
var set = mcp.toolset();
var messages = [{ role: "user", content: "What is new in the docs?" }];
for (var step = 0; step < 10; step++) {
    var reply = llm.request(messages, { tools: set.definitions }).choices[0].message;
    if (!reply.tool_calls) break;
    messages.push(reply);
    reply.tool_calls.forEach(function (call) {
        var it = set.tools[call.function.name];
        var r = mcp.call(it.server, it.tool, JSON.parse(call.function.arguments || "{}"));
        messages.push({ role: "tool", tool_call_id: call.id, content: r.text });
    });
}
sendResp(reply.content);
```

## cnn API

Load:

```javascript
requirelib("cnn");
```

The `cnn` library connects to an external **cnnaio** vision-inference server
configured by an admin in **System Settings > AI Integration > CNN
Inference** (endpoint, optional bearer token, request timeout). Every
function reads its input image from a virtual file path (the calling user
must have read access); the returned object is the server's own response
envelope (`object`, `model`, `created`, `image`, `timing_ms`, `data`, ...),
so it matches the cnnaio API documentation field-for-field.

### `cnn.classify(file, options)` → object
Image classification (default model `mobilenet-v2`).

```javascript
requirelib("cnn");
var r = cnn.classify("user:/Photos/cat.jpg", { top_k: 3 });
sendJSONResp(r.data); // [{ label, index, score }, ...]
```

### `cnn.detect(file, options)` → object
Object detection (default model `yolo11n`).

```javascript
requirelib("cnn");
var r = cnn.detect("user:/Photos/street.jpg", { score_threshold: 0.3, render: true });
sendJSONResp(r.data);              // [{ label, class_id, score, box:{x1,y1,x2,y2} }, ...]
// r.rendered_image is a data URI PNG when render:true was set
```

### `cnn.segment(file, options)` → object
Instance segmentation (`yolo11n-seg`). Each item carries a per-instance,
box-cropped mask (`mask.data` is a base64 PNG).

### `cnn.pose(file, options)` → object
Pose estimation (`yolo11n-pose`), 17 COCO keypoints per detected person.

### `cnn.oriented(file, options)` → object
Oriented/rotated-box detection (`yolo11n-obb`), intended for aerial/top-down imagery.

### `cnn.faceDetect(file, options)` → object
Face detection (default model `ultraface-rfb-320`).

### `cnn.faceLandmarks(file, options)` → object
98-point facial landmarks (`pfld`). Set `options.cropped = true` to treat the
whole input image as one face crop instead of detecting faces first.

### `cnn.faceEmbedding(file, options)` → object
L2-normalized 128-d face embedding vector(s) (`mbv2facenet`).

### `cnn.faceAttributes(file, options)` → object
Gender attributes per face (`gender-mbv2-0.35`). Calls the server's
`/v1/faces/gender` route (the upstream API doc names this endpoint
`/v1/faces/attributes`, but the deployed server registers it as `gender`;
the response `object` field reads `"face.gender"`).

### `cnn.faceCompare(fileA, fileB, options)` → object
Compares two face photos/crops and returns their cosine similarity. Does not
support `options.async` (the server has no async variant for this endpoint).

```javascript
requirelib("cnn");
var r = cnn.faceCompare("user:/a.jpg", "user:/b.jpg", { threshold: 0.5 });
sendResp(r.similarity + " - " + (r.same ? "same person" : "different"));
```

### `cnn.analyze(file, tasks, options)` → object
Runs several tasks over one image in a single round trip. `tasks` is an
array (`"classify"`, `"detect"`, `"segment"`, `"pose"`, `"oriented"`,
`"faces"`, `"landmarks"`, `"attributes"`); `options` carries an optional
top-level `render`/`async` plus per-task parameter blocks keyed by task name.

```javascript
requirelib("cnn");
var r = cnn.analyze("user:/group.jpg", ["detect", "faces"], {
    render: true,
    detect: { score_threshold: 0.3 }
});
sendJSONResp(r.results.detect.data);
document_rendered = r.rendered_image; // data URI PNG
```

### `cnn.job(id)` → object
Polls an async job (see Async below). Returns
`{ id, object, status, created, result, error }` where `status` is one of
`"queued"`, `"running"`, `"succeeded"` or `"failed"`.

### `cnn.models()` → object
Live model registry from the configured server: `{ object, data: [{ id, object, task, classes, input }, ...] }`.

### `cnn.health()` → object
Live server health: `{ status, version, models_loaded, sessions, uptime_s }`.

### Async jobs

Every single-image function (`classify`, `detect`, `segment`, `pose`,
`oriented`, `faceDetect`, `faceLandmarks`, `faceEmbedding`,
`faceAttributes`, `analyze`) accepts `options.async = true`. When set, the
function returns immediately with a job object instead of blocking:

```javascript
requirelib("cnn");
var job = cnn.detect("user:/big.jpg", { async: true });
while (job.status === "queued" || job.status === "running") {
    delay(500);
    job = cnn.job(job.id);
}
sendJSONResp(job.status === "succeeded" ? job.result : job.error);
```

### Options object

All single-image functions accept the same `options` fields, using the
server's own field names so they match the cnnaio API documentation
directly (all optional):

| Field | Type | Description |
|-------|------|-------------|
| `model` | string | Override the server's default model for this task |
| `score_threshold` | number | Minimum confidence to keep (detect/seg/pose/oriented/faces) |
| `nms_threshold` | number | IoU suppression threshold (detect/seg/pose/oriented/faces) |
| `top_k` | number | Number of ranked results (classification) |
| `max_results` | number | Cap on returned items |
| `render` | bool | Also return an annotated PNG in `rendered_image` |
| `cropped` | bool | Treat the whole input image as one face crop (face endpoints) |
| `async` | bool | Submit as an async job instead of blocking (see Async jobs) |

`cnn.faceCompare` uses its own options shape instead: `model`, `threshold`,
`a_cropped`, `b_cropped`.

## ocr API

Load:

```javascript
requirelib("ocr");
```

The `ocr` library reads the text in pictures. The engine is Tesseract
compiled to WebAssembly and run inside ArozOS (`mod/ocr`), so nothing has
to be installed on the host and it works on every platform ArozOS builds
for. English (`eng`), Traditional Chinese (`chi_tra`), Japanese (`jpn`) and
German (`deu`) ship with ArozOS; an administrator adds others in **System
Settings > AI Integration > Text Recognition** (downloaded from
tessdata_fast or uploaded as a `.traineddata` file). The library is missing
(`requirelib` returns `false`) only when the host started without the
engine.

Reading takes a moment: about half a second to a few seconds per picture,
more with each language added. The server reads one picture at a time (two
on machines with 8 or more CPUs) and queues the rest, so read in the
background or a few pictures per request, as the Photo app does.

### `ocr.recognize(file, options)` → object
Reads the text in a picture: JPEG, PNG, GIF, BMP, TIFF, WebP, HEIC, or the
embedded preview of a camera RAW file, up to 80 MB and 120 megapixels
(the same loader as `imagelib.renderPreview`). `file` is a virtual path the
user may read; a path relative to the script is accepted. The picture is
turned upright by its EXIF orientation, made gray, scaled (see `maxSide`,
small pictures are enlarged) and smoothed when it is noisy, as photos
taken in dim light are.

Options (all optional):

| Option | Default | Meaning |
|---|---|---|
| `languages` | `"eng"` | Languages in the picture: `"eng+chi_tra"` or `["eng", "chi_tra"]`, at most 6. Each must be installed. |
| `mode` | `"auto"` | Page layout: `auto` (columns and blocks in reading order), `sparse` (as much text as possible in no order: busy photos), `column`, `block`, `line`, `word` |
| `minConfidence` | `0` | Words read with less confidence (0-100) are left out. 60 keeps most real words and drops most noise. |
| `maxSide` | `2400` | The longer side is scaled down to this many pixels |
| `timeout` | `120` | Seconds; at most 600. When it runs out, the text read so far is returned with `partial: true`. |
| `lines` | `true` | `false` leaves out `lines` (smaller result when only the text is wanted) |

Returns:

```javascript
{
    text: "PLATFORM 9\nExit to Harbour Road",  // lines joined with \n, blocks with a blank line
    confidence: 96.4,        // mean word confidence, 0-100 (0 when nothing was read)
    lines: [{ text, confidence, block, box: {x, y, w, h},
              words: [{ text, confidence, box: {x, y, w, h} }] }],
    width: 2400, height: 1600,   // the picture, upright; boxes are in these pixels
    languages: ["eng"],
    partial: false,
    duration: 1098           // milliseconds
}
```

Chinese and Japanese lines keep no spaces between characters. A picture
without text returns `text: ""`, not an error.

Throws `OCRError` when the picture cannot be opened (`cannot open picture
<vpath>: ...`), an option is wrong, a language is not installed or the
reading fails; `PermissionDenied` when the user may not read the file.

```javascript
requirelib("ocr");
try {
    var r = ocr.recognize("user:/Photo/receipt.jpg", { languages: "eng+chi_tra", minConfidence: 60, lines: false });
    sendJSONResp({ text: r.text });
} catch (e) {
    sendJSONResp({ error: e.message });
}
```

### `ocr.languages()` → array
The languages that can be used now: `[{ code, name, builtin, added,
installed, size }]`, `name` in English, `added` when an administrator
downloaded or uploaded it (an added model replaces a built-in one of the
same code), `size` in bytes.

### `ocr.hasLanguage(code)` → boolean
`true` when `code` can be used now. Check before reading with a language a
user chose earlier: an administrator may have removed it since.

### `ocr.version`
The Tesseract version of the engine, e.g. `"5.5.5"`.

## office API

The ArozOS Office suite's documents (`src/web/Office/`) and converters
between its webapps and common office file formats. Backed by `mod/office`
(pure Go, no external dependencies), one package per format: `docx`, `xlsx`
and `pptx` (OOXML import and export), `odf` (OpenDocument), `pdf`, and the
import-only `doc`, `xls` and `ppt` for the Office 97-2003 binary formats.

Docs, Sheets and Slides keep their documents in `.docx` / `.xlsx` / `.pptx`:
the OOXML every office application reads, with the editor's own envelope
(`{type:"arozos/office", app, version, meta, body}`) embedded in the package
so the suite reopens exactly what it saved. `saveDocument` / `loadDocument`
are that open and save; the other functions convert a bare body.

Load:

```javascript
requirelib("office");
```

### `office.saveDocument(envelopeJson, destVpath)`
Write an editor envelope as the Office file `destVpath`'s extension names
(`.docx` for a `document`, `.xlsx` for a `spreadsheet`, `.pptx` for a
`presentation` - any other pairing throws). The body is rendered to OOXML
and the envelope is embedded in the package with a fingerprint of every
OOXML part. `media?file=` links in the body (pictures, video, audio) are
read server side with the calling user's read permission, once each, and a
picture that is also an OOXML part is stored once. Returns `true`.

```javascript
requirelib("office");
if (office.saveDocument(content, "user:/Documents/report.docx")){
    sendResp("OK");
}
```

### `office.loadDocument(srcVpath, workdirBase)`
Open a `.docx` / `.xlsx` / `.pptx` as an editor envelope **JSON string**.
When the file carries a current embedded envelope - the suite wrote it and
nothing has changed it since - that is returned as saved; otherwise (a file
from Word, Excel or PowerPoint, or one they have re-saved) the OOXML is
imported and wrapped in a fresh envelope. The Office 97-2003 files of the
same kind (`.doc` / `.dot`, `.xls` / `.xlt`, `.ppt` / `.pot` / `.pps`) open
here too: they are converted to OOXML first and then imported the same way.
A legacy file is recognised by its content, so one that belongs to another
app (a workbook named `.doc`) throws instead of opening as the wrong kind.
Either way the document's media
is written into `<workdirBase>/<doc-hash>/` and referenced by `media?file=`
links, so the JSON stays small (the Office webapps use one folder per editor
window, `tmp:/.appdata/Office/cache/<window>`, deleted when the window closes -
see `office.releaseWorkdir`). A picture already in that folder is not written
again.

`office.saveDocument` refuses to save (a `MediaExpired` error) when a picture
the document links under the Office working folders can no longer be read -
the nightly tmp sweep removed it - rather than write the file without it.

```javascript
requirelib("office");
var envelope = office.loadDocument("user:/Documents/deck.pptx", "tmp:/.appdata/Office/cache/k3x9a2f0");
sendJSONResp('{"envelope":' + envelope + '}');
```

### `office.readPayload(vpath)`
Return the text of a request payload the front end uploaded as a file
instead of posting it (`OfficeApp.agirunLarge`), gunzipped when it is gzip
(capped at 512 MB once inflated). The caller deletes the file afterwards.

```javascript
var body = office.readPayload(dataFile);
filelib.deleteFile(dataFile);
```

### `office.touchWorkdir(vpath, ...)`
Refresh the modification time of each folder, everything in it and every
folder above it up to the root of its storage, so the nightly tmp sweep (which
removes whatever has not changed for a day, `-tmp_time`) leaves an open editor
window's working copies alone. Only folders inside the Office working folders
are accepted (`tmp:/.appdata/Office/cache|uploads|tmp/...`); anything else
throws `PermissionDenied`. A folder that does not exist is skipped.

```javascript
requirelib("office");
office.touchWorkdir("tmp:/.appdata/Office/cache/k3x9a2f0", "tmp:/.appdata/Office/uploads/k3x9a2f0");
```

### `office.releaseWorkdir(vpath [, olderThanSeconds])`
Delete an editor window's working folder with everything in it (the window
closed). With an age, delete instead only the entries of the folder whose
newest file is older than that - a sweep of leftovers, which may also be
given one of the working roots themselves (`tmp:/.appdata/Office/cache`, or
the `user:/.appdata/Office/cache|uploads|tmp` folders earlier versions used).
Same folder restriction as `touchWorkdir`.

```javascript
requirelib("office");
office.releaseWorkdir("tmp:/.appdata/Office/cache/k3x9a2f0");      // the window closed
office.releaseWorkdir("tmp:/.appdata/Office/cache", 24 * 60 * 60); // leftovers a day old
```

### `office.pptxToPresentation(srcVpath)`
Parse a PowerPoint `.pptx` file into the Slides document body schema (see
`src/web/Office/common/CONTRACT.md`). Returns the body as a **JSON string**,
or throws on failure. Embedded pictures are inlined as `data:` URLs; text
boxes, preset shapes, connector lines and tables map to their Slides object
types. Unsupported content (video, native charts, SmartArt) is skipped.

```javascript
requirelib("office");
var bodyJson = office.pptxToPresentation("user:/Desktop/deck.pptx");
sendJSONResp('{"body":' + bodyJson + '}');
```

### `office.presentationToPptx(bodyJson, destVpath)`
Build a `.pptx` from a serialized Slides body JSON string and write it to
`destVpath`. Pictures may be `data:` URLs or `media?file=` links (read with
the caller's permission); chart objects should carry a PNG in `props.png`.
Slide transitions and click links (`props.link`) are written as PowerPoint's
own. Video/audio objects are
**not embedded**: each renders as a poster picture (the captured frame in
`props.png`, or a generated placeholder) and the media files themselves
are packed into a sidecar zip written next to the pptx as
`<dest basename>.zip`. Returns `true` on success, or the sidecar zip's
vpath (a string, also truthy) when one was written.

```javascript
requirelib("office");
var r = office.presentationToPptx(data, "user:/Desktop/out.pptx");
if (r){
    // r === "user:/Desktop/out.zip" when the deck had video/audio
    sendResp("OK");
}
```

### `office.xlsxToWorkbook(srcVpath)`
Parse an Excel `.xlsx` file into the Sheets document body schema. Returns
the body as a **JSON string**, or throws on failure. Handles values,
formulas (recalculated by the webapp), shared/inline strings, cell styles,
number formats, column widths / row heights, merged cells, frozen panes,
charts, notes, conditional formats (the rule types the editor has), tab
colours and the filter range. Pivot tables are skipped. A legacy binary
`.xls` is refused here; read it with `office.xlsToWorkbook`.

```javascript
requirelib("office");
var bodyJson = office.xlsxToWorkbook("user:/Desktop/report.xlsx");
sendJSONResp('{"body":' + bodyJson + '}');
```

### `office.workbookToXlsx(bodyJson, destVpath)`
Build a `.xlsx` from a serialized Sheets body JSON string and write it to
`destVpath`. Returns `true` on success. Formulas are written natively so
Excel recalculates them; charts, notes, conditional formats, tab colours
and the filter range are written as Excel's own.

```javascript
requirelib("office");
if (office.workbookToXlsx(data, "user:/Desktop/out.xlsx")){
    sendResp("OK");
}
```

### `office.docxToDocument(srcVpath)`
Parse a Word `.docx` file into the Docs document body schema. Returns the
body as a **JSON string**, or throws on failure. Handles paragraphs,
heading/title styles, alignment, inline formatting (bold/italic/underline/
strikethrough, color, size), hyperlinks, lists, tables, embedded images
(inlined as `data:` URLs), header/footer text, footnotes, page geometry,
comments (`body.comments`) and tracked changes (as the editor's suggestion
marks). Text boxes are ignored. A legacy binary `.doc` is refused here;
read it with `office.docToDocument`.

```javascript
requirelib("office");
var bodyJson = office.docxToDocument("user:/Desktop/report.docx");
sendJSONResp('{"body":' + bodyJson + '}');
```

### `office.documentToDocx(bodyJson, destVpath)`
Build a `.docx` from a serialized Docs body JSON string and write it to
`destVpath`. Returns `true` on success. Pictures may be `data:` URLs or
`media?file=` links (read with the caller's permission); an image's
`data-export-src` is preferred over its `src`. Comments and suggestion marks
become Word comments and tracked changes.

```javascript
requirelib("office");
if (office.documentToDocx(data, "user:/Desktop/out.docx")){
    sendResp("OK");
}
```

### `office.packToFile(envelopeJson, destVpath)`
Write an editor envelope as a session snapshot: a **zip** of `document.json`
plus deduplicated binary `assets/`. Media data URLs and `media?file=` links
inside the envelope become assets, so the snapshot holds the document by
itself. The Office suite writes its "Restore from previous session"
snapshots with it. Returns `true` on success.

### `office.unpackToWorkdir(srcVpath, workdirBase)`
Read a snapshot written by `packToFile` and return its envelope **JSON
string** with the assets extracted into `<workdirBase>/<doc-hash>/` and
referenced by `media?file=` links instead of inline base64.

```javascript
requirelib("office");
var envelope = office.unpackToWorkdir("user:/.appdata/Office/session/presentation.osession", "user:/.appdata/Office/cache");
sendJSONResp('{"envelope":' + envelope + '}');
```

### `office.odtToDocument(srcVpath)`
Read an OpenDocument Text file (`.odt`) and return the Docs body schema as
a **JSON string** (headings, inline formatting, links, lists, tables with
column widths and cell shading, embedded pictures as `data:` URLs, page
geometry, header/footer and page breaks).

### `office.documentToOdt(jsonStr, destVpath)`
Build an `.odt` from a serialized Docs body JSON and write it to
`destVpath`. Covers the same subset as the docx exporter (review markup
excepted). Pictures may be `data:` URLs or `media?file=` links. Returns
`true` on success.

### `office.odsToWorkbook(srcVpath)`
Read an OpenDocument Spreadsheet (`.ods`) and return the Sheets body
schema as a **JSON string**. Formulas are translated from the ODF
`of:=SUM([.A1:.B2])` syntax back to plain `=SUM(A1:B2)` references; cell
styles, column widths, row heights, merges and cell notes
(`office:annotation`) are kept.

### `office.workbookToOds(jsonStr, destVpath)`
Build an `.ods` from a serialized Sheets body JSON and write it to
`destVpath` (formulas rewritten to the ODF syntax so LibreOffice
recalculates them). Returns `true` on success.

### `office.odpToPresentation(srcVpath)`
Read an OpenDocument Presentation (`.odp`) and return the Slides body
schema as a **JSON string**, scaled into the 960x540 editor space (text
boxes, images, basic shapes, lines, tables, slide backgrounds and speaker
notes).

### `office.presentationToOdp(jsonStr, destVpath)`
Build an `.odp` from a serialized Slides body JSON and write it to
`destVpath`. Charts export through their client-side PNG raster
(`props.png`), like the pptx exporter; video/audio objects are skipped.
Returns `true` on success.

```javascript
requirelib("office");
var bodyJson = office.odsToWorkbook("user:/Documents/report.ods");
sendJSONResp('{"body":' + bodyJson + '}');
```

### Office 97-2003 files (`.doc`, `.xls`, `.ppt`)
The legacy binary formats are **import only**: `mod/office/doc`, `xls` and
`ppt` convert a Word, Excel or PowerPoint 97-2003 file (an OLE2 compound
file) into the matching OOXML package, so a legacy file reads exactly as
the `.docx` / `.xlsx` / `.pptx` Office would save from it. The suite never
writes these formats; save the result as the app's own format. Encrypted
(password protected) files and the pre-97 formats (Word 6/95, PowerPoint
95) are refused; Excel 5/95 workbooks open with their values and styles.

What carries over:

- **Word**: paragraphs and runs with their direct and style formatting,
  the style sheet, fonts, lists and numbering, tables (widths, merges,
  borders, shading), sections and page geometry, headers and footers,
  footnotes and endnotes, comments, tracked changes, bookmarks, fields
  (hyperlinks, page numbers, TOC), symbols, inline and floating pictures
  (WMF / EMF / PNG / JPEG / DIB / TIFF) and the text of text boxes (as
  paragraphs after the one the box is anchored to). Drawn shapes without
  a picture, OLE objects (beyond their preview picture) and macros are
  not converted.
- **Excel**: every sheet's values, formulas (decompiled from the binary
  token form, shared and array formulas included), cell styles, number
  formats, the exact cell and font colours, merges, column widths, row
  heights, hidden rows and columns, frozen panes, hyperlinks (as
  `HYPERLINK` formulas), notes, tab colours and defined names. Charts,
  pictures, conditional formats, data validation and VBA are not
  converted.
- **PowerPoint**: slides, masters (background, decoration, colour scheme,
  text styles), placeholders and text boxes with their paragraph and
  character formatting and bullets, autoshapes (fills including gradients
  and pictures, outlines, arrowheads, rotation, flips), freeforms, lines
  and connectors, groups, cropped pictures, tables (as grouped cells),
  speaker notes, hyperlinks, slide number fields and slide transitions.
  Animations, sounds and movies are not converted.

### `office.docToDocument(srcVpath)`
Read a Word 97-2003 `.doc` (or `.dot`) and return the Docs body schema as
a **JSON string** - the body a `.docx` of the same document gives.

### `office.xlsToWorkbook(srcVpath)`
Read an Excel 97-2003 `.xls` (or `.xlt`) and return the Sheets body schema
as a **JSON string**.

### `office.pptToPresentation(srcVpath)`
Read a PowerPoint 97-2003 `.ppt` (or `.pot` / `.pps`) and return the
Slides body schema as a **JSON string**.

### `office.convertLegacy(srcVpath, destVpath)`
Convert a `.doc` / `.xls` / `.ppt` into a real `.docx` / `.xlsx` / `.pptx`
file at `destVpath` (no envelope is embedded: the result is a plain Office
file). The kind is taken from the source's content, and `destVpath` must
carry the matching extension (throws otherwise). Needs read access to the
source and write access to the destination. Returns `true` on success.

```javascript
requirelib("office");
if (office.convertLegacy("user:/Documents/old report.doc", "user:/Documents/old report.docx")){
    sendResp("OK");
}
var bodyJson = office.xlsToWorkbook("user:/Documents/budget.xls");
```

### `office.documentToPdf(jsonStr, destVpath)`
Build a **PDF with real, selectable text** (not a page raster) from a
serialized Docs body JSON and write it to `destVpath`. Renders the same
HTML subset as the docx exporter: headings/paragraph styles, inline
bold/italic/underline/color/size/highlight, clickable links, lists, tables with
column widths, cell shading and cell content (block text, lists and
images inside cells), inline data-URL images, explicit page
breaks, page size/orientation/margins, and header/footer text with
optional page numbers. The headings (`h1`-`h6`, not the Title paragraph)
become the PDF's outline (bookmarks), nested by level. Core PDF fonts are
Latin-1; characters outside that range are transliterated in the text
(outline titles keep them). Returns `true` on success.

### `office.workbookPrintToPdf(printJson, destVpath)`
Build a real-text PDF from a Sheets **print model** (not the raw
workbook JSON): `{"sheets":[{"name","colW":[px],"rowH":[px],"rows":
[[{"t","b","i","u","fc","bg","al"}]]}]}` — formatted display strings
plus print-relevant styles, computed by the web client (which owns
formula evaluation). One A4-landscape section per sheet, columns scaled
down to fit when the sheet is wider than the page; each sheet is an entry
of the PDF's outline (bookmarks). Returns `true` on success.

```javascript
requirelib("office");
var ok = office.documentToPdf(bodyJsonString, "user:/Desktop/report.pdf");
if (ok) { sendResp("OK"); }
```

### `office.writeBinaryFile(base64, destVpath)`
Write a file the web client produced. The payload is the file's bytes,
base64 encoded; the same write permission check as every exporter above
applies to `destVpath`. This exists because some exports can only be
rendered in the browser - the Slides PDF is built there, since only the
browser knows which font it resolved and where every line wrapped.
Returns `true` on success.

```javascript
requirelib("office");
var ok = office.writeBinaryFile(base64Payload, "user:/Desktop/deck.pdf");
if (ok) { sendResp("OK"); }
```

## ffmpeg API

Load:

```javascript
requirelib("ffmpeg");
```

Note: library exists only when host has `ffmpeg` installed.

### `ffmpeg.convert(input, output, compression)`
Generic conversion.

```javascript
ffmpeg.convert("user:/in.mov", "user:/out.mp4", 0);
```

### `ffmpeg.audioConvert(input, output, sampleRate, progressFile)`
```javascript
ffmpeg.audioConvert("user:/in.wav", "user:/out.mp3", 44100, "tmp:/audio_progress.json");
```

### `ffmpeg.imageConvert(input, output, scaleFactor, compressionRate, progressFile)`
`progressFile` is optional. Image conversions have no timeline, so the file only
reports 0 % and, on success, 100 % — but passing it makes the job cancellable.

```javascript
ffmpeg.imageConvert("user:/in.png", "user:/out.jpg", 0.5, 80, "tmp:/image_progress.json");
```

### `ffmpeg.videoConvert(input, output, resolution, compressionRate, progressFile)`
```javascript
ffmpeg.videoConvert("user:/in.mp4", "user:/out.mp4", "720p", 55, "tmp:/video_progress.json");
```

### `ffmpeg.convertWithProgress(input, output, progressFile)`
```javascript
ffmpeg.convertWithProgress("user:/in.mp4", "user:/out.gif", "tmp:/conv_progress.json");
```

### Progress files
`progressFile` is a path on any drive the user may write to, network drives
included. While the conversion runs it is rewritten about twice a second with
`{input_size, output_size, conversion_time, percentage, completed}`. A path the
user may not write to throws `PermissionDenied` before anything is converted;
when a write fails later on, the conversion goes on without it.

### `ffmpeg.cancel(progressFile)`
Stops a conversion that is still running, identified by the progress file it was
started with. Returns `true` when a running conversion was found and terminated,
`false` when it already finished or was started without a progress file. The
conversion call itself then throws an `FFmpegError` like any other failed
conversion, so the caller decides how a cancelled job is recorded.

Because the conversion runs in its own request, the cancel call is made from a
*separate* script execution while the conversion request is still open.

```javascript
// in the request that starts the job
ffmpeg.videoConvert("user:/in.mp4", "user:/out.mkv", "", 38, "tmp:/job42.progress.json");

// in a later request, to stop it
var stopped = ffmpeg.cancel("tmp:/job42.progress.json");
```

## websocket API

The websocket library upgrades the current HTTP connection to a WebSocket session.
It is only available in script paths reached via a live HTTP request context
(standard `InterfaceHandler` or token-handler routes — not `execd` children).

Load:

```javascript
requirelib("websocket");
```

> **Note on `delay()` after upgrade** — `websocket.upgrade()` replaces the global
> `delay()` with a message-pumping version. While the script sleeps inside `delay()`,
> any queued inbound frames are dispatched to `websocket.onMessage` (if set).
> `delay()` is therefore the natural yield point in event-driven loops.
> When `onMessage` is `null` the buffer is left untouched so that
> `available()` and `read()` can still see the frames.

---

### `websocket.upgrade(timeoutSec)` → `bool`

Upgrades the HTTP connection to WebSocket and starts the background frame reader.
The connection is closed automatically after `timeoutSec` seconds of idle time
(default `300`). Also installs the message-pumping `delay()` override.

Throws a `WebSocketError` if the upgrade fails (for example when the client did
not ask for a WebSocket).

```javascript
requirelib("websocket");
websocket.upgrade(120);
```

---

### `websocket.send(text)` → `bool`

Sends a UTF-8 text frame to the client. Returns `false` if the connection is closed.

```javascript
websocket.send("Hello from server");
```

---

### `websocket.read(timeoutMs?)` → `string | null | false`

Reads the next inbound message from the internal buffer.

| Return value | Meaning |
|---|---|
| `string` | Message text |
| `null` | `timeoutMs` elapsed with no message; connection still open |
| `false` | Connection is closed |

`timeoutMs = 0` or omitted blocks indefinitely until a message arrives or the
connection closes.

```javascript
// Block until a message arrives or connection closes
var msg = websocket.read();

// Wait at most 5 s; returns null on timeout
var msg = websocket.read(5000);

if (msg === false) { /* connection closed */ }
if (msg === null)  { /* timed out, still open */ }
```

---

### `websocket.available()` → `number`

Returns the number of messages currently queued in the inbound buffer.
Non-blocking — safe to call on every iteration of a tight loop.

```javascript
if (websocket.available() > 0) {
    var msg = websocket.read();
}
```

---

### `websocket.isClosed()` → `bool`

Returns `true` when the WebSocket connection is no longer active.

```javascript
while (!websocket.isClosed()) {
    websocket.send("tick");
    delay(1000);
}
```

---

### `websocket.onMessage`

Assign a `function(msg)` callback to receive messages asynchronously.
The handler fires inside `delay()` on the script's own goroutine — Otto-safe, no
concurrent JS execution.

**Message object properties:**

| Property | Type | Description |
|---|---|---|
| `msg.data` | `string` | Text payload |
| `msg.timestamp` | `number` | Arrival time (Unix milliseconds) |
| `msg.type` | `number` | Frame type: `1` = text, `2` = binary |

```javascript
websocket.onMessage = function(msg) {
    console.log("Received at " + msg.timestamp + " ms: " + msg.data);
};
```

Set back to `null` to stop receiving callbacks and leave messages in the buffer:

```javascript
websocket.onMessage = null;
```

---

### `websocket.close()`

Sends a normal-closure frame and closes the connection.

```javascript
websocket.close();
```

---

### Pattern 1 — blocking read with optional timeout

Simplest pattern. `read(timeoutMs)` returns `null` on timeout so the loop can
send a keep-alive or do other work without blocking forever.

```javascript
requirelib("websocket");
if (!websocket.upgrade(120)) exit();

websocket.send("Connected. Commands: echo <text> | stop");

while (true) {
    var msg = websocket.read(30000); // wait up to 30 s

    if (msg === false) break;        // remote side closed
    if (msg === null)  {             // 30-second idle timeout
        websocket.send("Still here.");
        continue;
    }

    msg = msg.trim();
    if (msg === "stop") {
        websocket.send("Bye!");
        break;
    } else if (msg.indexOf("echo ") === 0) {
        websocket.send(msg.slice(5));
    } else if (msg !== "") {
        websocket.send("Unknown command: '" + msg + "'");
    }
}

websocket.close();
```

---

### Pattern 2 — `available()` polling (Arduino-style)

Use when you want to drain all queued frames in one shot each iteration, or when
the main loop body does other work regardless of incoming messages.

`onMessage` must be `null` (the default) so that `delay()` does **not** consume
frames behind your back.

```javascript
requirelib("websocket");
if (!websocket.upgrade(120)) exit();

websocket.send("available() polling mode.");

while (true) {
    if (websocket.isClosed()) break;

    var n = websocket.available();
    if (n > 0) {
        // Drain all waiting frames without blocking
        for (var i = 0; i < n; i++) {
            var msg = websocket.read(); // data already queued, returns immediately
            if (msg === false) break;
            msg = msg.trim();
            if (msg === "stop") {
                websocket.send("Bye!");
                websocket.close();
                break;
            }
            websocket.send("Echo: " + msg);
        }
    } else {
        delay(500); // sleep; buffer is untouched because onMessage is null
    }
}
```

---

### Pattern 3 — `onMessage` callback with `delay()` pump

Event-driven style. The callback fires inside `delay()` on the script goroutine.
Use a shared variable to hand data from the callback to the main loop.

```javascript
requirelib("websocket");
if (!websocket.upgrade(120)) exit();

websocket.send("onMessage mode. Commands: echo <text> | stop");

var lastMessage = "";

websocket.onMessage = function(msg) {
    // Runs on the script goroutine during delay() — safe to update shared state
    lastMessage = msg.data;
};

while (true) {
    if (lastMessage !== "") {
        var msg = lastMessage.trim();
        lastMessage = "";

        if (msg === "stop") {
            websocket.send("Bye!");
            break;
        } else if (msg.indexOf("echo ") === 0) {
            websocket.send(msg.slice(5));
        } else if (msg !== "") {
            websocket.send("Unknown command: '" + msg + "'");
        }
    }

    if (websocket.isClosed()) break;

    // delay() pumps the inbound channel and fires onMessage for each queued frame
    delay(100);
}

websocket.onMessage = null;
websocket.close();
```

## Scheduler Library (`scheduler`)

Load with: `requirelib("scheduler")`

Lets a webapp register, check, and remove background scheduled tasks on behalf of the signed-in user. Tasks call a script that lives inside the webapp's own folder — **not** in user virtual storage.

> **Prerequisite** — the user must have granted cron-job permission to this app first. The recommended flow is:
> 1. Check `scheduler.hasPermission()` in a backend `.agi` script.
> 2. If false, return a signal to the frontend so it can call `ao_module_requestSchedulerPermission()` to show the permission dialog.
> 3. After permission is granted, register the task from the backend.

### Scheduler Functions

#### `scheduler.hasPermission()` → `bool`

Returns `true` when the current user is allowed to create scheduled tasks.

```javascript
requirelib("scheduler");
if (!scheduler.hasPermission()) {
    sendResp("no_permission");
}
```

#### `scheduler.registered(taskName, appName)` → `bool`

Returns `true` when a task with the given name is already registered for this user+app combination.

```javascript
requirelib("scheduler");
if (scheduler.registered("MyApp_DailySync", "MyApp")) {
    sendResp("already_registered");
}
```

#### `scheduler.register(taskName, appName, intervalSecs [, description [, scriptName]])` → `bool`

Registers a new background task. Returns `true` on success.

| Parameter | Type | Description |
|-----------|------|-------------|
| `taskName` | string | Unique task identifier (max 32 chars) |
| `appName` | string | Module folder name (must match `./web/<appName>/`) |
| `intervalSecs` | number | Execution interval in seconds |
| `description` | string | Optional human-readable description |
| `scriptName` | string | Script filename inside the app folder (default: `"cron.agi"`) |

```javascript
requirelib("scheduler");
var ok = scheduler.register("MyApp_DailySync", "MyApp", 86400, "Daily maintenance", "cron.agi");
if (!ok) {
    sendResp("register_failed");
}
```

#### `scheduler.unregister(taskName)` → `bool`

Removes a previously registered task. Returns `true` on success.

```javascript
requirelib("scheduler");
scheduler.unregister("MyApp_DailySync");
```

### Script Location

The cron script must reside inside the webapp's own web folder, **not** in user virtual storage:

```
./web/MyApp/
    init.agi          ← module registration
    index.html
    backend.agi       ← called by the frontend to register/query scheduler
    cron.agi          ← executed by the scheduler at each interval
```

The scheduler calls `cron.agi` with the permissions of the user who approved it, so all file-system and database operations are scoped to that user.

---

## sharedspace API

Load:

```javascript
requirelib("sharedspace");
```

A **shared space** is an area where multiple different users can share
texts, images, files and collaboratively edited documents together - the
collaboration backbone behind chat-style apps, document collaboration and
MeetRoom meetings. Every space carries:

- an **access mode**: `"open"` (default - the random space ID acts as the
  capability, anyone who knows it can read and post), `"public"`
  (discoverable via `listPublicSpaces`, any logged-in user can self-join)
  or `"private"` (members only, invited by the owner or a space admin);
- a **member list** with roles `owner` / `admin` / `member`;
- a **metadata** key-value store (managers only, capped);
- a **persistent** flag: persistent spaces (and their items, files and
  documents) survive server restarts; ephemeral spaces (the default, and
  what MeetRoom uses) are gone after a restart.

Web clients get the same feature set over `/system/sharedspace/*` and a
realtime WebSocket channel (`/system/sharedspace/ws`), so items and
document patches posted from AGI appear live in connected clients.
MeetRoom binds one space to every meeting room (see the meetroom API), so
this library is also how scripts read a live meeting's chat and post
messages or files into it.

### `sharedspace.createSpace(name)` → object

Create a new space owned by the calling user. Returns
`{ spaceid, name, owner, items, createdat }`.

```javascript
requirelib("sharedspace");
var space = sharedspace.createSpace("Design sync");
sendJSONResp(space);
```

### `sharedspace.listMySpaces()` → array

List the spaces owned by the calling user (same fields as `createSpace`).

### `sharedspace.getSpaceInfo(spaceid)` → object

Describe a space by ID. Returns `{ exists: false }` for unknown IDs.

### `sharedspace.addText(spaceid, text)` → string

Post a text snippet (clipped to 4000 characters) into the space. Returns the
new item ID; throws a `SharedSpaceError` on failure.

### `sharedspace.addFile(spaceid, vpath)` → string

Copy a file from the calling user's storage into the space. Files with a
raster-image extension (png / jpg / jpeg / gif / webp / bmp) are stored as
`image` items, everything else as `file`. Returns the new item ID.

```javascript
requirelib("sharedspace");
var itemid = sharedspace.addFile(spaceid, "user:/Photo/cat.png");
```

### `sharedspace.notifyMembers(spaceid, title, message, priority, usernames)` → number

Raise a notification to fellow members of a space through the ArozOS
notification system. Membership-scoped: only a member (or space manager) may
notify, and only current members can be reached, so this cannot be used to
spam arbitrary users (no admin permission required, unlike
`notification.sendToUser`). Members currently connected to the space's
realtime channel are skipped, since they already receive the live message.
Delivery per recipient follows that user's own notification preferences
(desktop, Telegram, email, webhook).

`message`, `priority` (`"low"` / `"medium"` / `"high"`, default `"medium"`)
and `usernames` are optional. When `usernames` (an array) is omitted every
other member is notified; when given, the recipients are narrowed to that set
intersected with the current members. Returns the number of members actually
notified; throws a `SharedSpaceError` on error.

```javascript
requirelib("sharedspace");
//Notify everyone else in the space
sharedspace.notifyMembers(spaceid, "New message", "Alice: are we still on?");
//Notify just two members, at high priority
sharedspace.notifyMembers(spaceid, "Alice in #plan", "@bob @carol ping", "high", ["bob", "carol"]);
```

### `sharedspace.listItems(spaceid)` → array

Chronological list of items:
`{ itemid, type, name, text, size, uploader, origin, time }`. `type` is
`"text"`, `"image"` or `"file"`; `text` is only filled for text items.

### `sharedspace.getText(spaceid, itemid)` → string

Read the content of a text item.

### `sharedspace.saveFileTo(spaceid, itemid, destVpath)` → bool

Copy an image / file item into the calling user's storage.

### `sharedspace.removeItem(spaceid, itemid)` → bool

Remove an item. Only the item's uploader, a space admin or the space owner
may remove it.

### `sharedspace.deleteSpace(spaceid)` → bool

Delete a space and all its items. Space owner or a space admin only.

### `sharedspace.createSpaceAdvanced(name, options)` → object

Create a space with options: `{ access, persistent, metadata }`. Returns the
space descriptor (`{ spaceid, name, owner, access, persistent, items, docs,
members, metadata, createdat }` - the same shape every listing below uses),
or throws a `SharedSpaceError` when e.g. persistence is disabled by the
administrator.

```javascript
requirelib("sharedspace");
var space = sharedspace.createSpaceAdvanced("Team chat", {
    access: "private",
    persistent: true,
    metadata: { purpose: "chat" }
});
```

### `sharedspace.listPublicSpaces()` → array

The public space directory (descriptors of every `"public"` space).

### `sharedspace.listJoinedSpaces()` → array

Descriptors of every space the calling user belongs to (owner, admin or
member). `listMySpaces()` remains the owned-only subset.

### `sharedspace.joinSpace(spaceid)` / `sharedspace.leaveSpace(spaceid)` → bool

Self-join a public (or open) space as a member / leave a space. Private
spaces are invite-only, so `joinSpace` fails on them.

### `sharedspace.setAccess(spaceid, access)` → bool

Change the access mode (`"open"`, `"public"` or `"private"`). Managers only.

### `sharedspace.setMeta(spaceid, key, value)` / `sharedspace.getMeta(spaceid)` → bool / object

Set (empty value deletes) or read the space metadata. Writing requires
manager rights; reading requires read access.

### `sharedspace.addMember(spaceid, username, role)` → bool

Invite a user with role `"admin"` or `"member"` (default). Managers only.

### `sharedspace.removeMember(spaceid, username)` → bool

Remove a member (managers) or leave (self). The owner cannot be removed.

### `sharedspace.listMembers(spaceid)` → object

Member map `{ username: role, ... }`. Members and managers only.

### `sharedspace.createDoc(spaceid, name)` → object

Create a collaborative document. Returns the document snapshot
`{ docid, name, creator, revision, content, createdat, updatedat, updatedby }`.

### `sharedspace.listDocs(spaceid)` → array

Document snapshots without their `content`.

### `sharedspace.getDoc(spaceid, docid)` → object

One document with its full content - also the recovery path after an update
conflict.

### `sharedspace.updateDoc(spaceid, docid, baserev, content)` → object

Compare-and-swap update: the new `content` replaces the document body only
when `baserev` matches the document's current revision. Returns
`{ ok: true, revision }` on success or
`{ ok: false, conflict: true, revision }` when someone else updated the
document first - re-fetch with `getDoc`, merge your change and retry.
Debounce saves (~500ms): every accepted revision is one database write, and
live WebSocket clients receive each revision as a patch frame.

```javascript
requirelib("sharedspace");
var doc = sharedspace.getDoc(spaceid, docid);
var result = sharedspace.updateDoc(spaceid, docid, doc.revision, doc.content + "\nAppended by AGI");
if (result.conflict) {
    // someone got there first: re-fetch, rebase, retry
}
```

### `sharedspace.deleteDoc(spaceid, docid)` → bool

Delete a document. Creator or space managers only.

---

## meetroom API

Load:

```javascript
requirelib("meetroom");
```

Control interface for the MeetRoom video conferencing WebApp. The library is
only injected for users who have access permission to the **MeetRoom**
module (the same gate as the `/system/meetroom/*` endpoints). Every meeting
room owns a shared space where the room's chat and file attachments are
mirrored; posting into that space with the sharedspace API delivers the item
into the live meeting chat.

### `meetroom.createRoom(title, password)` → object

Create a meeting room hosted by the calling user. Both arguments are
optional (`""` for an untitled / open room). Returns
`{ roomid, displayid, title, host, protected, participants, createdat, spaceid }`
where `spaceid` is the room's shared space.

```javascript
requirelib("meetroom");
var room = meetroom.createRoom("Weekly standup", "");
sendJSONResp({ invite: room.displayid, space: room.spaceid });
```

### `meetroom.getRoomInfo(roomid)` → object | null

Describe a room. Returns `{ exists: false }` for unknown IDs. `spaceid` is
included only when the calling user is the room's host.

### `meetroom.getRoomSpace(roomid, password)` → string | null

Return the room's shared space ID after passing the same password check the
join endpoint applies. Use this to chat with a meeting you were invited to:

```javascript
requirelib("meetroom");
requirelib("sharedspace");
var spaceid = meetroom.getRoomSpace("123456789", "roomPassword");
if (spaceid !== null) {
    sharedspace.addText(spaceid, "Reminder: meeting notes are due today");
}
```

### `meetroom.listMyRooms()` → array

List the live rooms hosted by the calling user (same fields as `createRoom`).

### `meetroom.endRoom(roomid)` → bool

End the meeting for everyone. Host only.

### `meetroom.getAttendance(roomid)` → array | null

Export the room's attendance log:
`{ username, joinedat, leftat, present }` per join (`leftat` is `0` while the
participant is still connected). Only the host or a currently connected
participant may read it.

```javascript
requirelib("meetroom");
var log = meetroom.getAttendance("123456789");
if (log !== null) {
    var report = "";
    for (var i = 0; i < log.length; i++) {
        report += log[i].username + "," + log[i].joinedat + "," + log[i].leftat + "\n";
    }
    if (requirelib("filelib")) {
        filelib.writeFile("user:/Desktop/attendance.csv", report);
    }
}
```

---

## notification API

Load:

```javascript
requirelib("notification");
```

Raise notifications to ArozOS users through the core notification system. The
delivery channel (Telegram, desktop, email, custom webhook) is decided by each
receiving user's own notification preferences; the script only chooses the
priority so users receive it according to their settings. Available only when
the host wired a notification sender into the AGI gateway.

Priority is `"low"`, `"medium"` (default) or `"high"`. Convenience constants
`notification.PRIORITY_LOW`, `notification.PRIORITY_MEDIUM` and
`notification.PRIORITY_HIGH` are provided.

### `notification.send(title, message, priority)`

Send a notification to the current user. Returns `true` on success.

```javascript
requirelib("notification");
notification.send("Backup done", "Your nightly backup finished");
notification.send("Disk failing", "SMART error on /dev/sda", notification.PRIORITY_HIGH);
```

### `notification.sendToUser(username, title, message, priority)`

Send a notification to another user. **Requires admin permission.** Returns
`true` on success.

```javascript
requirelib("notification");
notification.sendToUser("bob", "Hi Bob", "A message for you", "low");
```

---

## audio API

Load:

```javascript
requirelib("audio");
```

Play sounds on the server itself, so a script can sound a physical alarm when
a disk reports SMART errors, a RAID array degrades or a UPS goes on battery.
Sound goes to the sound card (PulseAudio or ALSA on Linux, Core Audio on macOS,
WASAPI on Windows; no CGO, nothing to install). On Linux, tones fall back to the
PC speaker when there is no sound card, which is what most rack servers have:
that needs ArozOS to run as root and the `pcspkr` kernel module to be loaded.
Linux builds for MIPS have no sound card support and use the PC speaker only.

**Administrators only:** a sound reaches everyone near the machine, so every
function except `presets()` throws `PermissionDenied` for other users. Run alarm
scripts as an administrator, for example as a scheduled task.

The play functions take an optional `options` object:

| Field | Description |
|---|---|
| `volume` | `0` to `1`, default `0.8` (`0` also means the default). The PC speaker has no volume |
| `repeat` | Play the sound this many times, `1` to `100` (default `1`) |
| `wave` | Tone waveform: `"sine"`, `"square"`, `"triangle"` or `"sawtooth"` |
| `output` | `"auto"` (default: sound card, else PC speaker), `"card"` or `"pcspeaker"` |
| `wait` | `true` (default) returns when the sound ends; `false` returns at once and lets it play on after the script ends |

A play call returns `true` when the sound played to the end (or started, with
`wait: false`) and `false` when `audio.stop()` ended it. It throws an
`AudioError` when there is no output, a note or option is out of range, the
sound would play longer than 5 minutes (repeats included), or 4 sounds are
already playing. A sound started with `wait: false` that fails later is only
logged. Every sound played is written to the system log with the user who
played it.

Limits: frequencies 20 to 20000 Hz (`0` is a rest), notes up to 10 seconds,
patterns up to 256 notes.

### `audio.isAvailable()` → `bool`

`true` when a sound card or PC speaker works on this server.

```javascript
requirelib("audio");
if (!audio.isAvailable()) {
    sendResp("This server cannot make a sound");
}
```

### `audio.status()` → object

What the server can play on: `{soundCard, pcSpeaker, playing, cardError, speakerError}`.
`playing` counts the sounds playing now; the two error fields say why an output
is missing. The sound card is started on first use, and only once per run of
ArozOS: if it fails, restart ArozOS after fixing it.

```javascript
requirelib("audio");
var st = audio.status();
//{soundCard: true, pcSpeaker: false, playing: 0, cardError: "", speakerError: "..."}
```

### `audio.presets()` → `string[]`

Names `audio.alarm()` accepts: `beep`, `chime`, `success`, `error`, `warning`,
`alarm`, `siren` and `critical`. Open to every user.

```javascript
requirelib("audio");
sendJSONResp(audio.presets());
```

### `audio.beep(freq, ms, options)` → `bool`

One tone: `freq` Hz (default `880`) for `ms` milliseconds (default `200`), as a
square wave unless `options.wave` says otherwise.

```javascript
requirelib("audio");
audio.beep();
audio.beep(1200, 500, {volume: 0.5});
```

### `audio.playPattern(notes, options)` → `bool`

A sequence of notes, as a sine wave unless `options.wave` says otherwise. Each
note is `{freq, ms}` or `[freq, ms]`; `freq` `0` is a rest, and `to` (`{freq, ms,
to}` or `[freq, ms, to]`) slides the pitch to that frequency during the note.

```javascript
requirelib("audio");
//Morse SOS, three times
var s = [[1000, 120], [0, 120], [1000, 120], [0, 120], [1000, 120], [0, 360]];
var o = [[1000, 360], [0, 120], [1000, 360], [0, 120], [1000, 360], [0, 360]];
audio.playPattern(s.concat(o, s, [[0, 800]]), {repeat: 3, wave: "square"});

//A rising sweep
audio.playPattern([{freq: 400, to: 1600, ms: 1500}]);
```

### `audio.alarm(name, options)` → `bool`

Play a preset (default `"alarm"`, a two tone fire alarm). `beep`, `chime` and
`success` suit good news; `error`, `warning`, `alarm`, `siren` and `critical`
are increasingly urgent.

```javascript
requirelib("audio");
requirelib("sysinfo");
var disks = sysinfo.getDiskInfo();
for (var i = 0; i < disks.length; i++) {
    if (disks[i].UsedPercent > 95) {
        audio.alarm("critical", {repeat: 5});
        break;
    }
}
```

### `audio.playFile(vpath, options)` → `bool`

Play a WAV (8 to 32 bit PCM or float, mono to 8 channels) or MP3 file from the
user's storage, up to 64 MB. Sound card only: the PC speaker only plays tones.

```javascript
requirelib("audio");
audio.playFile("user:/Sounds/raid-degraded.mp3", {volume: 0.6, wait: false});
```

### `audio.stop()` → `number`

Stop every sound that is playing, including sounds other scripts started with
`wait: false`. Returns how many it stopped; their play calls return `false`.

```javascript
requirelib("audio");
audio.alarm("siren", {repeat: 50, wait: false});
//... later, from another request
audio.stop();
```

---

## git API

Load:

```javascript
requirelib("git");
```

Version control for folders inside the user's virtual file system, backed by
[go-git](https://github.com/go-git/go-git) — no `git` binary is required on the
host. Available only when the host wired a git manager into the AGI gateway.

**Path rules**

- Every path is a virtual path and is permission checked: read-only calls need
  read permission, mutating calls need write permission.
- Any path *inside* a working tree resolves to the repository containing it.
- The storage pool must be local. Network-backed pools (WebDAV, SMB, S3, …)
  cannot host a working tree, and every call against one fails with a readable
  error.

**Return convention**

Query calls (`status`, `log`, `branches`, `remotes`, `diff`, …) return their
payload directly, or an object carrying an `error` string when they fail.
Mutating calls (`init`, `clone`, `commit`, `push`, …) return
`{success, error, message}`. When a remote rejects the credentials the reply
also carries `authRequired: true`, which is the signal to ask the user to sign
in and retry.

**Credentials**

HTTPS username + token pairs are stored per ArozOS user, encrypted with
AES-256-GCM, keyed by remote host. A transport call with no explicit credentials
automatically uses the stored one for that host. Passing `remember: true` in the
options saves the credential once the operation has actually succeeded. Tokens
are never readable back from a script.

### `git.isRepo(vpath)` → bool

```javascript
if (git.isRepo("user:/Desktop/myproject")) { /* … */ }
```

### `git.repoRoot(vpath)` → string | false

Virtual path of the working tree root containing `vpath`.

### `git.init(vpath)` → object

Create an empty repository, creating the folder if needed.

### `git.clone(url, vpath, options)` → object

Clone into `vpath`, which must be empty or absent. Options: `username`, `token`,
`remember`, `branch`, `depth`.

```javascript
var result = git.clone("https://github.com/tobychui/arozos.git", "user:/Desktop/arozos", {
    username: "tobychui",
    token: "ghp_…",
    remember: true,
    depth: 1
});
if (!result.success && result.authRequired) { /* ask the user to sign in */ }
```

### `git.status(vpath)` → object

The full snapshot used by GitApp: `branch`, `detached`, `head`, `upstream`,
`ahead`, `behind`, `clean`, `changes[]`, `remotes[]`, `conflicted`.

Each entry of `changes` carries `path`, `status`
(`added` / `modified` / `deleted` / `renamed` / `copied` / `untracked` /
`conflicted`), `staging`, `worktree`, `staged`, `binary`, `size` and `preview`
(`image` / `pdf` / `video` / `audio`, or absent when the browser cannot render
the file).

```javascript
var status = git.status("user:/Desktop/myproject");
console.log(status.branch + ": " + status.changes.length + " changed files");
```

### `git.log(vpath, limit)` → array

Commits reachable from HEAD, newest first (default limit 50). Each commit has
`hash`, `shortHash`, `subject`, `message`, `authorName`, `authorEmail`,
`timestamp`, `parents` and `tags` (names of any tags pointing at it).

### `git.branches(vpath)` → array

Local and remote-tracking branches: `name`, `fullRef`, `hash`, `isRemote`,
`isCurrent`, plus `remote` and `short` — for `origin/feature/login` those are
`origin` and `feature/login`, which is what the branch-management calls below
expect. For a local branch `short` equals `name` and `remote` is empty.

### `git.deleteBranch(vpath, branch, force)` → object

Delete a local branch. The checked-out branch is never deleted. A branch holding
commits unreachable from HEAD is refused with `unmerged: true` unless `force` is
set, mirroring `git branch -d` versus `-D`.

```javascript
var result = git.deleteBranch("user:/Desktop/myproject", "old-feature", false);
if (result.unmerged) {
    // confirm with the user, then retry with force
    git.deleteBranch("user:/Desktop/myproject", "old-feature", true);
}
```

### `git.renameBranch(vpath, oldName, newName)` → object

Rename a local branch. Its upstream configuration moves with it, and HEAD
follows when the renamed branch is the checked-out one.

### `git.deleteRemoteBranch(vpath, remote, branch, options)` → object

Delete a branch **on the remote** — a network push with an empty source refspec.
The local remote-tracking ref is pruned too, so the branch stops appearing in
`git.branches()`. The matching local branch, if any, is left alone. Options:
`username`, `token`, `remember`.

### `git.renameRemoteBranch(vpath, remote, oldName, newName, options)` → object

Rename a branch on the remote. Git cannot rename a remote ref, so this pushes
the new name and then deletes the old one — in that order, so an interrupted
rename leaves the branch under both names rather than losing it. Options:
`username`, `token`, `remember`.

### `git.checkout(vpath, branch, create)` → object

Switch branches, or create the branch first when `create` is `true`. Checking
out a remote name such as `"origin/feature"` creates the matching local branch.

### `git.remotes(vpath)` → array

Configured remotes: `name` and `urls`.

### `git.addRemote(vpath, name, url)` / `git.removeRemote(vpath, name)` → object

Adding an existing remote name replaces its URL.

### `git.add(vpath, files)` / `git.addAll(vpath)` → object

Stage the given repo-relative paths, or every change. Deleted paths are removed
from the index.

### `git.unstage(vpath, files)` → object

Remove paths from the index, leaving the working tree untouched.

### `git.discard(vpath, files)` → object

Throw away working tree changes. Untracked files are deleted, since there is
nothing to restore them from.

### `git.commit(vpath, message, files, options)` → object

Stage `files` and commit them in one step. Options: `name`, `email`, `all`.
The author defaults to the calling ArozOS user, then to the repository's own
git config. Returns `{success, hash, message}`.

```javascript
var result = git.commit("user:/Desktop/myproject", "Fix the parser", ["src/parser.go"], {
    name: "Toby Chui",
    email: "toby@example.com"
});
```

### `git.ignore(vpath, patterns)` → object

Append rules to the repository's `.gitignore`, which is created when absent.
Rules already present are skipped, so repeating the call is harmless, and the
existing content is never rewritten. Returns `{success, message}` where the
message names the rules actually added.

```javascript
git.ignore("user:/Desktop/myproject", ["/build", "*.log"]);
```

### `git.diff(vpath, file)` → object

Diff of one path between HEAD and the working tree: `additions`, `deletions`,
`binary`, `tooLarge`, `isNew`, `isDeleted` and `hunks[]`. Each hunk has
`header`, `oldStart` / `oldLines`, `newStart` / `newLines` and `lines[]`, where
every line is `{type: "context" | "add" | "del", oldLine, newLine, content}`.

### `git.diffCommit(vpath, hash, file)` → object

Same shape, comparing a commit against its first parent.

### `git.commitFiles(vpath, hash)` → array

The paths a commit touched, each with a `status` and a `preview` kind.

### `git.fileBlob(vpath, file, revision)` → object

Read a file's content at a revision, returning
`{success, exists, base64, mime, kind, size}`. `revision` is `"HEAD"` (the
default) or a full 40 character commit hash — branch names and short hashes are
rejected.

This is how a committed version of a binary file is obtained: it exists only
inside the object database, so unlike the working tree copy it cannot be fetched
through the normal media endpoint. `exists` is `false` — without an error — when
the path was simply not part of that revision, which distinguishes "added in
this change" from a read failure. Files above 8 MB are refused.

```javascript
var blob = git.fileBlob("user:/Desktop/myproject", "img/logo.png", "HEAD");
if (blob.exists) {
    // blob.base64 holds the committed image, blob.mime is "image/png"
}
```

### History actions

Operations on a single commit, used by the GitApp History tab. Each returns
`{success, error, message}`, and the ones that create a commit also return its
`hash`.

- `git.checkoutCommit(vpath, hash)` — check the commit out in detached HEAD
  state. Refuses when the working tree is dirty.
- `git.resetToCommit(vpath, hash, mode)` — move the current branch to the
  commit. `mode` is `"soft"`, `"mixed"` (default) or `"hard"`; a hard reset
  refuses when there are uncommitted changes.
- `git.createBranchAt(vpath, branch, hash)` — create a branch at the commit and
  check it out.
- `git.createTag(vpath, tag, hash, message)` — tag the commit. A non-empty
  `message` makes an annotated tag, otherwise a lightweight one.
- `git.revertCommit(vpath, hash, options)` — create a new commit undoing the
  commit's changes.
- `git.cherryPickCommit(vpath, hash, options)` — apply the commit's changes onto
  the current HEAD, preserving the original author.
- `git.amendMessage(vpath, message, options)` — rewrite the message of the HEAD
  commit, keeping its tree, parents and author.

Revert and cherry-pick use a **clean-or-refuse** strategy: because go-git has no
merge engine, a change is applied only when the files it touches still hold the
exact content it expects. If any file has diverged the whole operation is
refused with a readable message rather than producing an incorrect result. This
covers the common cases (reverting the latest commit, or an older commit whose
files were untouched since) and safely declines the rest.

```javascript
var result = git.revertCommit("user:/Desktop/myproject", commitHash, {});
if (!result.success) {
    console.log(result.error); // e.g. "cannot apply cleanly — …"
}
```

### `git.fetch(vpath, options)` / `git.pull(vpath, options)` / `git.push(vpath, options)` → object

Options: `remote` (default `origin`), `branch` (default the current branch),
`username`, `token`, `remember`, `force`, `setUpstream`.

Only fast-forward merges are supported by the underlying library, so a diverged
branch is reported as an error rather than being merged.

```javascript
var result = git.push("user:/Desktop/myproject", { setUpstream: true });
if (!result.success && result.authRequired) { /* prompt, then retry with token */ }
```

### `git.saveCredential(host, username, token)` → object

Store a credential for a host. `host` may be a bare host name or a full remote
URL.

### `git.listCredentials()` → array

Stored credentials as `{host, username}`. **Tokens are never returned.**

### `git.hasCredential(host)` → bool

### `git.removeCredential(host)` → object

### `git.remoteHost(url)` → string

The host a remote URL maps to, i.e. the key credentials are stored under. Both
`https://github.com/a/b.git` and `git@github.com:a/b.git` yield `github.com`.

---

## email API

Load:

```javascript
requirelib("email");
```

A complete IMAP / SMTP mail client, backed by `mod/email`: multiple accounts
per ArozOS user (Gmail, Outlook / Hotmail / Microsoft 365, Yahoo, iCloud and any
IMAP server), folders, paging and server-side search, reading with sanitised
HTML, flags, moving, drafts, sending with undo and scheduling, an address book,
labels, snoozing and OAuth sign-in. It is the backend of the Mail WebApp and is
available only when the host wired an email manager into the AGI gateway.

**Return convention**

Every function returns an object. On success it is `{success: true, data: …}`;
on failure `{success: false, error: "…"}` plus, where it applies:

- `authFailed: true` — the stored password or sign-in was rejected; ask the
  user to sign in again (`updateAccount` with a new password, or a new OAuth
  sign-in).
- `hint` — what the user should do, e.g. "Gmail only accepts an app password".
- `code` — `notfound` (account, folder or message is gone), `blocked`
  (administrator policy), `toolarge`, `oauthdisabled`.

**Privacy and security**

- Accounts belong to the calling ArozOS user; other users can never list or
  use them. Mail data is kept in its own database (`system/mail/mail.db`), out
  of reach of the generic DB functions.
- Passwords, OAuth refresh tokens and OAuth client secrets are sealed with
  AES-256-GCM and are never returned to a script.
- Non-admin users cannot connect to loopback / LAN addresses or use
  unencrypted connections unless an administrator allows it (`setAdminConfig`).
- `get` returns sanitised HTML (no scripts, frames, forms or event handlers;
  remote images blocked unless allowed). Show it in a sandboxed iframe anyway.
- Paths (`destDir`, `.eml` files, attachments to send) are ArozOS virtual paths
  and are permission and quota checked. Saved files never overwrite an
  existing file: `report.pdf` becomes `report (1).pdf`.

**Identifiers**

A message is addressed by `accountId`, `folder` (full IMAP mailbox name, e.g.
`"INBOX"` or `"[Gmail]/Sent Mail"`) and `uid`. Attachments are addressed by
their part id (`"2"`, `"1.3"`, …) as listed in `message.attachments`.

### Accounts and sign-in

#### `email.providers()` → `{success, data: [preset]}`

Known providers: server settings, whether OAuth applies and how to create an
app password.

#### `email.discover(address)` → `{success, data}`

Suggests server settings for an address (provider presets, MX records,
Thunderbird ISPDB, the domain's autoconfig, SRV records, then probing).

#### `email.listAccounts()` / `email.getAccount(id)`

Accounts without secrets: `{id, email, displayName, provider, color, imap,
smtp, auth, signature, replyTo, saveSent, hasSecret, authError}`.

#### `email.testAccount(input)` → `{success, data: {imapOk, smtpOk}}`

Logs in to both servers without storing anything (password accounts only).

#### `email.addAccount(input)` → `{success, data: {account, test}}`

Verifies IMAP (and SMTP unless `skipSmtpCheck`) and stores the account. Input:
`{email, displayName, provider, imap: {host, port, security, username},
smtp: {…}, auth: "password" | "oauth2", password, smtpPassword, oauthState,
signature, replyTo, saveSent: "auto" | "always" | "never"}`. Server settings
left empty are filled from the provider preset. `security` is `ssl`,
`starttls` or `none`.

```javascript
var result = email.addAccount({
    email: "me@example.com", displayName: "Me", provider: "custom",
    imap: { host: "mail.example.com", port: 993, security: "ssl" },
    smtp: { host: "mail.example.com", port: 465, security: "ssl" },
    auth: "password", password: "app-password"
});
if (!result.success && result.authFailed) { /* show result.hint */ }
```

#### `email.updateAccount(id, input)` / `email.removeAccount(id)` / `email.reorderAccounts(ids)`

An empty password keeps the stored one. Changed connection settings are
verified before they are saved. Removing an account also forgets its local
labels, snoozes and queued mail.

#### `email.oauthProviders()` → `{success, data: [{id, name, enabled, flow}]}`

#### `email.oauthStart(provider, address, redirectURI)` → `{success, data}`

Starts a Google or Microsoft sign-in. The result carries `state`, `flow` and
either `authUrl` (redirect / loopback flows: open it in a window) or
`userCode` + `verificationUri` (device flow). `redirectURI` is the address of
`Mail/oauth.html` as the browser sees it.

#### `email.oauthComplete(state, codeOrURL)` / `email.oauthStatus(state)` / `email.oauthCancel(state)`

Finish a redirect / loopback sign-in with the code (or the whole URL the
provider redirected to), poll a sign-in (`status`: `pending`, `done`, `error`),
or abandon it. A finished `state` is passed to `addAccount` /
`updateAccount` as `oauthState`; tokens never reach the script.

### Folders

#### `email.folders(accountId, refresh)` → `{success, data: [folder]}`

`{name, display, parent, delimiter, depth, role, selectable, total, unread}`.
`role` is `inbox`, `sent`, `drafts`, `trash`, `junk`, `archive`, `all`,
`flagged`, `important` or empty. Lists are cached for a few minutes unless
`refresh` is true.

#### `email.createFolder(accountId, parent, name)` / `email.renameFolder(accountId, folder, newName)` / `email.deleteFolder(accountId, folder)`

#### `email.emptyFolder(accountId, folder)` / `email.markAllRead(accountId, folder)`

`emptyFolder` only works on the Trash and Junk folders.

### Messages

#### `email.list(accountId, query)` → `{success, data: {total, page, pageSize, messages}}`

`query`: `{folder, page, pageSize, sort, filter, search, searchIn, previews}`.
`sort` is `date`, `date_asc`, `from`, `subject` or `size`; `filter` is `all`,
`unread`, `flagged`, `attachments` or `unanswered`; `searchIn` is `all`,
`from`, `to`, `subject` or `body`. Each message summary carries `uid`,
`subject`, `from`, `to`, `date`, `seen`, `flagged`, `hasAttachments`,
`preview`, `labels`, ….

```javascript
var page = email.list(accountId, { folder: "INBOX", page: 0, pageSize: 50, previews: true });
```

#### `email.unified(view, query, accountIds)` → `{success, data}`

One list across accounts (all, or the given ids): `inbox`, `flagged`,
`unread`, or `role:<role>` (e.g. `role:sent`). A failing account is reported
in `data.errors` instead of failing the view.

#### `email.get(accountId, folder, uid, options)` → `{success, data: message}`

The message with `html` (sanitised), `text`, `attachments`, `replyTo`,
`references`, `listUnsubscribe`, `auth` (SPF / DKIM / DMARC verdicts) and
more. Options: `markSeen`, `allowRemote`.

#### `email.rawSource(accountId, folder, uid)` → `{success, data: {source, truncated, size}}`

#### `email.setFlag(accountId, folder, uids, flag, value)`

`flag` is `seen`, `flagged`, `answered`, `forwarded` or `draft`.

#### `email.move(accountId, folder, uids, destination)` / `email.copy(…)`

#### `email.moveToRole(accountId, folder, uids, role)`

Moves to the account's `archive`, `junk`, `inbox` or `trash` folder, creating
it when missing. On Gmail, archive moves to All Mail.

#### `email.remove(accountId, folder, uids, permanent)`

Moves to Trash, or deletes for good inside Trash / Junk or when `permanent`.

#### `email.locate(accountId, messageId, hint)` → `{success, data: {folder, uid}}`

Finds a message by its Message-ID after it moved.

#### `email.checkInboxes()` / `email.newSince(accountId, uidNext, limit)`

Cheap STATUS poll of every inbox (`unread`, `total`, `uidNext`), and the new
unread messages with a UID at or above `uidNext`.

### Files

#### `email.saveMessage(accountId, folder, uid, destDir)` → `{success, data: {path}}`

Saves the message as an `.eml` file.

#### `email.saveAttachment(accountId, folder, uid, partId, destDir)` / `email.saveAllAttachments(accountId, folder, uid, partIds, destDir)`

#### `email.openEml(vpath, allowRemote)` / `email.saveEmlAttachment(vpath, partId, destDir)` / `email.importEml(vpath, accountId, folder)`

Read an `.eml` file like a mailbox message, extract its attachments, or append
it to a mailbox folder.

#### `email.tempFolder(purpose)` → `{success, data: vpath}`

A private scratch folder under `tmp:/Mail` (`uploads` or `downloads`), pruned
after a day.

### Composing

#### `email.send(message)` → `{success, data: {queued, outboxId, sendAt, messageId, warning}}`

`message`: `{accountId, fromName, to, cc, bcc, replyTo, subject, html, text,
plainOnly, priority: "high" | "normal" | "low", readReceipt, inReplyTo,
references, replyMode: "reply" | "forward", originalFolder, originalUid,
draftFolder, draftUid, files: [{path, name}], forwarded: [{accountId, folder,
uid, partId}], undoSeconds, sendAt}`. Images pasted as `data:` URIs become
inline parts. With `undoSeconds` or a future `sendAt` the message waits in the
server-side outbox and is delivered even if the browser closes. After delivery
a copy is filed in Sent (unless the provider does that itself), the original is
flagged answered / forwarded and the draft is removed. A `forwarded` entry with
an empty `partId` attaches the whole original message.

```javascript
email.send({
    accountId: accountId,
    to: ["Alice <alice@example.com>"],
    subject: "Report",
    html: "<p>Attached.</p>",
    files: [{ path: "user:/Desktop/report.pdf" }]
});
```

#### `email.saveDraft(message)` → `{success, data: {folder, uid, attachments}}`

Stores the message in Drafts, replacing `draftUid`.

#### `email.deleteDraft(accountId, folder, uid)` / `email.outbox()` / `email.outboxCancel(id, toDrafts)` / `email.outboxSendNow(id)`

### Address book, labels and snoozing

#### `email.contacts()` / `email.searchContacts(query, limit)` / `email.saveContact(contact)` / `email.deleteContact(address)` / `email.importContacts(contacts)`

Recipients of sent mail are collected automatically (a user preference).

#### `email.labels()` / `email.saveLabels(labels)` / `email.setLabels(message, labelIds)` / `email.labelMessages(labelId)`

Local, coloured labels (`{id, name, color}`) that work the same on every
provider. `message` is a message summary as returned by `list`.

#### `email.snooze(message, until)` / `email.unsnooze(message)` / `email.snoozed()`

Hides a message until `until` (unix ms); it then reappears unread.

### Preferences and administration

#### `email.settings()` / `email.saveSettings(settings)` / `email.trustSender(sender)`

The user's Mail preferences, and the list of senders (addresses or domains)
whose remote images always load.

#### `email.isAdmin()` / `email.adminConfig()` / `email.setAdminConfig(config)`

Administrators configure the Google and Microsoft OAuth applications, whether
users may reach LAN servers or use unencrypted connections, the attachment
size limit and the number of accounts per user. Client secrets are write-only.

---

## downloader API

Load:

```javascript
requirelib("downloader");
```

The server side download manager behind the Web Downloader app
([`mod/downloader`](../downloader/)). Downloads run on the server, so they go on
after the page or script that started them ends, and they continue where they
stopped after a restart. It downloads:

- web links (`http`, `https`), with several connections at once when the
  server supports ranges, resume, retries and an optional checksum check;
- `ftp` / `ftps` and `sftp` links (log in with `username` / `password`, or in
  the link);
- BitTorrent: magnet links and `.torrent` files, with file selection, seeding
  to a ratio or time limit, DHT, PEX and UPnP. Every build uses the pure Go
  code of the torrent library, whether it was built with cgo or not.

Every download belongs to the calling user; another user's downloads are never
visible. Folders are virtual paths (default `user:/Download/`) and the user must
be allowed to write there, otherwise the call throws `PermissionDenied`. Users
who are not administrators cannot download from the local network (private,
loopback and link-local addresses), not even through a redirect. Other
failures throw a `DownloaderError`, whose message is meant for the user.

Downloads of network drives (WebDAV, SMB, SFTP, ...) are written to a local
staging folder and moved to the drive once complete. A download counts toward
the user's storage quota.

### `downloader.add(options)` → task

Adds a download and starts it as soon as a slot is free. Exactly one of `url`,
`torrent` and `torrentPath` is needed:

| Field | Description |
|---|---|
| `url` | `http(s)`, `ftp(s)`, `sftp` or `magnet:` link. A link to a `.torrent` file downloads what the torrent describes |
| `torrent` | Contents of a `.torrent` file, base64 (a `data:` URL is fine), at most 10 MB |
| `torrentPath` | A `.torrent` file on the user's drives |
| `folder` | Destination folder; the user's default folder when empty |
| `name` | File name; the server's name (`Content-Disposition`, then the link) when empty |
| `connections` | Connections of a web download, `1` to the server's limit; the user's setting when `0` |
| `headers` | Extra request headers of a web download, `{name: value}` |
| `username`, `password` | Login: HTTP basic auth, FTP or SFTP. Kept until the download is removed, never sent back |
| `checksum` | `"sha256:<hex>"`, `"sha1:"`, `"sha512:"`, `"md5:"` or a bare hex digest, checked when the download completes |
| `conflict` | `"rename"` (keep both, add a number) or `"overwrite"` when the name is taken; the user's setting when empty |
| `paused` | `true` adds it without starting |
| `files` | Indexes of the torrent's files to download; all when empty |

```javascript
requirelib("downloader");
var task = downloader.add({
    url: "https://example.com/ubuntu.iso",
    folder: "user:/Download/ISO/",
    connections: 8,
    checksum: "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
});
sendJSONResp(task);
```

### `downloader.probe(options)` → object

Looks at a link (or `torrent` / `torrentPath`) without downloading it. Takes
the options of `add`, or a link as a string. Returns `{kind, name, size,
resumable, contentType, infoHash, files, trackers}`: `kind` is `http`, `ftp`,
`sftp` or `torrent` (magnet links too), `size` is `-1` when unknown, and `files` lists a
torrent's files as `{path, size}` (padding files have an empty path). A magnet
link is not resolved: it has no `files` until it is added. Gives up after 30
seconds.

### `downloader.list()` → `{tasks, stats}`

Every download of the user, in queue order, and the totals `stats = {down, up,
active, queued, total, torrent}` (`down` / `up` in bytes per second, `torrent`
tells whether torrents can be added).

### `downloader.get(id)` → task

One download. Throws when the id is not one of the user's downloads.

### `downloader.pause(id)` / `downloader.resume(id)` / `downloader.retry(id)` → `true`

`resume` (and its other name `retry`) queues a paused or failed download again
and resets its retry count. A web download that cannot resume starts over.

### `downloader.stopSeeding(id)` → `true`

Ends seeding of a torrent and marks it completed.

### `downloader.remove(id, deleteFiles)` → `true`

Removes the download from the list. An unfinished download always loses its
partial data; `deleteFiles: true` also deletes a finished download's files.

### `downloader.move(id, where)` → `true`

Moves a download to the `"top"` or `"bottom"` of the queue.

### `downloader.setFiles(id, indexes)` → `true`

Changes which files of a torrent are downloaded, by their index in
`task.torrent.files`. At least one file must stay selected.

### `downloader.pauseAll()` / `downloader.resumeAll()` → `true`

Pauses every download of the user, or queues every paused one again (failed
downloads stay failed).

### `downloader.clear(which)` → number

Removes finished downloads from the list (their files stay): `"completed"`,
`"failed"` or `"finished"` (both, the default). Returns how many were removed.

### `downloader.settings()` → object

`{user, admin}` plus, for administrators, `server` and `serverStats`, and for
other users `limits = {maxConnections, torrentEnabled}`.

User settings (`user`):

| Field | Description |
|---|---|
| `folder` | Default destination folder |
| `maxActive` | Downloads running at the same time |
| `connections` | Connections per web download |
| `speedLimit` | Bytes per second over all web, FTP and SFTP downloads, `0` for no limit |
| `autoRetry` | Automatic retries after a network error |
| `conflict` | `"rename"` or `"overwrite"` |
| `seedRatio` | Upload / download ratio torrents seed to, `0.1` to `100` (lower values become `0.1`); use `noSeed` to not seed at all |
| `seedHours` | Longest seeding time, `0` for no time limit |
| `noSeed` | `true` stops torrents as soon as they are downloaded instead of seeding; turning it on also stops torrents that are seeding |
| `notify` | Send a notification when a download finishes or fails |

Server settings (`server`, administrators):

| Field | Description |
|---|---|
| `maxActive` | Downloads running at the same time over all users, `0` for no limit |
| `maxConnections` | The most connections a user may pick |
| `maxDownloadRate` | Bytes per second over everything, `0` for no limit |
| `maxUploadRate` | Torrent upload, bytes per second, `0` for no limit |
| `torrentEnabled` | Allow magnet links and `.torrent` files |
| `torrentPort` | Port the torrent client listens on |
| `torrentUpnp` | Ask the router to forward that port |
| `torrentLan` | Let trackers and web seeds be on the local network |

`serverStats` is `{running, queued, seeding, users, down, up, torrentPort,
torrentError}` over every user.

### `downloader.saveSettings(settings)` → saved settings

Saves the settings and returns them as saved: values out of range are brought
back into range, and an empty folder becomes the default.

### `downloader.saveServerSettings(settings)` → saved settings

Administrators only (`PermissionDenied` otherwise).

### The task object

| Field | Description |
|---|---|
| `id`, `kind`, `url`, `name`, `folder`, `path` | `kind` is `http`, `ftp`, `sftp` or `torrent`; a magnet link is a `torrent` with a `url`. `path` is `folder` + `name` |
| `state` | `queued`, `running`, `paused`, `seeding`, `completed` or `failed` |
| `phase` | While running: `connecting`, `metadata` (magnet waiting for the torrent's info), `downloading`, `verifying`, `moving` |
| `error` | Why it failed, or why it waits to retry (`retryAt`, unix ms) |
| `size`, `done`, `progress` | Bytes; `size` and `progress` (0 to 100) are `-1` while the size is unknown |
| `speed`, `upSpeed`, `eta` | Bytes per second; `eta` in seconds, `-1` when unknown |
| `connections` | Open connections, or connected peers of a torrent |
| `resumable` | Can continue where it stopped |
| `created`, `started`, `finished`, `order` | Unix ms; `order` is the queue position, smallest first |
| `checksum`, `checksumOk` | The expected digest and, once complete, whether it matched |
| `segments` | `[{start, end, done}]` of a multi connection download |
| `attempts` | Automatic retries used |
| `headers`, `hasLogin` | Names of the extra headers and whether a login is kept (values are never sent back) |
| `torrent` | `{infoHash, peers, seeds, uploaded, ratio, seedRatio, seedUntil, files: [{index, path, size, done, selected}]}` |

---

## backup API

Load:

```javascript
requirelib("backup");
```

The user's backups in the Backup Center ([`mod/backup`](../backup/)): list
them, see how they are doing, read their runs and snapshots, start a backup
or a check, and pause or resume one. Making, changing and restoring backups
stays in the Backup Center app, which also asks for passphrases and shows
the safety checks' questions.

Every call acts as the user running the script: they see and start only
their own backups (`backup.jobs(true)` lists everyone's for an
administrator). A backup that does not exist or belongs to someone else
throws `BackupError: no such backup`, as does any other failure; scripts
without a user, such as `init.agi`, cannot use the library.

### `backup.jobs(all)` → array

The user's backups, as the Backup Center shows them: `id`, `name`, `kind`
(`mirror`, `sync` or `versioned`), `source`, `target`, `schedule`, `paused`,
`next` (the next run), `health` (`{level, code, reason}`, level `ok`,
`warning`, `error`, `paused` or `never`), `last` (the last run), `task` (what
runs now, or null), `copies` and more. `all` is `true` to list every user's
backups, for administrators only.

```javascript
requirelib("backup");
var late = backup.jobs().filter(function (j) { return j.health.level !== "ok"; });
sendJSONResp(late.map(function (j) { return j.name + ": " + j.health.reason; }));
```

### `backup.job(id)` → object

One backup, as in `backup.jobs()`.

### `backup.run(id)` → `true`

Starts the backup now, or queues it behind the runs already going. The run
goes on after the script ends; read its result with `backup.runs(id, 1)`.

### `backup.verify(id)` → `true`

Starts a check that reads the whole backup and compares it with its records.

### `backup.pause(id)` / `backup.resume(id)` → `true`

Pauses the backup's schedule, or resumes it.

### `backup.runs(id, limit)` → array

The latest runs of the backup, newest first, at most `limit` (default 20,
at most 200): `task` (`backup`, `verify`, `repair`, `copy`, ...), `trigger`,
`status` (`ok`, `warning`, `failed`, `verified`, ...), `started`, `finished`,
`counts` (files copied, replaced, removed, ...), `error` and `warnings`.

```javascript
requirelib("backup");
var last = backup.runs(jobId, 1)[0];
sendResp(last ? last.status + " at " + last.finished : "never ran");
```

### `backup.snapshots(id)` → array

The snapshots of a versioned backup, newest first: `id`, `time`, `label`,
`source`, `host`, `pinned`, `suspect` and `stats` (files, bytes, new,
changed, removed). Throws for mirror and sync backups, which keep no
snapshots.

### `backup.status()` → object

How the user's backups are doing, counted: `{jobs, ok, warning, failing,
paused, never, running, waiting}`; `waiting` counts runs that wait for the
user to answer a safety check in the Backup Center.

```javascript
requirelib("backup");
var s = backup.status();
if (s.failing + s.waiting > 0) {
    sendResp(s.failing + " backups failing, " + s.waiting + " waiting for you");
} else {
    sendResp("All " + s.jobs + " backups are fine");
}
```

## Cluster Library

`requirelib("cluster")` exposes the ArozOS cluster to scripts. Ordinary file
access on `cluster:/` needs nothing special: `filelib` and every other
library see the mounted drive. Hook scripts read the event with `postPara("event")`
(JSON with `id`, `type`, `node`, `path`, `fileId`, `user`,
`time`, `data`). Event types: `file.created`, `file.removed`, `file.renamed`,
`replica.verified`, `replica.stale`, `node.joined`, `node.left`,
`node.online`, `node.offline`, `app.*` (custom).

### `cluster.inCluster()` → bool
### `cluster.self()` → object
This node's membership record (id, name, state, capabilities, health).
### `cluster.nodes()` → array
Every member with computed state, platform and load.
### `cluster.status()` → object
Cluster info, identity origin, metadata leader, volumes, storage and replication status.
### `cluster.stat(path)` → object
Namespace record of a `cluster:/` path with size, checksum and every copy (`locations[].nodeId`, `.state`). Requires read permission on the path.
### `cluster.list(path)` → array
Records of a directory's children.
### `cluster.setReplicas(path, n)` → bool
Admin only. Desired copies for one file; 0 falls back to the folder policy.
### `cluster.policy(folder, n)` → bool
Admin only. Desired copies for a top-level folder such as `/photos`.
### `cluster.on(types, scriptVpath)` → string
Register a hook script (run as you) for one or more event types; `types` is a string or array and supports `file.*` wildcards. Returns the hook id.
### `cluster.off(hookId)` → bool
### `cluster.hooks()` → array
### `cluster.emit(type, data)` → bool
Publish a custom event (`app.` prefix added) with a JSON-serialisable payload under 64 KB to every node.

### `cluster.jobs.submit(spec)` → string
Queue a job on the cluster. `spec` is `{name, script, args, inputs, features, nodes, timeout}`;
`script` is the vpath of an `.agi` file that defines `run(job)`. The source is
captured at submit time and runs as you on whichever node satisfies `features`
and holds most of `inputs`. `nodes` is an optional list of node ids (from
`cluster.nodes()`) that limits where the job may run; pass one id to send a
job to a specific node, for example to run something on every member. A job
whose nodes are all unavailable stays queued. Returns the job id. Worked
examples live in `examples/clusters_jobs/`.
### `cluster.jobs.status(id)` → object
The job record: `spec` and `state` (status, node, progress, log, output, error).
### `cluster.jobs.list()` → array
### `cluster.jobs.cancel(id)` → bool
### `cluster.jobs.wait(id, timeoutSec)` → object
Blocks (in Go, not in JavaScript) until the job reaches a terminal state.

### `cluster.jobs.mapreduce(spec)` → string
Queue a map/reduce job: `{name, script, dataset, args, partitionMax, features, timeout}`.
`dataset` is a glob over the cluster namespace (`*` within a folder, `**`
across folders, `?` one character). The matching files are grouped by the node
that already holds them, split into partitions of `partitionMax` files
(default 50) and mapped there; the emitted pairs are then grouped by key and
handed to one reduce task. The parent job's output is the reducer result.

A map/reduce script defines both halves:

```javascript
function mapper(files, emit) {   // files = the paths of this partition
    files.forEach(function(f){ emit(f.split(".").pop(), 1); });
}
function reducer(key, values) { return values.length; }
```

`files` are namespace paths such as `/photos/a.jpg`: put `cluster:` in front to
open one with `filelib`. Inside `mapper` and `reducer` the job object is the
global `JOB` (`JOB.args` holds the submitted `args` in every map task,
`JOB.log`, `JOB.progress`, `JOB.abortIfCancelled`). Everything the mappers emit
must fit in 8 MB.

A job script looks like this:

```javascript
function run(job) {              // job = {id, name, kind, args, inputs, node, owner}
    job.log("starting on " + job.node);
    job.progress(0.5);
    job.abortIfCancelled();
    requirelib("filelib");
    return {files: filelib.aglob(job.inputs[0] + "/*").length};
}
```

```javascript
requirelib("cluster");
if (cluster.inCluster()) {
    var rec = cluster.stat("cluster:/photos/a.jpg");
    sendResp(rec.locations.length + " copies on " + cluster.nodes().length + " nodes");
}
```

## Examples

### Background Scheduler (webapp backend)

A typical webapp has three files that work together to set up a background task.

**`./web/MyApp/backend.agi`** — called from the frontend via `ao_module_agirun`:

```javascript
requirelib("scheduler");

var APP  = "MyApp";           // matches ./web/MyApp/
var TASK = "MyApp_HourlySync";

var action = getPara("action");

if (action === "status") {
    // Report current scheduler state and persisted stats
    var TABLE = "MyApp/" + USERNAME;
    newDBTableIfNotExists(TABLE);
    var lastRun  = readDBItem(TABLE, "lastRun");
    var runCount = parseInt(readDBItem(TABLE, "runCount") || "0", 10);
    sendJSONResp({
        hasPermission: scheduler.hasPermission(),
        registered:    scheduler.registered(TASK, APP),
        lastRun:       lastRun  || null,
        runCount:      runCount
    });

} else if (action === "register") {
    if (!scheduler.hasPermission()) {
        sendResp("no_permission");
    } else if (scheduler.registered(TASK, APP)) {
        sendResp("already_registered");
    } else {
        var ok = scheduler.register(TASK, APP, 3600, "Hourly sync for MyApp");
        sendResp(ok ? "ok" : "error");
    }

} else if (action === "unregister") {
    scheduler.unregister(TASK);
    sendOK();

} else {
    sendJSONResp({error: "unknown action"});
}
```

**`./web/MyApp/cron.agi`** — executed by the scheduler at each interval:

```javascript
// Runs with the permissions of the user who approved the task.
// USERNAME, EXECUTION_ID and all standard globals are available.

var TABLE = "MyApp/" + USERNAME;
newDBTableIfNotExists(TABLE);

// Persist a timestamp and run counter for the frontend to display
writeDBItem(TABLE, "lastRun", new Date().toISOString());
var count = parseInt(readDBItem(TABLE, "runCount") || "0", 10);
writeDBItem(TABLE, "runCount", String(count + 1));

// EXECUTION_ID is a UUIDv4 unique to this invocation — appears in scheduler logs
console.log("MyApp tick [" + EXECUTION_ID + "] user=" + USERNAME + " run=" + (count + 1));

sendOK();
```

**`./web/MyApp/index.html`** — frontend snippet that requests permission and polls stats:

```html
<script src="../script/ao_module.js"></script>
<script>
var APP  = "MyApp";
var TASK = "MyApp_HourlySync";

function checkStatus() {
    ao_module_agirun("MyApp/backend.agi", {action: "status"}, function(data) {
        document.getElementById('last-run').textContent =
            data.lastRun ? new Date(data.lastRun).toLocaleString() : "Never";
        document.getElementById('run-count').textContent = data.runCount;
        if (!data.registered && data.hasPermission) {
            document.getElementById('btn-enable').style.display = '';
        }
    });
}

function enableScheduler() {
    ao_module_requestSchedulerPermission({
        appName:     APP,
        appIcon:     APP + "/img/icon.png",
        taskName:    TASK,
        scriptName:  "cron.agi",   // filename inside ./web/MyApp/
        interval:    3600,         // seconds
        description: "Hourly sync for MyApp."
    }, function(result) {
        if (result && result.allowed) checkStatus();
    });
}

checkStatus();
setInterval(checkStatus, 30000);
</script>
```

This documentation covers all available AGI APIs with practical examples. For more advanced usage, refer to the existing module implementations in the system.
## Notes and Caveats

- A function that fails throws a named error and logs it (see [Errors](#errors)); yes/no answers such as `filelib.fileExists` still return `false`. Scripts written for AGI 3.x that test a result for `false` or `null` to detect failure must catch the error instead.
- `git` and `email` report failures in their result objects (`{success: false, error}`) and log them, rather than throwing.
- Admin-only APIs (`userExists`, `createUser`, `removeUser`, `sysinfo.getProcesses`, `audio`) throw for other users; check `userIsAdmin()` first when a script serves both.
- Errors from background work (`execd`, `websocket.onMessage`, `audio` with `wait: false`) are only logged: there is no script left to catch them.
