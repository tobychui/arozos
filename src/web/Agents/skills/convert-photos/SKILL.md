---
name: Convert photos
description: Turn HEIC (iPhone), RAW, WebP or PNG photos into JPEG or PNG, and make pictures smaller, one file or many.
---
Run convert.agi with skill_run. It takes many photos at once.

args:
- input: a photo, a folder, or a list of them, with whole paths such as `user:/Photo/IMG_1.heic`
- output: the folder for the new pictures. For a single photo it can be a file ending in .jpg or .png. Leave it out to put them beside the originals.
- format: `jpg` (default) or `png`
- maxSide: the longest side in pixels, for example 1920. Pictures are never made larger. Leave it out to keep the size.
- overwrite: true to replace existing pictures, only when the user wants that

It reads jpg, png, webp, gif, heic, heif and camera RAW (dng, cr2, cr3, nef, arw, raf, orf, rw2). It turns photos upright. A single call stops after about 200 photos and lists what is left: call it again with those.

Good to know:
- The new files hold only the picture. The date taken, place and camera data stay in the original, so keep the original unless the user says otherwise, and mention this once.
- jpg for photos, png for screenshots and drawings.
- 1920 suits screens and messages, 1280 is small enough for mail.
