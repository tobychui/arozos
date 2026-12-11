---
title: sysinfo
section: sysinfo
order: 150
---

## `sysinfo.getCPUUsage()`
Returns CPU usage percent.

```javascript
var cpu = sysinfo.getCPUUsage();
```

## `sysinfo.getRAMUsage()`
Returns `{used, total, percent}`.

```javascript
var ram = sysinfo.getRAMUsage();
```

## `sysinfo.getNetworkUsage()`
Returns `{rxRate, txRate, rxTotal, txTotal}` in bytes / bytes per second.

```javascript
var net = sysinfo.getNetworkUsage();
```

## `sysinfo.getDiskInfo()`
Returns logical disk info array.

```javascript
var disks = sysinfo.getDiskInfo();
```

## `sysinfo.getHostInfo()`
Returns `{os, arch, platform, kernel, cpu, threads}` for every user: Go's names
of the operating system and architecture (`linux`, `arm64`), the system's own
name (`Debian 12.5`, `Microsoft Windows 10 Pro`, `macOS 14.5`), the kernel
version, the processor model and the logical processors. Empty strings where a
value is unknown. Read once, without starting programs.

```javascript
var h = sysinfo.getHostInfo();
echo(h.platform + " on " + h.cpu + " (" + h.threads + " threads)");
```

## `sysinfo.getSystemLoad()`
Returns `{uptime, cores, load, cpu}` for every user: seconds since the host
booted, logical processors, the 1, 5 and 15 minute load average (`null` on
Windows) and `cpu` as `{user, system, idle, iowait, other}` in percent of all
processors since the previous reading (`null` when unknown).

```javascript
var l = sysinfo.getSystemLoad();
echo("up " + Math.floor(l.uptime / 3600) + " h, " + l.cpu.idle.toFixed(1) + "% idle");
```

## `sysinfo.getProcesses()` (admin only)
Returns every process of the host: `{pid, ppid, name, user, command, state, cpu,
time, rss, vms, mem, threads, started}`. `cpu` is the percent of one processor
used since the previous reading, `time` the processor seconds used so far, `rss`
/ `vms` bytes, `mem` the resident memory in percent of the RAM, `started` unix
milliseconds and `state` one letter (`R S D Z T I L`, Linux only, else `""`).
Readings are shared by all callers; when the last one is older than 30 seconds
the call takes 0.4 s longer to measure. Other users get `PermissionDenied`.

```javascript
var busy = sysinfo.getProcesses().sort(function (a, b) { return b.cpu - a.cpu; }).slice(0, 5);
sendJSONResp(busy);
```
