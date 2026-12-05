---
title: Search one large text file
group: Cluster examples
order: 30
summary: Cut a big log on cluster:/ into one part per node, search the parts in parallel and merge the answers.
---

This example searches one large text file on `cluster:/` (a log, a CSV
export, a dump) with every node at once. The launcher cuts the file into
**one part per node**, pins each part to its own node, and merges the
answers into one list of matching lines with their line numbers in the
whole file. Scanning text line by line is CPU work for the script engine, so
four nodes finish in roughly a quarter of the time.

Files: [`examples/clusters_jobs/text_search/`](https://github.com/tobychui/arozos/tree/master/examples/clusters_jobs/text_search)
(`text_search.agi`, the launcher, and `text_search.job.agi`, the job). Keep
both in the same folder.

## Running it

| Parameter | Default | Meaning |
|---|---|---|
| `q` | required | The text to look for |
| `file` | `cluster:/logs/big.log` | The file to search |
| `regex` | `false` | `true`: `q` is a regular expression (Go RE2 syntax: no look-ahead or back-references) |
| `case` | `false` | `true`: case sensitive |
| `parts` | one per online node | More parts than nodes put several on one node, side by side on its CPU cores |
| `max` | `100` | Most matching lines to return; every match is counted |
| `wait` | `300` | Seconds to wait for the parts |

For example `?file=cluster:/logs/app.log&q=timeout&max=20`:

```json
{
  "file": "cluster:/logs/app.log", "sizeBytes": 734003200, "complete": true,
  "totalLines": 6120344, "totalMatches": 87, "shown": 20, "truncated": true,
  "matches": [ { "line": 10422, "text": "2026-11-30 02:14:09 upstream timeout after 30 s" }, ... ],
  "seconds": 21.4, "busySeconds": 78.9,
  "parts": [
    { "part": 1, "node": "alpha", "localCopy": true, "firstLine": 1, "lines": 1530086, "matches": 31, "seconds": 19.8 },
    ...
  ]
}
```

`seconds` is the wall clock time of the search; `busySeconds` adds up the
time of all parts.

## Cutting the file into parts

Each part splits the file into lines and takes an equal share of them: part
`i` of `n` searches lines `L * i / n` to `L * (i + 1) / n`, where `L` is the
number of lines. Every line belongs to exactly one part, and the line numbers
a part reports are already those of the whole file, so the launcher only has
to put the parts' answers one after the other.

Splitting first is also what keeps a large file fast. `split` goes over the
text once, in Go. Most other calls on a string (`charAt`, `substring`,
`length`, `indexOf`, ...) make the AGI runtime rescan or copy the whole string
every time they are called, so a loop of them over a file of hundreds of
megabytes would run for hours. See
[Notes and caveats](notes.html#large-strings).

## The job

```javascript
requirelib("filelib");

var MAX_LINE_CHARS = 300;   // job output is replicated: keep it small

function buildMatcher(a) {
    if (a.regex) {
        var re = new RegExp(a.query, a.caseSensitive ? "" : "i");   // no "g": test() keeps no state
        return function (line) { return re.test(line); };
    }
    if (a.caseSensitive) {
        return function (line) { return line.indexOf(a.query) >= 0; };
    }
    var needle = a.query.toLowerCase();
    return function (line) { return line.toLowerCase().indexOf(needle) >= 0; };
}

function run(job) {
    var a = job.args;
    var test = buildMatcher(a);

    var lines = filelib.readFile(a.file).split("\n");
    if (lines[lines.length - 1] === "") {
        lines.pop();            // the piece after a final "\n" is not a line
    }
    var first = Math.floor(lines.length * a.part / a.parts);
    var last = Math.floor(lines.length * (a.part + 1) / a.parts);

    var matchCount = 0;
    var matches = [];
    for (var i = first; i < last; i++) {
        var line = lines[i].replace(/\r$/, "");
        if (test(line)) {
            matchCount++;
            if (matches.length < a.maxMatches) {
                matches.push({ line: i + 1, text: line.substring(0, MAX_LINE_CHARS) });
            }
        }
        if ((i - first) % 20000 === 0) {
            job.progress((i - first) / Math.max(1, last - first));
            job.abortIfCancelled();
        }
    }
    return { part: a.part, firstLine: first + 1, lines: last - first, totalLines: lines.length,
             matchCount: matchCount, matches: matches };
}
```

This is the job trimmed for reading; the file in the repository also checks
its arguments and reports timings.

## The launcher

The launcher reads the file's namespace record with `cluster.stat` to find the
nodes that hold a readable copy (state `committed` or `verified`), orders the
online nodes so those come first, and submits one pinned job per part:

```javascript
for (var i = 0; i < parts; i++) {
    var node = nodes[i % nodes.length];          // nodes with a copy first
    ids.push(cluster.jobs.submit({
        name: "Search " + file.split("/").pop() + " part " + (i + 1) + "/" + parts,
        script: "text_search.job.agi",
        args: { file: file, query: query, regex: useRegex, caseSensitive: caseSensitive,
                part: i, parts: parts, maxMatches: maxMatches },
        nodes: [node.id],                        // this part runs on this node
        timeout: 3600
    }));
}
```

Pinning matters here. Without `nodes`, the scheduler would send most parts to
the node that stores the file, because data locality weighs most in its
score; that is right for one job per file, but here the point is to use
every machine.

If a part does not finish within `wait`, the launcher cancels the parts
still running and answers with `complete: false`: the matches and counts then
cover only the parts whose status is `succeeded`.

## Notes

- **Every part reads the whole file**: `filelib` has no partial read. A node
  with a copy reads it from its own disk; any other node first pulls it over
  the network. An administrator can give the file more copies
  (`cluster.setReplicas("cluster:/logs/app.log", 3)`) so more nodes search it
  locally.
- **Memory**: each part holds the file in memory, as a string and as its
  array of lines, and a node running several parts holds it several times. For files of several
  gigabytes, split them into smaller files (daily logs, `split -l`) and use
  [map/reduce](cluster-log-search.html) instead.
