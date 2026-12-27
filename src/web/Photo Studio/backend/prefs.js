/*
	Photo Studio - Per-user preference storage

	Keeps the editor preferences (panels, view options, recent files, colour
	swatches, tool options) in the system database so they follow the user to any browser.

	Parameters:
	  action = "get"            - return the stored preference JSON
	  action = "set", data=JSON - store the given preference JSON
*/

function reply(o) {
	sendJSONResp(JSON.stringify(o));
}

function main() {
	if (typeof(action) == "undefined") {
		reply({ error: "action parameter is required" });
		return;
	}

	//Make sure the table exists even if init.agi has not run yet
	newDBTableIfNotExists("Photo Studio");
	var key = "prefs/" + USERNAME;

	if (action == "get") {
		var stored = readDBItem("Photo Studio", key);
		if (stored == false || stored == "") {
			reply({});
		} else {
			//stored is already a JSON string
			sendJSONResp(stored);
		}
	} else if (action == "set") {
		if (typeof(data) == "undefined") {
			reply({ error: "data parameter is required" });
			return;
		}
		if (data.length > 1024 * 1024) {
			reply({ error: "data is too large" });
			return;
		}

		//Only valid JSON is stored
		try {
			JSON.parse(data);
		} catch (e) {
			reply({ error: "data is not valid JSON" });
			return;
		}

		writeDBItem("Photo Studio", key, data);
		reply({ ok: true });
	} else {
		reply({ error: "unknown action: " + action });
	}
}

main();
