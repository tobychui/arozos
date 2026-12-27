---
title: Core
section: core
order: 10
---

## Response functions

### `sendResp(content)`
Sets `HTTP_RESP`.

```javascript
sendResp("done");
```

### `echo(content)`
Appends text to current `HTTP_RESP`.

```javascript
echo("Hello ");
echo("World");
```

### `sendOK()`
Sets response to `ok`.

```javascript
sendOK();
```

### `sendJSONResp(objectOrJsonString)`
Sets `HTTP_HEADER = application/json` and writes JSON response.

```javascript
sendJSONResp({ success: true, items: [1, 2, 3] });
```


## Module and scheduling

### `registerModule(jsonConfigString)`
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

### `registerExtensionIcon(ext, iconPath)`
Sets the icon the File Manager shows for files with this extension when it
cannot draw a thumbnail of them, for example for the project files of your own
app. Call it from `init.agi`, next to `registerModule`. `ext` may start with a
dot, `iconPath` is relative to the folder of the module, and the last call for
an extension counts. Throws `AGIError` when one of them is missing.

```javascript
registerExtensionIcon(".myproj", "img/file_icon.png");
```

### `addNightlyTask(scriptPath)`
Adds a valid AGI script to nightly task list.

```javascript
addNightlyTask("MyApp/nightly.agi");
```

## Utility and flow

### `includes(scriptName)`
Loads and executes another script relative to current script directory.

```javascript
includes("helpers.js");
```

### `delay(ms)`
Sleeps for milliseconds.

```javascript
delay(500);
```

### `exit()`
Stops script execution.

```javascript
if (!userIsAdmin()) exit();
```

### `execd(scriptName, payload)`
Executes another script asynchronously.

```javascript
execd("worker.agi", JSON.stringify({ job: "thumbs" }));
```

### Deprecated (kept for compatibility)

- `requirepkg(...)` -> deprecated in AGI v3
- `execpkg(...)` -> deprecated in AGI v3
- `decodeVirtualPath(...)` -> deprecated
- `decodeAbsoluteVirtualPath(...)` -> deprecated
- `encodeRealPath(...)` -> deprecated
