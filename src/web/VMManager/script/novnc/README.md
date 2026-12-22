# noVNC (vendored)

The VM screen of the VM Manager uses the noVNC core library, copied unchanged
from the noVNC v1.7.0 release (https://github.com/novnc/noVNC/releases/tag/v1.7.0):

- `core/` - noVNC core, MPL-2.0 (`LICENSE.MPL-2.0`, `LICENSE.txt`, `AUTHORS`)
- `vendor/pako/` - pako zlib port, MIT (`vendor/pako/LICENSE`)

Only these two folders are used; the noVNC app, styles, images and fonts are
not included. To update, replace both folders with the ones of a newer
release and keep the import paths (`core/inflator.js` imports
`../vendor/pako/lib/zlib/...`).
