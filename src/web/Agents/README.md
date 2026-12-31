# Agents

One app for chatting with an AI model and for letting it work on the server,
with a terminal, scripts, the system settings, memory and skills. It replaced
the apps AI Chat and AGI Forge. The AI server is the one set in System
Settings > AI Integration > AI Model (Ollama and other OpenAI compatible ones,
LM Studio, OpenAI with its Codex models, or Anthropic).

## What it does

- **Chat** with a model and thinking level per message, attachments (upload,
  drop, paste, or a file on ArozOS), editing and answering again.
- **Tools**: `bash` (the Terminal over MCP), `read_file`, `write_file`,
  `edit_file`, `open_file` (shows a file to the user in its default app),
  `run_agi` (an AGI script in a VM of its own), `agi_docs`, and the memory and
  skill tools. They run with the permissions of the user.
- **Web**: `web_search` asks DuckDuckGo, `web_fetch` reads a page as Markdown
  (`http.readPage`). There is no browser: scripts of a page do not run.
- **MCP servers**: the tools of servers added in System Settings > AI
  Integration > MCP Servers. The plug button of the composer picks the ones a
  chat uses; Settings has the ones new chats begin with.
- **Ready-made skills** (`skills/`): documents to PDF and other formats, video
  and audio with ffmpeg, photos, text in pictures, shortcuts to JSON, tidying a
  folder, the weather. `convert_document` and `skill_run` are the tools behind
  them.
- **Long chats** are compacted: before a chat gets too long for the model, its
  older messages are summed up. The ring beside the model name shows how full
  the model is, and its menu compacts at once.
- **System settings**: `settings_docs`, `settings_read`, `settings_change` and
  `settings_open` (a button to a page of System Settings), see below.
- **Permission**: *Ask first* looks around freely and asks before a change
  (`backend/lib/approval.js` decides), *Auto run* only asks about settings that
  affect the server or other people, *Chat only* has no tools.
- **Terminal panel**: the same shell the agent uses, so `cd` is shared.
- **Memory** (notes) and **skills** (instructions with files) that later chats
  use; the user can edit both.
- **Private chats** are never saved. They have no memory, only the skills (read
  only) and MCP servers the user picked, no `run_agi`, and can look at settings but not
  change them.

Whoever has no access to the Terminal module gets the file, memory and skill
tools but neither `bash` nor `run_agi`.

## Files

```
init.agi              registers the module
index.html, css/      the page
locale/agents.json    translations, the English text is the key
img/                  icon.svg, and desktop_icon.png drawn from it
js/i18n.js            T("English text", values), picks the language
js/icons.js           SVG icons and el(), which builds DOM (never innerHTML)
js/markdown.js        Markdown to DOM nodes, code colours
js/api.js             requests and the WebSocket
js/settings.js        the requests of the settings tools
js/convert.js         convert_document: an Office editor in a hidden frame
js/chat.js            one conversation: messages, tool cards, permission
js/terminal.js        the terminal panel
js/views.js           Skills, Memory, Settings
js/app.js             sidebar, composer, menus, switching
backend/agent.agi     WebSocket: a conversation (protocol: lib/agent.js)
backend/api.agi       everything else the page asks for, JSON
backend/run.agi       runs the script of run_agi and skill_run
backend/lib/          agent (the loop), tools, mcp (client), prompt,
                      servers (tools of MCP servers), approval, guard
                      (private chats), store, access,
                      settings (what the settings tools can do), web
                      (web_fetch), search (web_search), convert (which Office
                      app reads and writes what), compact (summing up long
                      chats), contexts (how much each model takes in)
skills/<name>/        the skills that come with the app
```

The model's text only becomes DOM nodes through `el()` and `Markdown`; keep it
that way, since it may repeat anything it read in a file.

## Data

In `user:/.appdata/Agents/`:

```
settings.json
sessions/<id>.json       line 1 the list entry, line 2 the messages
memory/<name>.md         front matter (name, description) and the note
skills/<name>/SKILL.md   the same, with other files of the skill beside it
uploads/<id>/            attachments
```

Attachments of private chats go to `tmp:/Agents/`. Scripts write their results
to `user:/Desktop/Agents/`.

## Things to know

- **MCP servers** (`lib/servers.js`): the AGI library `mcp` connects to them,
  so neither the page nor the model sees an address or key. The choice comes
  with every message (`mcp`, null for the servers switched on in the settings)
  and is kept in the saved chat. A server that does not answer costs only its
  own tools: the user and the model are told. What a server says about its
  tools is not trusted, so *Ask first* asks about every tool, or once per tool
  and chat; *Auto run* does not ask. What it says about itself is quoted line by
  line in the system prompt, as information and not as orders. Many tools fill a small model quickly, so
  the notice about too little room also says how much of it they take.
- **The shell over MCP**: `Terminal/backend/mcp/server.js` is the server,
  `lib/mcp.js` the client; inside a conversation they talk within one VM, so the shell keeps its
  state. Other MCP clients can reach the same server at
  `/system/ajgi/interface?script=Terminal/backend/mcp.agi` (JSON-RPC over
  POST with a login session, a new shell per request).
