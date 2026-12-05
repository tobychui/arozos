---
title: Running work on a cluster
group: Cluster examples
order: 10
summary: The launcher and job pattern, and three ways to spread work over the nodes.
---

When ArozOS nodes form a cluster, a script can hand work to the whole cluster
with `requirelib("cluster")`. The work runs as **jobs**: AGI scripts that the
cluster copies at submit time and runs on whichever node the scheduler picks,
as you, with the normal libraries. The `cluster:/` drive looks the same on
every node, so a job reads and writes it like any other drive.

The examples in this group are runnable. Each one is a pair of files in
[`examples/clusters_jobs/`](https://github.com/tobychui/arozos/tree/master/examples/clusters_jobs):
a **launcher** you run (with the Serverless tool, from Code Studio, or as a
WebApp backend) and a **job** it submits. The launcher must run on a node
that is a member of a cluster (System Settings > Cluster Settings).

## A launcher and a job

The job defines `run(job)`; whatever it returns becomes the job output.

```javascript
function run(job) {          // job = {id, name, kind, args, inputs, node, owner}
    job.log("text");         // appears in the job log
    job.progress(0.5);       // 0..1
    job.abortIfCancelled();  // throws when someone cancelled the job
    return { ok: true };     // becomes the job output
}
```

The launcher submits it and waits for the answer:

```javascript
requirelib("cluster");

var id = cluster.jobs.submit({
    name: "My job",
    script: "my.job.agi",       // relative to the launcher, or a full vpath
    args: { any: "json" },      // becomes job.args
    inputs: ["cluster:/a.mp4"], // files it reads; nodes holding them are preferred
    features: ["ffmpeg"],       // capabilities a node must have
    nodes: ["<node id>"],       // optional: only these nodes may run it
    timeout: 600                // seconds
});

var rec = cluster.jobs.wait(id, 60);   // throws if still running after 60 s
// rec.state.status: "succeeded", "failed" or "cancelled"
// rec.state.output: what run() returned
```

Things to keep in mind inside a job:

- Use absolute paths (`cluster:/...`). A job has no script folder, so relative
  paths are not resolved and `includes()` cannot load files that sat next to
  the job script: put helpers in the job file itself.
- `user:/` and `tmp:/` belong to the node the job runs on. Anything another
  node has to read must be on `cluster:/`.
- The output is stored in the cluster's replicated job record. Keep it small:
  return counts and samples, write large results to a file.

## Three ways to spread the work

| Pattern | How | Example |
|---|---|---|
| **One job per item** | Submit a job for each file with `inputs: [file]`. The scheduler weighs data locality most, so each job goes to a node that already stores its file, and the jobs run in parallel | [Convert videos on every node](cluster-ffmpeg-batch.html) |
| **One job per node** | Cut the work into parts and pin one part to each node with `nodes: [id]`, so the parts really run on different machines | [Search one large text file](cluster-text-search.html) |
| **Map/reduce** | `cluster.jobs.mapreduce` with a `dataset` glob. The cluster groups the files by the node that holds them, runs `mapper` there and combines the emitted pairs in one `reducer` | [Search many files with map/reduce](cluster-log-search.html) |

The repository has three smaller examples as well: `hello_world` (one pinned
job per node, each answering with its platform and health), `list_files` (one
job that walks `cluster:/`) and `ffmpeg_convert` (one video, sent to a node
with ffmpeg).

## Waiting for many jobs

Jobs submitted together run in parallel, so wait for them against one
deadline rather than giving each the full time. Two details matter:
`cluster.jobs.wait` throws when the job is not done in time, and it treats
`0` seconds as its default of 60, so once the deadline has passed ask
`cluster.jobs.status` instead.

```javascript
var deadline = Date.now() + 30 * 1000;
ids.forEach(function (id) {
    var rec;
    var left = Math.ceil((deadline - Date.now()) / 1000);
    try {
        rec = left > 0 ? cluster.jobs.wait(id, left) : cluster.jobs.status(id);
    } catch (e) {
        rec = cluster.jobs.status(id);   // still queued or running
    }
    // rec.state.status, rec.state.output, rec.state.reason (why it is still queued)
});
```

A job that no node can take stays queued, and `rec.state.reason` says why,
for example that no online node has ffmpeg. Every job also appears on
System Settings > Cluster Jobs, and an administrator can see why a job
landed where it did on the Scheduling card of the Cluster Info page.
