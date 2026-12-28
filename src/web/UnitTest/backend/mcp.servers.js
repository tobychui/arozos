/*
    mcp.servers.js
    The MCP servers of the user, without their addresses
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("mcp");
    var servers = mcp.servers();
    t.ok("A list comes back", servers instanceof Array);
    servers.forEach(function (s) {
        t.ok("Id, name and scope of " + s.id, !!s.id && !!s.name && (s.scope === "global" || s.scope === "private"));
        t.ok("Whether it is switched on", typeof s.enabled === "boolean");
        t.ok("No address or key", s.url === undefined && s.token === undefined && s.headers === undefined);
    });
    t.throws("A server that is not there", function () {
        mcp.tools("no such server");
    }, "MCPError");
    t.log(servers);
});
