---
name: Tidy a folder
description: Sort a messy folder such as Downloads or the Desktop into subfolders, and find files that are there twice.
---
Moving files is easy to get wrong, so plan first and let the user agree.

1. Look: `ls -la` of the folder, and `du -sh` of its subfolders. Do not go into subfolders that look like projects (they hold `.git`, `package.json` or similar): they stay as they are.
2. For duplicates run duplicates.agi with skill_run, args `{"folder": "user:/Downloads", "minSize": 10000}`. It compares contents, not names, and only reads.
3. Propose a plan in a short table: the new folders and how many files go where, with a few examples. Few folders are better: by kind (Documents, Pictures, Video, Music, Archives, Installers) for downloads, by year or by subject when the names show one. Name what you are unsure about. Wait for the answer.
4. Move with `mkdir -p` and `mv -n`, which never replaces a file. A name that is taken gets a number: `report (2).pdf`.
5. Never delete. Put copies the user does not need into a folder `Duplicates`, keeping the oldest in place, and tell the user to empty it when they have looked.
6. At the end say what moved where. Save a list of the moves (old path, new path) as `moved.txt` in the folder, so it can be undone.

Files on the Desktop have a place on the screen, and shortcuts (`.shortcut`) belong there: leave those unless the user asks.
