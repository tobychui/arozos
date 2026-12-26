/*
    Agents: MCP client

    Speaks the Model Context Protocol to a server through a transport, a
    function that takes a JSON-RPC message and returns the answer.  The
    Terminal's server runs in the same VM, so its transport is a function
    call; see Terminal/backend/mcp/server.js.

        var client = AgentMCP.connect(function (msg) { return server.handle(msg); });
        client.tools                       tool definitions, for the model
        client.call("bash", {command: "ls"})   {text, ok, data}
*/

var AgentMCP = (function () {
    var PROTOCOL = "2025-06-18";

    function connect(transport) {
        var nextId = 1;

        function request(method, params) {
            var id = nextId++;
            var answer = transport({jsonrpc: "2.0", id: id, method: method, params: params || {}});
            if (!answer || answer.id !== id) throw new Error("the tool server did not answer");
            if (answer.error) throw new Error(answer.error.message || "the tool server reported an error");
            return answer.result;
        }

        var info = request("initialize", {
            protocolVersion: PROTOCOL,
            capabilities: {},
            clientInfo: {name: "arozos-agents", version: "1.0.0"}
        });
        transport({jsonrpc: "2.0", method: "notifications/initialized"});

        // The format the chat API wants
        var tools = request("tools/list").tools.map(function (t) {
            return {type: "function", "function": {name: t.name, description: t.description, parameters: t.inputSchema}};
        });

        return {
            info: info.serverInfo,
            tools: tools,
            has: function (name) { return tools.some(function (t) { return t["function"].name === name; }); },
            call: function (name, args) {
                var r = request("tools/call", {name: name, arguments: args});
                var text = (r.content || []).map(function (c) {
                    return c.type === "text" ? c.text : "[" + c.type + " content]";
                }).join("\n");
                return {text: text, ok: !r.isError, data: r.structuredContent || null};
            }
        };
    }

    return {connect: connect};
})();
