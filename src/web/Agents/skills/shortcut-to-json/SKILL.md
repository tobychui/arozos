---
name: Shortcut to JSON
description: Turn a .shortcut file (Apple Shortcuts, or a desktop shortcut of ArozOS) or an iCloud shortcut link into JSON, to read or explain it.
---
Run convert.agi with skill_run.

args:
- input: a .shortcut file with its whole path, or a link such as `https://www.icloud.com/shortcuts/0123abcd...`
- output: the .json file to write; without it the file goes beside the input, or to the Desktop for a link
- overwrite: true to replace an existing file, only when the user wants that

The result says which kind it was and lists the actions. Read the JSON with read_file when you need the details.

Kinds:
- Desktop shortcuts of ArozOS become `{"Type", "Name", "Path", "Icon", ...}`.
- Apple shortcuts become their property list. `WFWorkflowActions` is the list of steps, each with `WFWorkflowActionIdentifier` and `WFWorkflowActionParameters`. Data and dates are written as `{"$data": "<base64>"}` and `{"$date": "..."}`.
- Files exported by iOS 15, macOS 12 and later are signed containers, which the script does not open. Tell the user to open the shortcut on the iPhone or Mac, choose Share > Copy iCloud Link, and send you that link instead: Apple hands out the readable version there.

A link sends its address to Apple, as opening it in a browser would. A shortcut may contain keys, phone numbers or addresses of its author: do not repeat them more than needed.
