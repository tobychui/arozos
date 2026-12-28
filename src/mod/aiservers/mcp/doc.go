// Package mcp connects ArozOS to MCP (Model Context Protocol) servers, whose
// tools an AI model can use.
//
// Client talks to one server over HTTP. Manager keeps the list of servers:
// global ones, which administrators add for everybody, and private ones,
// which belong to the user who added them. It knows which of them a user has
// switched on, keeps the connections and puts the tools of several servers
// into one list for a model (Toolset).
//
// A private server of a user who is not an administrator cannot be on the
// local network (mod/netguard), and nobody but an administrator sees the
// address or the key of a global server.
//
// Users: the AGI libraries mcp and llm (mod/agi) and System Settings > AI
// Integration > MCP Servers (src/mcp.go).
package mcp
