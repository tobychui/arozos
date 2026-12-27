---
title: imagelib
section: imagelib
order: 110
---

## `imagelib.getImageDimension(vpath)`
Returns `[width, height]`.

```javascript
var dim = imagelib.getImageDimension("user:/img.jpg");
```

## `imagelib.resizeImage(src, dest, width, height)`
```javascript
imagelib.resizeImage("user:/img.jpg", "user:/img_small.jpg", 800, 600);
```

## `imagelib.resizeImageBase64(src, width, height, format)`
Returns data URL string.

```javascript
var b64 = imagelib.resizeImageBase64("user:/img.jpg", 320, 240, "jpeg");
```

## `imagelib.cropImage(src, dest, x, y, width, height)`
```javascript
imagelib.cropImage("user:/img.jpg", "user:/crop.jpg", 10, 10, 200, 200);
```

## `imagelib.loadThumbString(vpath)`
Returns cached thumbnail base64 string.

```javascript
var thumb = imagelib.loadThumbString("user:/img.jpg");
```

## `imagelib.hasExif(vpath)`
Reads JPEG, TIFF based RAW and HEIC / HEIF (iPhone) photos.

```javascript
if (imagelib.hasExif("user:/img.jpg")) echo("has exif");
```

## `imagelib.getExif(vpath)`
Returns JSON string. JPEG, TIFF based RAW and HEIC / HEIF photos.

```javascript
var exif = JSON.parse(imagelib.getExif("user:/img.jpg"));
```

## `imagelib.rawToJPEG(src, dest)`
Turns a RAW photo (ARW, CR2, DNG, NEF, RAF, ORF) into a JPEG in full size.
It takes the JPEG the camera put into the file, which is not compressed again;
a DNG without a large one is developed. `dest` must end in `.jpg` or
`.jpeg`. Returns `true`, and throws `ImageLibError` when `src` is not a
supported RAW photo.

```javascript
imagelib.rawToJPEG("user:/Photo/DSC0001.arw", "user:/Photo/DSC0001.jpg");
```

## `imagelib.renderPreview(src, dest, maxWidth, maxHeight)`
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
