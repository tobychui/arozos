# Terminal shell

The shell of the Terminal WebApp, which starts in it: an ash-like shell written
in ES5 JavaScript that runs in the session's AGI VM and works on the user's
virtual file system. `exit` leads to the AGI console (the JavaScript
REPL of the same session), where `bash()` goes back and `exit` closes the window.

| File | Contents |
|------|----------|
| `shell.js` | Lexer, parser, executor and builtins (`TermShell.create`) |
| `applets.js` | Core file commands and the helpers shared as `TermShell.util` |
| `text.js` | sed, sort, uniq, cut, tr, diff, xargs, expr, base64, xxd, checksums, ... |
| `awk.js` | The awk interpreter |
| `files.js` | find, du, stat, tree, df |
| `archive.js` | tar, gzip, zip, unzip, 7z, unrar (on the `ziplib` library) |
| `system.js` | wget, curl, date, cal, uname, id, free |
| `tools.js` | git (on the `git` library), sqlite3 (on the `sqlite` library) |
| `interactive.js` | nano, less, more, open and tput |
| `procs.js` | uptime, ps, top and neofetch (on `sysinfo`; the process list is for administrators) |
| `accounts.js` | passwd, chpasswd, adduser, deluser (on the AGI account functions) |
| `media.js` | ffmpeg (on the `ffmpeg` library, only when the host has ffmpeg) |

A new applet file must be added in three places: the `includes()` list in
`../session.agi`, `terminalShellFiles` in
`src/mod/agi/agi.terminal_shell_test.go` and `TermMCP.shellFiles` in
`../mcp/server.js`, which offers this shell to AI agents as the MCP tool
`bash` (the Agents app, and `../mcp.agi` for other MCP clients). Run the tests with
`go test -run TestTerminalShell ./mod/agi/` from `src/`.

## ffmpeg

`ffmpeg` is a stripped down one: it reads the usual command line and maps it
onto the AGI `ffmpeg` library, so it can do what that library can and nothing
else (`ffmpeg -h` lists the options). Options it has no use for (`-c:v`,
`-preset`, `-ss`, `-map`, a second `-i`, filters other than `scale`, ...) are
never an error: one warning names them and the conversion goes on without
them. `plan()` in `media.js` picks the library function; when the library
learns something new, add the option there. A conversion is one server call,
so its warning is sent first (`c.flush()`) and Ctrl+C cannot stop it halfway.

## The terminal

The Terminal page (`../../index.html`, scripts in `../../js/`) is an xterm.js
terminal (vendored in `../../script/xterm/`). It sends `hello` with its size
after the session starts, and from then on the shell knows it talks to an
ANSI terminal (`Shell.terminal()`, `c.term` and `c.color` in applets):

- The prompt, `ls` (colours, and columns filled top to bottom to the width
  of the terminal) and `grep --color` are coloured. Output that goes into a
  pipe or a file stays plain, and so does everything in Code Studio's
  terminal, which never says `hello`.
- Standard input is the keyboard (`TtyReader`): a command that reads it
  makes the session send `input`, and the page asks for a line at the
  cursor (`read -p`, `read -s` hides it, `cat` until Ctrl+D, the `sqlite3`
  prompt). Without a terminal it reads as empty (`stdin.unattached`).
- `nano` and `less` run in the page (`js/nano.js`, `js/pager.js`) and ask
  the applet for files (`c.runApp`, protocol at the top of
  `interactive.js`); `top` (`js/top.js`) asks `procs.js` for a reading
  every few seconds and sorts, filters and scrolls it itself. `more` prints on the normal screen page by page. They
  print like `cat` when there is no terminal.
- `open FILE...` shows files in the user's default app for their type, and
  folders in the File Manager (`c.open`, message `open`). The page does it
  with `ao_module_openFile` and answers when the window is there. The shell of
  the Agents app has it too; Code Studio's terminal and `../mcp.agi` have no
  windows and say so.
- The page starts the shell itself, by sending `bash()` after `ready`, and
  then changes to the folder in its address, if there is one:
  `index.html#{"cwd": "user:/Music/"}` (URL encoded), which is how the File
  Manager's *Open in Terminal* opens it. With `.agi` or `.js` files it stays
  in the AGI console, which runs them.
- The page edits lines itself (`js/lineedit.js`: history, Ctrl+R, Tab,
  the readline keys) and keeps keys typed while a command runs for the next
  prompt.

Run the page's own tests with `node src/web/Terminal/tests/run.js` (they
draw on a small terminal emulator, no browser needed). Character widths
are in `js/wcwidth.js` and `charWidth` in `applets.js`: change both.

## Roadmap

1. Done: the shell (pipes, redirection, control flow, functions) and the core applets.
2. Done: text, file tree, archive, network, system, git and sqlite3 applets.
3. Done: filelib additions in AGI 4.2 (`copy`, `rename`, `readRange`,
   `appendFile`, `setMtime`, `sha256` and `readdir(path, sort, showHidden)`).
   `cp` and `mv` run on the server in one call, `>>` and `tee -a` append,
   `head` / `tail` read only the part of a file they print (4 KB chunks
   growing to 64 KB, as hex so a chunk border never splits a character),
   `xxd` / `hexdump -s -l` read only their range, `touch -d / -r / -t` and
   `cp -p` set times, and `ls -a`, `.*` globs and completion see dotfiles.
   Copies and moves are single server calls, so Ctrl+C cannot stop one
   halfway.
4. Done: the xterm.js front end (see "The terminal" above) with colours,
   reading the keyboard, `read -s`, `nano` (write out, save, search,
   replace, cut / copy / paste, mark, undo / redo, go to line, insert a
   file, several files, DOS line endings, line numbers, view mode), `less`
   / `more`, `tput` and the interactive `sqlite3` prompt.
5. Done: AGI 4.3 added `sysinfo.getSystemLoad()` (everyone) and
   `sysinfo.getProcesses()` (administrators), read through gopsutil with no
   programs started, and `changeUserPassword()` (your own with the current
   password, throttled like logins; anyone's for administrators).
   `uptime`, `ps` (`aux`, `-ef`, `-o`, `--sort`), `top` (in the page, or
   `top -b` in a pipe), `passwd`, `chpasswd`, `adduser` and `deluser` use
   them, and `neofetch` shows `sysinfo.getHostInfo()` beside a logo.
   A path typed as a command (`./build.ash`) runs that script like `sh`,
   and the Terminal opens `.ash` files from the File Manager by running
   them in the shell, `.sh` files after asking (they were written for
   Linux shells). Processes cannot be stopped: that would need a way to signal host
   processes that only administrators reach, and a reason to offer it.
