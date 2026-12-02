---
title: filelib
section: filelib
order: 100
---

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
Advanced glob.

```javascript
var list = filelib.aglob("user:/Desktop/**/*.png", "default");
```

## `filelib.readdir(vpath, sortMode)`
Returns array of objects: `{Filename, Filepath, Ext, Filesize, Modtime, IsDir}`.

```javascript
var entries = filelib.readdir("user:/Desktop", "default");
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

## `filelib.readBinaryFile(vpath)`
Returns the file content as a lowercase hex string (two characters per byte), or
`null` if the file does not exist. The whole file is loaded into memory, so keep
it to small files.

```javascript
var hex = filelib.readBinaryFile("user:/icon.png");
var firstByte = parseInt(hex.substr(0, 2), 16);
```

## `filelib.writeBinaryFile(vpath, hexContent)`
Decodes a hex string (upper or lower case, even length) and writes the bytes to
the file, replacing it if it exists. Returns `false` if the hex is invalid or the
write fails.

```javascript
filelib.writeBinaryFile("user:/magic.bin", "89504e470d0a1a0a");
```
