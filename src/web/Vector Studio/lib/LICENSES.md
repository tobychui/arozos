# Third-party libraries

| File | Project | Version | License |
|------|---------|---------|---------|
| `pdfjs/pdf.js`, `pdfjs/pdf.worker.js` | [pdf.js](https://github.com/mozilla/pdf.js) | 2.7.570 | Apache-2.0, see `pdfjs/LICENSE` |
| `pdfjs/cmaps/` | [Adobe CMap resources](https://github.com/adobe-type-tools/cmap-resources) | as shipped with pdf.js | BSD-3-Clause, see `pdfjs/cmaps/LICENSE` |
| `pdf-lib.min.js` | [pdf-lib](https://github.com/Hopding/pdf-lib) | as vendored by Office | MIT |
| `fontkit.umd.min.js` | [@pdf-lib/fontkit](https://github.com/Hopding/fontkit) | as vendored by Office | MIT |

All of them are permissive licenses that allow redistribution with ArozOS.
The files are copies of the ones other ArozOS apps use, kept here so that this
app does not depend on another web app's folder. `package.json` only tells Node
that the files in this folder are no ES modules.
