/*
    mcp.enable.js
    Switching an MCP server off and on again for the user
    @needs mcp
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("mcp");
    var first = mcp.servers()[0];
    if (!first) {
        t.skip("There is no MCP server to use");
    }
    function isOn() {
        return mcp.servers().filter(function (s) { return s.id === first.id; })[0].enabled;
    }
    t.cleanup("Switch of " + first.id, function () {
        if (first.enabled) { mcp.enable(first.id); } else { mcp.disable(first.id); }
        return false;
    });
    t.equal("enable() answers true", mcp.enable(first.id), true);
    t.equal("It is on", isOn(), true);
    t.equal("disable() answers true", mcp.disable(first.id), true);
    t.equal("It is off", isOn(), false);
    t.throws("A server that is not there", function () {
        mcp.enable("no such server");
    }, "MCPError");
});
