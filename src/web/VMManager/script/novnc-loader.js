/*
    novnc-loader.js

    noVNC ships as ES modules. This module only imports its RFB class and
    hands it to console.js, which is a plain script like the rest of the app.
*/
import RFB from "./novnc/core/rfb.js";

window.NoVNCRFB = RFB;
window.dispatchEvent(new Event("novnc-ready"));
