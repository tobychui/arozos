/*
	Photo Studio - small file jobs the page cannot do itself

	Parameters:
	  action = "exists", path   - { exists: true | false }
	  action = "drop", path     - removes a working file this app put on tmp:/
	  action = "read", name     - the text of a preset file of the user
	  action = "write", name, data
	  action = "remove", name   - deletes a preset file
*/

requirelib("filelib");

var HOME = "user:/.appdata/Photo Studio/";

function reply(o) {
	sendJSONResp(JSON.stringify(o));
}

//Preset files have plain names, so nothing outside of the folder is reached
function presetPath(name) {
	if (!/^[a-z0-9][a-z0-9_-]{0,60}\.json$/.test(String(name))) {
		return null;
	}
	return HOME + name;
}

function main() {
	if (typeof(action) == "undefined") {
		reply({ error: "action parameter is required" });
		return;
	}

	if (action == "exists") {
		if (typeof(path) == "undefined") {
			reply({ error: "path parameter is required" });
			return;
		}
		reply({ exists: filelib.fileExists(path) === true });
		return;
	}

	if (action == "drop") {
		//Only the working files of this app, which carry its name
		if (typeof(path) == "undefined" || !/^tmp:\/photostudio-[A-Za-z0-9_-]+\.[a-z0-9]+$/.test(String(path))) {
			reply({ error: "this file cannot be removed here" });
			return;
		}
		if (filelib.fileExists(path)) {
			filelib.deleteFile(path);
		}
		reply({ ok: true });
		return;
	}

	if (action == "read" || action == "write" || action == "remove") {
		var p = typeof(name) == "undefined" ? null : presetPath(name);
		if (p === null) {
			reply({ error: "this name is not allowed" });
			return;
		}
		if (action == "read") {
			reply({ data: filelib.fileExists(p) ? filelib.readFile(p) : "" });
			return;
		}
		if (action == "remove") {
			if (filelib.fileExists(p)) {
				filelib.deleteFile(p);
			}
			reply({ ok: true });
			return;
		}
		if (typeof(data) == "undefined" || data.length > 24 * 1024 * 1024) {
			reply({ error: "data is missing or too large" });
			return;
		}
		try {
			JSON.parse(data);
		} catch (e) {
			reply({ error: "data is not valid JSON" });
			return;
		}
		if (!filelib.fileExists(HOME)) {
			filelib.mkdir(HOME);
		}
		filelib.writeFile(p, data);
		reply({ ok: true });
		return;
	}

	reply({ error: "unknown action: " + action });
}

main();