- **web_search** reads the result page DuckDuckGo has for browsers without
  JavaScript, because its official Instant Answer API only knows encyclopedia
  summaries and finds nothing for most questions. When DuckDuckGo wants to
  check for a person, the tool leaves the page alone for five minutes and uses
  the official API; never work around that check. Searches are spaced out, and
  equal ones answered from memory. A page a search has found may be opened
  without asking, unless it is in the user's own network. Settings can switch
  the search off.
- **Compacting** (`lib/compact.js`, `makeRoom` in `lib/agent.js`) happens
  before the model is asked, also in the middle of its work, once the messages
  reach 80% of what the model takes in, or the size in Settings (at most 90%).
  The model writes notes of the older messages, and the newest quarter is sent
  as it is. The notes are a message with the role `summary` in the chat and
  everything before it stays there, so the user can still read it all and edit
  a message above a summary, which then no longer counts. A later summary
  starts from the notes of the one before. If the model cannot write any,
  old results of tools are left out instead. When a server refuses a request
  as too long, the chat is compacted and sent again, and the size the error
  names is remembered as long as the chat is open.
- **Context sizes**: what the user entered in Settings, else what the AI server
  says (`llm.contextSize`), else the table in `lib/contexts.js`, else 64,000.
  The server comes before the table because it may load a model with less room
  than the model has, as Ollama does; what it leaves out then is lost without
  an error. The table is from models.dev: add new models by the beginning of
  their name, without the vendor. A number there is what goes in, not the sum
  with the answer.
- **The Weather skill** asks Open-Meteo, like the Weather app, which needs no
  key. It sends the name of the place or its coordinates to two decimals, and
  nothing about the user.
- **convert_document** runs in the user's browser, since the PDFs of Docs and
  Slides are drawn there: `js/convert.js` loads the editor with
  `?job=convert` (`Office/common/CONTRACT.md`) and stops after five minutes.
- **open_file**, and `open` in the shell, ask the page to open a window
  (`ao_module_openFile`), which changes nothing and so needs no permission: the
  Terminal, the app for scripts, asks before it runs one. The card keeps a
  button to open the file again. Outside of the desktop the browser may block
  the new tab; the model is told, and the user has the button.
- **Ready-made skills** are files of the app in `skills/<name>/`, read in
  English and updated with the app. A user can switch one off, or edit it,
  which makes a copy of their own that is used instead. The name and
  description in the front matter are translated in `locale/agents.json`. A
  script gets `ARGS` (what the model passed), `OUTPUT_DIR` and `PROGRESS_FILE`,
  where ffmpeg writes how far it is. In a private chat only the scripts of the
  app itself run, and only on files outside the saved data.
- **web_fetch**: an address can carry data away, and a page can tell the model
  to open one. So a site the user did not write about is asked about, one site
  at a time, except in *Auto run*; the user's own network is always asked about
  and only open to administrators. `http.readPage` refuses it on its own when a
  name or a redirect leads there. `curl` in the shell follows the rules of the
  shell instead.
- **Settings tools**: `backend/lib/settings.js` is the whole list of what can
  be read or changed; the model names an action, never an address. The user's
  browser makes the request with the user's session, so the endpoint checks
  the permission as for a click in System Settings. To add an action, put it
  in `ACTIONS`: a change needs a `title` (translated, the permission card shows
  it), and `ask: true` when it affects others, the server, or opens something
  up. Keep out what takes a password or cannot be undone on a disk; the user
  does that on the page `settings_open` shows. New passwords are made or kept
  in the browser (`newPassword`, `secret`) and never reach the model or the
  saved chat.
- **run_agi** and **skill_run** are started by the browser (`run.agi`), because
  a script needs a VM it cannot share with the conversation. They stop when the
  page closes.
- **Tickets**: `agent.agi` wants a one-time ticket from `api.agi` in its first
  message. A page of another site can open a WebSocket with the user's
  cookies, but cannot read a ticket.
- **Private chats** wrap `filelib` and the other libraries of the shell
  (`lib/guard.js`) so that `user:/.appdata/Agents` looks as if it did not
  exist, apart from the skills that were picked. A new library the shell loads
  must be wrapped too.
- **Texts**: every text of the page goes through `T()`, with `%1`, `%2` for
  values. Tables of texts (`MODES`, `QUESTIONS` ...) stay English and are
  translated where they are shown, since they exist before the language is
  loaded. The locale test below names whatever has no translation.
- **Theme**: follows the desktop until the user picks light or dark with the
  button at the top right or in Settings; the choice is kept in the browser
  (`agents_theme`). Colours are the variables at the top of `css/agents.css`.
- A chat goes on while another one is open, but not after the page is closed.

## Tests

`cd src && go test ./mod/agi -run 'Agents|TerminalMCP'` runs the real backend
scripts against a stand-in AI server (`mod/agi/agi.agents_backend_test.go`), and
checks that the locale file is complete (`agi.agents_locale_test.go`) and that
the settings tools ask when they should, keep what they do not change, and only
use addresses the server has (`agi.agents_settings_test.go`), and that web_fetch
asks about the right sites (`agi.agents_web_test.go`), that the search follows
its limits (`agi.agents_search_test.go`), what the ready-made skills do
(`agi.agents_skills_test.go`, `agi.agents_weather_test.go`), how files are
opened (`agi.agents_open_test.go`), and that long chats
are compacted without losing anything (`agi.agents_compact_test.go`).
