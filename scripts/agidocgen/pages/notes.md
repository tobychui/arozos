---
title: Notes and caveats
group: Guides
order: 90
summary: Known gaps and conventions.
---

- `requirelib("audio")` is registered in code but currently has no callable functions.
- `filelib` currently does not expose `writeBinaryFile` / `readBinaryFile` on the public `filelib` object. `office.writeBinaryFile(base64, destVpath)` covers the write half for anything the web client renders itself.
- Most APIs return `false` or `null` on failure; many also raise AGI runtime errors.
- For admin-only APIs (`userExists`, `createUser`, `removeUser`), check `userIsAdmin()` first.
