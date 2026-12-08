package agi

import "testing"

// git (web/Terminal/backend/shell/tools.js) against a stand-in for the git
// library that records the calls it gets in test:/calls.log.
func TestTerminalShellGit(t *testing.T) {
	const fakeGit = `
		var H1 = "1111111111111111111111111111111111111111", H2 = "2222222222222222222222222222222222222222";
		function __rec(s) {
			var p = "test:/calls.log", old = filelib.fileExists(p) ? filelib.readFile(p) : "";
			filelib.writeFile(p, old + s + "\n");
		}
		var git = {
			repoRoot: function (p) { return String(p).indexOf("test:/repo") === 0 ? "test:/repo" : false; },
			init: function (p) { __rec("init " + p); return {success: true}; },
			clone: function (url, p, o) {
				__rec("clone " + url + " " + p + " " + JSON.stringify(o));
				return /private/.test(url) ? {success: false, error: "authentication required", authRequired: true} : {success: true};
			},
			status: function (p) {
				return {branch: "main", upstream: "origin/main", ahead: 1, behind: 0, head: {hash: H1, shortHash: "1111111"}, changes: [
					{path: "new.txt", staging: "added", worktree: "unmodified"},
					{path: "mod.txt", staging: "unmodified", worktree: "modified"},
					{path: "both.txt", staging: "modified", worktree: "modified"},
					{path: "u.txt", staging: "untracked", worktree: "untracked"}]};
			},
			add: function (p, files) { __rec("add " + p + " " + files.join(",")); return {success: true}; },
			addAll: function (p) { __rec("addAll " + p); return {success: true}; },
			unstage: function (p, files) { __rec("unstage " + files.join(",")); return {success: true}; },
			discard: function (p, files) { __rec("discard " + files.join(",")); return {success: true}; },
			commit: function (p, m, files, o) {
				__rec("commit " + m + " [" + files.join(",") + "] all=" + o.all);
				return {success: true, hash: "0123456789abcdef0123456789abcdef01234567"};
			},
			log: function (p, n) {
				return [{hash: H1, shortHash: "1111111", subject: "second", message: "second\n\nbody", authorName: "Al",
					authorEmail: "al@x.test", timestamp: 0, parents: [H2], tags: ["v1"]},
					{hash: H2, shortHash: "2222222", subject: "first", message: "first", authorName: "Al",
					authorEmail: "al@x.test", timestamp: 0, parents: [], tags: []}].slice(0, n);
			},
			branches: function () {
				return [{name: "main", hash: H1, isCurrent: true, isRemote: false}, {name: "dev", hash: H2, isCurrent: false, isRemote: false},
					{name: "origin/main", hash: H1, isCurrent: false, isRemote: true}];
			},
			checkout: function (p, b, create) { __rec("checkout " + b + " " + create); return {success: true}; },
			deleteBranch: function (p, b, force) { return force ? {success: true} : {success: false, unmerged: true, error: "unmerged"}; },
			resetToCommit: function (p, h, mode) { __rec("reset " + h + " " + mode); return {success: true}; },
			diff: function (p, f) {
				return {additions: 1, deletions: 1, hunks: [{header: "@@ -1 +1 @@", lines: [{type: "del", content: "old"}, {type: "add", content: "new"}]}]};
			},
			remotes: function () { return [{name: "origin", urls: ["https://h.test/x.git"]}]; },
			addRemote: function (p, n, u) { __rec("addRemote " + n + " " + u); return {success: true}; },
			push: function (p, o) { __rec("push " + JSON.stringify(o)); return {success: false, error: "authentication required", authRequired: true}; },
			pull: function (p, o) { return {success: true, message: "Already up to date."}; }
		};`
	repo := map[string]string{"repo/sub/f.txt": "", "other/": ""}
	cases := []shellCase{
		{name: "not a repository", files: repo, lines: []string{`cd other; git status`}, err: "not a git repository", status: 128},
		{name: "status", files: repo, lines: []string{`cd repo; git status`},
			out: "On branch main\nYour branch is ahead of 'origin/main' by 1 commit.\n\nChanges to be committed:\n\tnew file:   new.txt\n\tmodified:   both.txt\n\n" +
				"Changes not staged for commit:\n\tmodified:   mod.txt\n\tmodified:   both.txt\n\nUntracked files:\n\tu.txt\n"},
		{name: "status -sb", files: repo, lines: []string{`cd repo/sub; git status -sb`}, out: "## main...origin/main [ahead 1]\nA  new.txt\n M mod.txt\nMM both.txt\n?? u.txt\n"},
		{name: "add paths", files: repo, lines: []string{`cd repo/sub; git add f.txt ../x; git add -A; git add .; cat /calls.log`},
			out: "add test:/repo sub/f.txt,x\naddAll test:/repo\nadd test:/repo sub\n"},
		{name: "add outside", files: repo, lines: []string{`cd repo; git add ../other`}, err: "outside the repository", status: 128},
		{name: "commit", files: repo, lines: []string{`cd repo; git commit -am 'Fix it'; cat /calls.log`},
			out: "[main 0123456] Fix it\ncommit Fix it [] all=true\n"},
		{name: "commit needs a message", files: repo, lines: []string{`cd repo; git commit`}, err: "commit message", status: 1},
		{name: "log", files: repo, lines: []string{`cd repo; git log --oneline; git log -1 | grep -c Author; git log -n 1 | tail -1`},
			out: "1111111 (tag: v1) second\n2222222 first\n1\n    body\n"},
		{name: "branch", files: repo, lines: []string{`cd repo; git branch; git branch -a | tail -1`}, out: "* main\n  dev\n  remotes/origin/main\n"},
		{name: "branch -d unmerged", files: repo, lines: []string{`cd repo; git branch -d dev`}, err: "not fully merged", status: 1},
		{name: "checkout and switch", files: repo, lines: []string{`cd repo; git checkout -b feat; git switch dev; cat /calls.log`},
			out: "checkout feat true\ncheckout dev false\n", err: "Switched to"},
		{name: "diff", files: repo, lines: []string{`cd repo; git diff mod.txt`}, out: "diff --git a/mod.txt b/mod.txt\n--- a/mod.txt\n+++ b/mod.txt\n@@ -1 +1 @@\n-old\n+new\n"},
		{name: "reset short hash", files: repo, lines: []string{`cd repo; git reset --hard 2222; git reset HEAD~1; cat /calls.log`},
			out: "HEAD is now at 2222222\nreset 2222222222222222222222222222222222222222 hard\nreset 2222222222222222222222222222222222222222 mixed\n"},
		{name: "restore", files: repo, lines: []string{`cd repo; git restore --staged sub/f.txt; git restore sub/f.txt; cat /calls.log`},
			out: "unstage sub/f.txt\ndiscard sub/f.txt\n"},
		{name: "remote", files: repo, lines: []string{`cd repo; git remote; git remote -v; git remote add up https://u.test/y.git; cat /calls.log`},
			out: "origin\norigin\thttps://h.test/x.git (fetch)\norigin\thttps://h.test/x.git (push)\naddRemote up https://u.test/y.git\n"},
		{name: "push needs sign in", files: repo, lines: []string{`cd repo; git push -u`}, err: "Git app", status: 128},
		{name: "pull", files: repo, lines: []string{`cd repo; git pull`}, out: "Already up to date.\n"},
		{name: "init and clone", lines: []string{`git init proj; git clone -q --depth 1 https://h.test/team/app.git; cat calls.log`},
			out: "Initialized empty Git repository in test:/proj/.git/\ninit test:/proj\nclone https://h.test/team/app.git test:/app {\"depth\":1}\n"},
		{name: "clone auth", lines: []string{`git clone https://h.test/private.git`}, err: "authentication required", status: 128},
		{name: "-C", files: repo, lines: []string{`git -C repo status -s | wc -l`}, out: "4\n"},
		{name: "unknown command", lines: []string{`git bisect`}, err: "not a git command", status: 1},
	}
	for i := range cases {
		cases[i].setup = fakeGit
	}
	runShellCases(t, cases)
}
