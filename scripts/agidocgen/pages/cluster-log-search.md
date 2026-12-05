---
title: Search many files with map/reduce
group: Cluster examples
order: 40
summary: One map/reduce job searches a folder of logs on the nodes that store them and combines the results.
---

When the data is many files (daily logs, exports, one file per device), a
single **map/reduce** job does the spreading for you. The cluster expands a
glob over `cluster:/`, groups the matching files by the node that already
stores them, cuts each group into partitions and runs your `mapper` on that
node, so no file crosses the network. When every mapper is done, one
`reducer` call per key combines what they emitted.

This example searches every `.log` file below `cluster:/logs` and returns
each file that matched with its match count and first matching lines.

Files: [`examples/clusters_jobs/log_search/`](https://github.com/tobychui/arozos/tree/master/examples/clusters_jobs/log_search)
(`log_search.agi`, the launcher, and `log_search.job.agi`, the map/reduce
script). Keep both in the same folder.

## Running it

| Parameter | Default | Meaning |
|---|---|---|
| `q` | required | The text to look for |
| `dataset` | every `.log` below `cluster:/logs` | A glob over the cluster drive: `*` stays in one folder, `**` crosses folders, `?` is one character |
| `regex` | `false` | `true`: `q` is a regular expression (Go RE2 syntax) |
| `case` | `false` | `true`: case sensitive |
| `perFile` | `10` | Matching lines to show per file |
| `partition` | `20` | Most files one map task takes. Smaller partitions spread a node's files over more of its CPU cores |
| `wait` | `300` | Seconds to wait for the result |

```json
{
  "dataset": "cluster:/logs/**/*.log", "query": "disk full",
  "totals": { "files": 412, "lines": 9806511, "matches": 23, "matchingFiles": 3 },
  "files": [
    { "file": "cluster:/logs/2026/11/nas-02.log", "matches": 19, "lines": 24011,
      "samples": [ { "line": 18822, "text": "kernel: EXT4-fs warning: disk full on /dev/sdb1" }, ... ] },
    ...
  ],
  "errors": [],
  "mapTasksByNode": { "alpha": 9, "beta": 7, "gamma": 6 },
  "seconds": 34.2
}
```

## The map/reduce script

A map/reduce script defines `mapper(files, emit)` and `reducer(key, values)`
instead of `run(job)`. Three things differ from a normal job:

- `files` are **namespace paths** such as `/logs/2026/app-01.log`. Put
  `cluster:` in front to open them with `filelib`.
- The job object is the global `JOB` (`JOB.args`, `JOB.log`, `JOB.progress`,
  `JOB.abortIfCancelled`); `mapper` and `reducer` are not handed one.
  `JOB.args` holds the launcher's `args` in every map task.
- The job output is an object with one entry per key: what `reducer`
  returned for it.

The mapper emits one pair per file that matched, keyed by the file, plus one
`#totals` pair per partition. The reducer adds the totals up and passes the
file entries through (each file is read by exactly one map task, so it has
exactly one value).

```javascript
requirelib("filelib");

var MAX_LINE_CHARS = 200;   // all mappers together may emit at most 8 MB

function buildMatcher(a) {
    if (a.regex) {
        var re = new RegExp(a.query, a.caseSensitive ? "" : "i");
        return function (line) { return re.test(line); };
    }
    if (a.caseSensitive) {
        return function (line) { return line.indexOf(a.query) >= 0; };
    }
    var needle = a.query.toLowerCase();
    return function (line) { return line.toLowerCase().indexOf(needle) >= 0; };
}

function mapper(files, emit) {
    var a = JOB.args;
    var test = buildMatcher(a);
    var totals = { files: 0, lines: 0, matches: 0, matchingFiles: 0 };

    for (var i = 0; i < files.length; i++) {
        JOB.abortIfCancelled();
        JOB.progress(i / files.length);

        var path = "cluster:" + files[i];
        var text;
        try {
            text = filelib.readFile(path);
        } catch (e) {
            emit("#errors", { file: path, error: String(e) });   // one bad file is not fatal
            continue;
        }
        var lines = text === "" ? [] : text.split("\n");
        if (lines.length > 0 && lines[lines.length - 1] === "") {
            lines.pop();
        }

        var count = 0;
        var samples = [];
        for (var n = 0; n < lines.length; n++) {
            var line = lines[n].replace(/\r$/, "");
            if (test(line)) {
                count++;
                if (samples.length < a.perFile) {
                    samples.push({ line: n + 1, text: line.substring(0, MAX_LINE_CHARS) });
                }
            }
        }

        totals.files++;
        totals.lines += lines.length;
        totals.matches += count;
        if (count > 0) {
            totals.matchingFiles++;
            emit(path, { matches: count, lines: lines.length, samples: samples });
        }
    }
    emit("#totals", totals);
}

function reducer(key, values) {
    if (key === "#totals") {
        var sum = { files: 0, lines: 0, matches: 0, matchingFiles: 0 };
        values.forEach(function (t) {
            sum.files += t.files;
            sum.lines += t.lines;
            sum.matches += t.matches;
            sum.matchingFiles += t.matchingFiles;
        });
        return sum;
    }
    if (key === "#errors") {
        return values;
    }
    return values[0];
}
```

## The launcher

```javascript
requirelib("cluster");

var id = cluster.jobs.mapreduce({
    name: "Search " + dataset + " for " + query,
    script: "log_search.job.agi",
    dataset: dataset,                 // e.g. "cluster:/logs/**/*.log"
    args: { query: query, regex: useRegex, caseSensitive: caseSensitive, perFile: perFile },
    partitionMax: partition,
    timeout: 3600
});

var rec = cluster.jobs.wait(id, waitSeconds);   // throws if not done in time
var out = rec.state.output;                     // { "#totals": {...}, "cluster:/logs/a.log": {...}, ... }
```

The map tasks are child jobs of the one you submitted. To see where they ran,
look for your jobs whose `spec.parentId` is its id:

```javascript
cluster.jobs.list().forEach(function (j) {
    if (j.spec.parentId === id && j.spec.kind === "map") {
        // j.state.node is the node that searched this partition
    }
});
```

## Notes

- A file in the dataset with no reachable copy (every node holding it is
  offline) fails the whole job, and the error names the file. A dataset that
  matches nothing succeeds with an empty result.
- A failed map task fails the job and cancels the others; that is why the
  mapper catches read errors itself and reports them under `#errors`.
- Everything the mappers emit is gathered into the reduce task's input, which
  may be at most 8 MB. Emit counts and short samples, not whole lines of
  every match.
- One file is always read by one node. For a single file too big for that,
  see [Search one large text file](cluster-text-search.html).
