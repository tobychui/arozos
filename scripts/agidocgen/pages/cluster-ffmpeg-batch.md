---
title: Convert videos on every node
group: Cluster examples
order: 20
summary: Clustered ffmpeg conversion of a whole folder, one job per video, run where the video is stored.
---

This example converts every video in a `cluster:/` folder with all the nodes
that have ffmpeg, at the same time. It submits **one job per video**. Each
job asks for the `ffmpeg` capability and names its video as an input, so the
scheduler sends it to a node that has ffmpeg and, when it can, already
stores that video: the file is read from the local disk instead of crossing
the network. Ten videos on three nodes take roughly a third of the time one
machine would need.

Files: [`examples/clusters_jobs/ffmpeg_batch/`](https://github.com/tobychui/arozos/tree/master/examples/clusters_jobs/ffmpeg_batch)
(`ffmpeg_batch.agi`, the launcher, and `ffmpeg_batch.job.agi`, the job). Keep
both in the same folder.

## Running it

Run `ffmpeg_batch.agi` with these optional parameters (URL query or form body):

| Parameter | Default | Meaning |
|---|---|---|
| `folder` | `cluster:/videos` | Folder to convert (its subfolders are left alone) |
| `format` | `mp4` | Output extension: `webm`, `mkv`, `gif`, ... ffmpeg picks the codecs from it |
| `resolution` | keep | `480p`, `720p`, `1080p`, ... |
| `quality` | `0` | 0-100; 0 is the encoder's default, higher gives smaller files |
| `output` | `<folder>/converted` | Folder for the results |
| `wait` | `30` | Seconds to wait for the batch before answering |

For example `?folder=cluster:/videos&format=webm&resolution=720p`. The answer
lists every video with the node that converted it, and a summary:

```json
{
  "nodesWithFfmpeg": ["alpha", "gamma"],
  "summary": { "videos": 12, "jobs": 11, "skipped": 1, "succeeded": 9,
               "failed": 0, "unfinished": 2, "convertedBy": { "alpha": 5, "gamma": 4 } },
  "files": [
    { "file": "cluster:/videos/trip.mp4", "output": "cluster:/videos/converted/trip.webm",
      "storedOn": ["alpha"], "job": "...", "status": "succeeded", "node": "alpha", "seconds": 41.5 },
    ...
  ]
}
```

Conversions still running after `wait` seconds keep running; follow them on
System Settings > Cluster Jobs. Running the launcher again is safe: a video
whose output exists is skipped, and one an earlier run is still converting is
picked up instead of being converted twice.

## The job

One job converts one video. `ffmpeg.videoConvert` only writes the output when
ffmpeg succeeds, so a failed job never leaves half a file behind, and its
`FFmpegError` fails the job with ffmpeg's message.

```javascript
requirelib("filelib");

function run(job) {
    var a = job.args || {};
    if (!a.input || !a.output) {
        throw new Error("args.input and args.output are required");
    }

    //The scheduler only sends this job to nodes with ffmpeg, but a node can
    //lose it between the capability report and the start of the job
    if (!requirelib("ffmpeg")) {
        throw new Error("ffmpeg is not available on this node");
    }
    if (!filelib.fileExists(a.input)) {
        throw new Error("input file not found: " + a.input);
    }

    job.log("Converting " + a.input + " on node " + job.node);
    job.progress(0.05);

    var started = Date.now();
    ffmpeg.videoConvert(a.input, a.output, a.resolution || "", a.quality || 0);

    job.progress(1);
    var seconds = Math.round((Date.now() - started) / 100) / 10;
    job.log("Done in " + seconds + " s");

    return {
        input: a.input,
        output: a.output,
        inputBytes: filelib.filesize(a.input),
        outputBytes: filelib.filesize(a.output),
        node: job.node,
        seconds: seconds
    };
}
```

## The launcher

The launcher checks that some online node has ffmpeg (otherwise the jobs
would wait forever), creates the output folder once, and submits a job per
video. `cluster.list` returns the namespace records of the folder, which
also say which nodes hold each file:

```javascript
var records = cluster.list(folder);
for (var r = 0; r < records.length; r++) {
    var rec = records[r];
    if (rec.isDir || VIDEO_EXTENSIONS.indexOf(extensionOf(rec.path)) < 0) {
        continue;
    }
    var src = "cluster:" + rec.path;   // records hold namespace paths such as /videos/a.mp4
    var dst = outFolder + "/" + nameWithoutExtension(rec.path) + "." + format;
    if (filelib.fileExists(dst) || inFlight[dst]) {
        continue;                      // converted before, or still converting
    }
    ids.push(cluster.jobs.submit({
        name: "Convert " + src.split("/").pop() + " to " + format.toUpperCase(),
        script: "ffmpeg_batch.job.agi",
        args: { input: src, output: dst, resolution: resolution, quality: quality },
        inputs: [src],          // prefer a node that already stores this video
        features: ["ffmpeg"],   // only nodes with ffmpeg may take it
        timeout: 6 * 3600
    }));
}
```

`inFlight` maps the output paths of your unfinished jobs, read from
`cluster.jobs.list()` (which returns everyone's jobs to an administrator, so
filter on `spec.owner === USERNAME`). The jobs are then collected against one
deadline, as shown in [Running work on a cluster](cluster-jobs.html#waiting-for-many-jobs).

## Notes

- Inputs and outputs must be on `cluster:/`: a job may run on any node, and
  `user:/` is local to each one.
- Locality is a preference, not a rule. When the node holding a video is
  busy, another node with ffmpeg may take the job and read the video over
  the network; the scoring weights are on the Cluster Settings page.
- At most as many jobs as a node has CPU cores run on it at once; the rest
  wait in the queue. ffmpeg itself uses several cores, so a node converting
  many videos at once is mostly limited by its CPU anyway.
- One video is converted by one node. ffmpeg's AGI functions convert whole
  files, so a single long video cannot be split across nodes.
