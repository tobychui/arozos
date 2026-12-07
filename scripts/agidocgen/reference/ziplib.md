---
title: ziplib
section: ziplib
order: 160
---

Entry names come from whoever made the archive, so no extraction call writes
outside `destDir`. An entry with `..` in its path, or with a name the server
cannot create, is skipped, and links are never created (in a tar, a hard link
to a file extracted before it becomes a copy). Skipped entries are noted in the
system log; the rest are extracted as usual.

The `create...` calls and `addFileToZip` throw when two files would have the
same path inside the archive (one source given twice, two files of one name, or a
file named like a folder), and nothing is written. Two folders of one name are
merged as long as their files differ.

## `ziplib.extractZipFile(src, destDir)`
```javascript
ziplib.extractZipFile("user:/a.zip", "user:/out/");
```

## `ziplib.createZipFile(sourcesArrayOrString, outputZip)`
```javascript
ziplib.createZipFile(["user:/a.txt", "user:/b.txt"], "user:/bundle.zip");
```

## `ziplib.createTarFile(sourcesArrayOrString, outputTar)`
```javascript
ziplib.createTarFile(["user:/folder"], "user:/bundle.tar");
```

## `ziplib.extractTarFile(srcTar, destDir)`
```javascript
ziplib.extractTarFile("user:/bundle.tar", "user:/out/");
```

## `ziplib.createTarGzFile(sourcesArrayOrString, outputTarGz)`
```javascript
ziplib.createTarGzFile(["user:/folder"], "user:/bundle.tar.gz");
```

## `ziplib.extractTarGzFile(srcTarGz, destDir)`
```javascript
ziplib.extractTarGzFile("user:/bundle.tar.gz", "user:/out/");
```

## `ziplib.createGzFile(srcFile, outputGz)`
```javascript
ziplib.createGzFile("user:/a.log", "user:/a.log.gz");
```

## `ziplib.extractGzFile(srcGz, outputFile)`
```javascript
ziplib.extractGzFile("user:/a.log.gz", "user:/a.log");
```

## `ziplib.isValidZipFile(vpath)`
Checks whether archive format is recognizable.

```javascript
var ok = ziplib.isValidZipFile("user:/a.zip");
```

## `ziplib.listZipFileContents(zipPath)`
Returns JSON tree string.

```javascript
var tree = JSON.parse(ziplib.listZipFileContents("user:/a.zip"));
```

## `ziplib.listZipFileDir(zipPath, dirPathInZip)`
Returns immediate child names array.

```javascript
var items = ziplib.listZipFileDir("user:/a.zip", "docs");
```

## `ziplib.getFileFromZip(zipPath, filePathInZip)`
Extracts one file to `tmp:/` and returns that virtual path.

```javascript
var tmp = ziplib.getFileFromZip("user:/a.zip", "docs/readme.txt");
```

## `ziplib.getCompressFileType(vpath)`
Returns one of `zip`, `7z`, `rar`, `tar`, `tar.gz`, `gz`, `unknown`.

```javascript
var t = ziplib.getCompressFileType("user:/a.tgz");
```

## `ziplib.extractAnyFile(srcArchive, destDir)`
Auto-detects format and extracts.

```javascript
ziplib.extractAnyFile("user:/archive.any", "user:/out/");
```

## `ziplib.createAnyZipFile(sourcesArrayOrString, outputPath, format)`
`format`: `zip`, `tar`, `tar.gz` (`tgz`), `gz`.

```javascript
ziplib.createAnyZipFile(["user:/folder"], "user:/bundle.tar.gz", "tar.gz");
```

## `ziplib.extractPartialZip(archivePath, paths, destDir)`
Extracts selected files or folders of a zip, 7z or RAR archive. `paths` is an
array of paths inside the archive: a folder keeps its own name, a file lands
directly in `destDir`, and `[""]` extracts everything. Existing files are
overwritten.

```javascript
ziplib.extractPartialZip("user:/archive.zip", ["docs/", "readme.txt"], "user:/out/");
```

## `ziplib.getZipFileInfo(archivePath)`
Returns counts and sizes of a zip, 7z or RAR archive as a JSON string:
`{ fileCount, dirCount, totalUncompressedSize, totalCompressedSize }`.
`dirCount` counts the folder entries stored in the archive, which some archives
leave out. `totalCompressedSize` is 0 for 7z.

```javascript
var info = JSON.parse(ziplib.getZipFileInfo("user:/archive.zip"));
console.log(info.fileCount + " files");
```

## `ziplib.addFileToZip(zipPath, sourcePath)`
Adds a file or folder to an existing zip, which is rebuilt. A folder goes in
under its own name, without its empty folders. Throws, leaving the zip
unchanged, when the zip already has a file at one of the new paths.

```javascript
ziplib.addFileToZip("user:/bundle.zip", "user:/notes.txt");
```

## RAR support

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

## 7z support (extensions on ziplib)

The following functions are registered alongside the standard ziplib functions and
operate on `.7z` archives. Load `ziplib` with `requirelib("ziplib")` as normal.

## `ziplib.extract7zFile(src, destDir)` → bool
Extracts all files from a 7z archive to `destDir`.

```javascript
requirelib("ziplib");
ziplib.extract7zFile("user:/archive.7z", "user:/out/");
```

## `ziplib.list7zFileDir(src, dirPathIn7z)` → string[]
Lists immediate children of a directory inside a 7z archive.
Directories are returned with a trailing `/`.

```javascript
requirelib("ziplib");
var items = ziplib.list7zFileDir("user:/archive.7z", "docs");
```

## `ziplib.list7zFileContents(src)` → string (JSON tree)
Returns the full contents of a 7z archive as a JSON tree (same schema as
`listZipFileContents`).

```javascript
requirelib("ziplib");
var tree = JSON.parse(ziplib.list7zFileContents("user:/archive.7z"));
```

## `ziplib.getFileFrom7z(src, filePathIn7z)` → string (vpath)
Extracts a single file from a 7z archive to `tmp:/` and returns its virtual path.

```javascript
requirelib("ziplib");
var tmp = ziplib.getFileFrom7z("user:/archive.7z", "docs/readme.txt");
```

## `ziplib.extractPartial7z(src, paths, destDir)` → bool
Extracts selected files or folders from a 7z archive.
`paths` may be a JS array or a JSON string array.
For folder selections the parent prefix is stripped; for file selections the file
is placed flat in `destDir` (matching `extractPartialZip` semantics).

```javascript
requirelib("ziplib");
ziplib.extractPartial7z("user:/archive.7z", ["docs/", "README.md"], "user:/out/");
```

## `ziplib.get7zFileInfo(src)` → string (JSON)
Returns metadata about a 7z archive:
`{ fileCount, dirCount, totalUncompressedSize, totalCompressedSize }`.
`totalCompressedSize` is always `0` because 7z uses solid compression.

```javascript
requirelib("ziplib");
var info = JSON.parse(ziplib.get7zFileInfo("user:/archive.7z"));
console.log(info.fileCount + " files, " + info.totalUncompressedSize + " bytes");
```
