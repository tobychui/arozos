/*
    Agents: who may do what

    canUseTerminal    the shell and AGI scripts are what the Terminal app
                      offers, so they need access to it, and it must not be
                      disabled
    requireJSON       refuses anything but a JSON body. Another site can make
                      a browser post a form with the user's cookies, but not
                      JSON without asking this server first.
    progressFile      where a script that run.agi runs says how far it is
    newTicket,        a ticket is read through such a JSON request and used
    useTicket         once to open the WebSocket, which has no such protection
*/

var AgentAccess = (function () {
    var TABLE = "Agents", LIFETIME = 60;     // seconds

    // The live list: modules that are loaded, not disabled, and open to this
    // user. (LOADED_MODULES is older than the apps, it holds none of them.)
    function canUseTerminal() {
        requirelib("appdata");
        return appdata.getModuleList().some(function (m) { return m.Name === "Terminal"; });
    }

    function requestBody() {
        if (typeof POST_data !== "string") return null;
        try {
            var v = JSON.parse(POST_data);
            return v && typeof v === "object" && !Array.isArray(v) ? v : null;
        } catch (e) { return null; }
    }

    // "" for an id that is none
    function progressFile(id) { return typeof id === "string" && /^[a-z0-9]{8,40}$/.test(id) ? "tmp:/Agents/progress-" + id + ".json" : ""; }

    function key(ticket) { return "ticket/" + USERNAME + "/" + ticket; }

    function now() { return Math.floor(Date.now() / 1000); }

    function newTicket() {
        // the ones that were never used
        var all = listDBTable(TABLE) || {}, mine = "ticket/" + USERNAME + "/";
        for (var k in all) {
            if (k.indexOf(mine) === 0 && !(parseInt(String(all[k]).replace(/"/g, ""), 10) > now())) deleteDBItem(TABLE, k);
        }
        writeDBItem(TABLE, key(EXECUTION_ID), String(now() + LIFETIME));
        return EXECUTION_ID;
    }

    function useTicket(ticket) {
        if (typeof ticket !== "string" || !/^[0-9a-f-]{36}$/i.test(ticket)) return false;
        var until = parseInt(readDBItem(TABLE, key(ticket)), 10);
        deleteDBItem(TABLE, key(ticket));
        return until > now();
    }

    return {canUseTerminal: canUseTerminal, requestBody: requestBody, progressFile: progressFile, newTicket: newTicket, useTicket: useTicket};
})();
