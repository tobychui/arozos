---
title: cluster
section: cluster
order: 290
---

`requirelib("cluster")` exposes the ArozOS cluster to scripts. Ordinary file
access on `cluster:/` needs nothing special: `filelib` and every other
library see the mounted drive. Hook scripts read the event with `postPara("event")`
(JSON with `id`, `type`, `node`, `path`, `fileId`, `user`,
`time`, `data`). Event types: `file.created`, `file.removed`, `file.renamed`,
`replica.verified`, `replica.stale`, `node.joined`, `node.left`,
`node.online`, `node.offline`, `app.*` (custom).

## `cluster.inCluster()` → bool
## `cluster.self()` → object
This node's membership record (id, name, state, capabilities, health).
## `cluster.nodes()` → array
Every member with computed state, platform and load.
## `cluster.status()` → object
Cluster info, identity origin, metadata leader, volumes, storage and replication status.
## `cluster.stat(path)` → object
Namespace record of a `cluster:/` path with size, checksum and every copy (`locations[].nodeId`, `.state`). Requires read permission on the path.
## `cluster.list(path)` → array
Records of a directory's children.
## `cluster.setReplicas(path, n)` → bool
Admin only. Desired copies for one file; 0 falls back to the folder policy.
## `cluster.policy(folder, n)` → bool
Admin only. Desired copies for a top-level folder such as `/photos`.
## `cluster.on(types, scriptVpath)` → string
Register a hook script (run as you) for one or more event types; `types` is a string or array and supports `file.*` wildcards. Returns the hook id.
## `cluster.off(hookId)` → bool
## `cluster.hooks()` → array
## `cluster.emit(type, data)` → bool
Publish a custom event (`app.` prefix added) with a JSON-serialisable payload under 64 KB to every node.

## `cluster.jobs.submit(spec)` → string
Queue a job on the cluster. `spec` is `{name, script, args, inputs, features, nodes, timeout}`;
`script` is the vpath of an `.agi` file that defines `run(job)`. The source is
captured at submit time and runs as you on whichever node satisfies `features`
and holds most of `inputs`. `nodes` is an optional list of node ids (from
`cluster.nodes()`) that limits where the job may run; pass one id to send a
job to a specific node, for example to run something on every member. A job
whose nodes are all unavailable stays queued. Returns the job id. Worked
examples live in `examples/clusters_jobs/`; the guides
[Running work on a cluster](cluster-jobs.html),
[Convert videos on every node](cluster-ffmpeg-batch.html),
[Search one large text file](cluster-text-search.html) and
[Search many files with map/reduce](cluster-log-search.html) walk through them.
## `cluster.jobs.status(id)` → object
The job record: `spec` and `state` (status, node, progress, log, output, error).
## `cluster.jobs.list()` → array
## `cluster.jobs.cancel(id)` → bool
## `cluster.jobs.wait(id, timeoutSec)` → object
Blocks (in Go, not in JavaScript) until the job reaches a terminal state.

## `cluster.jobs.mapreduce(spec)` → string
Queue a map/reduce job: `{name, script, dataset, args, partitionMax, features, timeout}`.
`dataset` is a glob over the cluster namespace (`*` within a folder, `**`
across folders, `?` one character). The matching files are grouped by the node
that already holds them, split into partitions of `partitionMax` files
(default 50) and mapped there; the emitted pairs are then grouped by key and
handed to one reduce task. The parent job's output is the reducer result.

A map/reduce script defines both halves:

```javascript
function mapper(files, emit) {   // files = the paths of this partition
    files.forEach(function(f){ emit(f.split(".").pop(), 1); });
}
function reducer(key, values) { return values.length; }
```

`files` are namespace paths such as `/photos/a.jpg`: put `cluster:` in front to
open one with `filelib`. Inside `mapper` and `reducer` the job object is the
global `JOB` (`JOB.args` holds the submitted `args` in every map task,
`JOB.log`, `JOB.progress`, `JOB.abortIfCancelled`). Everything the mappers emit
must fit in 8 MB.

A job script looks like this:

```javascript
function run(job) {              // job = {id, name, kind, args, inputs, node, owner}
    job.log("starting on " + job.node);
    job.progress(0.5);
    job.abortIfCancelled();
    requirelib("filelib");
    return {files: filelib.aglob(job.inputs[0] + "/*").length};
}
```

```javascript
requirelib("cluster");
if (cluster.inCluster()) {
    var rec = cluster.stat("cluster:/photos/a.jpg");
    sendResp(rec.locations.length + " copies on " + cluster.nodes().length + " nodes");
}
```
