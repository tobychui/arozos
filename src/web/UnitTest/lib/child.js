/*
    child.js

    Started by core.execd.js with execd(). It writes what it got to the file
    named by the payload.
*/

requirelib("filelib");
filelib.writeFile(PARENT_PAYLOAD, PARENT_DETACHED + " " + PARENT_PAYLOAD);
