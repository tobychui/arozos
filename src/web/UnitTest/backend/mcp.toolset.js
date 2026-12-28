/*
    mcp.toolset.js
    The tools of the MCP servers that are switched on. None of them is run.
    @needs mcp
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("mcp");
    t.equal("No servers, no tools", mcp.toolset([]).definitions.length, 0);
    var missing = mcp.toolset(["no such server"]);
    t.equal("A server that is not there is reported", missing.failed.length === 1 && missing.failed[0].code, "notfound");

    var set = mcp.toolset();
    t.log(set.failed);
    if (set.definitions.length === 0) {
        t.skip("No MCP server is switched on, or none has tools");
    }
    var name = set.definitions[0]["function"].name, it = set.tools[name];
    t.ok("Names every model accepts", /^[A-Za-z0-9_-]{1,64}$/.test(name));
    t.ok("Every tool has a server", !!it && !!it.server && !!it.tool);
    t.equal("The arguments are an object", set.definitions[0]["function"].parameters.type, "object");
    t.ok("tools() knows it too", mcp.tools(it.server).some(function (tool) { return tool.name === it.tool; }));
    t.throws("call() refuses a tool that is not there", function () {
        mcp.call(it.server, "no such tool");
    }, "MCPError");
    t.log(set.definitions.map(function (d) { return d["function"].name; }));
});
