---
title: filelib
section: filelib
order: 100
---

A function that fails throws `FileLibError` (`PermissionDenied` for a path the
user may not read or write), so wrap calls that may fail in `try` / `catch`.
`fileExists` and `isDir` answer `false` for a path that does not exist.

## `filelib.writeFile(vpath, content)`
```javascript
filelib.writeFile("user:/notes.txt", "hello");
```

## `filelib.readFile(vpath)`
```javascript
var t = filelib.readFile("user:/notes.txt");
```

## `filelib.deleteFile(vpath)`
```javascript
filelib.deleteFile("user:/notes.txt");
```

## `filelib.walk(vpath, mode)`
`mode`: `all`, `file`, `folder`

```javascript
var allFiles = filelib.walk("user:/", "file");
```

## `filelib.glob(pattern, sortMode)`
`sortMode` supports default and user modes from FS sort settings.

```javascript
var list = filelib.glob("user:/Desktop/*.jpg", "default");
```

## `filelib.aglob(pattern, sortMode)`
`*` and `?` also work in folder names, and `**` stands for any number of folders,
also none. Hidden files and folders are left out. Cannot list the drives (`/`).

```javascript
//PNG files on the Desktop and in every folder below it
var list = filelib.aglob("user:/Desktop/**/*.png", "default");
//In the folders directly on the Desktop only
var oneLevel = filelib.aglob("user:/Desktop/*/*.png", "default");
```

## `filelib.readdir(vpath, sortMode, showHidden)`
Returns array of objects: `{Filename, Filepath, Ext, Filesize, Modtime, IsDir}`.
Hidden entries (names starting with `.`, such as the `.metadata` folders) are
left out unless `showHidden` is `true`.

```javascript
var entries = filelib.readdir("user:/Desktop", "default");
var everything = filelib.readdir("user:/Desktop", "default", true);
```

## `filelib.filesize(vpath)`
```javascript
var size = filelib.filesize("user:/movie.mp4");
```

## `filelib.fileExists(vpath)`
```javascript
if (filelib.fileExists("user:/a.txt")) sendOK();
```

## `filelib.isDir(vpath)`
```javascript
if (filelib.isDir("user:/Desktop")) sendOK();
```

## `filelib.mkdir(vpath)`
```javascript
filelib.mkdir("user:/newfolder");
```

## `filelib.md5(vpath)`
```javascript
var hash = filelib.md5("user:/a.txt");
```

## `filelib.sha256(vpath)`
SHA-256 of the file as lowercase hex, streamed on the server.

```javascript
var hash = filelib.sha256("user:/setup.iso");
```

## `filelib.mtime(vpath, parseToUnix)`
`parseToUnix=true` returns Unix timestamp; otherwise formatted string.

```javascript
var ts = filelib.mtime("user:/a.txt", true);
```

## `filelib.rootName(vpath)`
Returns storage root display name.

```javascript
var root = filelib.rootName("user:/Desktop/a.txt");
```

## `filelib.readBinaryFile(vpath, encoding)`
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

## `filelib.writeBinaryFile(vpath, content, encoding)`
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

## `filelib.copy(src, dest, overwrite)`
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

## `filelib.rename(src, dest, overwrite)`
Moves a file or folder to `dest`, the full path it gets. On one drive it is a
rename, however large the folder; across drives it is a copy, then `src` is
removed. Something already at `dest` is an error, except a file when
`overwrite` is `true`. The root of a drive cannot be moved. Needs write access
to both paths.

```javascript
filelib.rename("user:/draft.txt", "user:/Documents/final.txt");
```

## `filelib.readRange(vpath, offset, length, encoding)`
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

## `filelib.appendFile(vpath, content, encoding)`
Adds `content` to the end of a file, creating it when it is not there (its
folder must exist). `encoding` is `"text"` (the default), `"hex"` or
`"base64"`.

```javascript
filelib.appendFile("user:/log.txt", new Date().toISOString() + " started\n");
```

## `filelib.setMtime(vpath, unixSeconds)`
Sets the modification time of an existing file or folder, in seconds since
1970 (fractions allowed). Throws `FileLibError` when the path does not exist or
the drive cannot store times.

```javascript
filelib.setMtime("user:/a.txt", Date.now() / 1000);
```
