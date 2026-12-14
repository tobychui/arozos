package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"path"
	"sort"
	"strings"
	"text/tabwriter"

	"imuslab.com/arozos/mod/backup/repo"
)

func cmdSnapshots(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("snapshots", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the snapshots as JSON")
	removed := fs.Bool("removed", false, "also list removed snapshots that can still be restored")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup snapshots [options] <location>")
		fmt.Fprintln(stderr, "\nLists the snapshots of a versioned backup, oldest first.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 1 {
		fs.Usage()
		return exitUsage
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	snaps, err := r.Snapshots(ctx)
	if err != nil {
		return fail(stderr, err)
	}
	if *removed {
		rs, err := r.RemovedSnapshots(ctx)
		if err != nil {
			return fail(stderr, err)
		}
		snaps = append(snaps, rs...)
		sort.SliceStable(snaps, func(i, j int) bool { return snaps[i].Time.Before(snaps[j].Time) })
	}
	if *asJSON {
		out := make([]json.RawMessage, 0, len(snaps))
		for _, s := range snaps {
			b, err := s.MarshalView()
			if err != nil {
				return fail(stderr, err)
			}
			out = append(out, b)
		}
		if err := printJSON(stdout, out); err != nil {
			return fail(stderr, err)
		}
		return exitOK
	}
	if len(snaps) == 0 {
		fmt.Fprintln(stdout, "No snapshots yet.")
		return exitOK
	}
	tw := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	fmt.Fprintln(tw, "ID\tTime\tFiles\tSize\tLabel\tNotes")
	for _, s := range snaps {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", s.ID.Short(), stamp(s.Time), formatCount(s.Stats.Files), formatBytes(s.Stats.Bytes), s.Label, snapshotNotes(s))
	}
	tw.Flush()
	return exitOK
}

// nodeView is the JSON form of a file or folder.
type nodeView struct {
	Path    string `json:"path"`
	Type    string `json:"type"`
	Size    int64  `json:"size"`
	ModTime string `json:"mtime"`
	Target  string `json:"target,omitempty"`
}

func viewOf(p string, n *repo.Node) nodeView {
	return nodeView{Path: p, Type: n.Type, Size: n.Size, ModTime: n.ModTime.UTC().Format("2006-01-02T15:04:05Z07:00"), Target: n.Target}
}

func displayName(p string, n *repo.Node) string {
	switch n.Type {
	case repo.TypeDir:
		return p + "/"
	case repo.TypeSymlink:
		return p + " -> " + n.Target
	}
	return p
}

func cmdLs(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("ls", flag.ContinueOnError)
	fs.SetOutput(stderr)
	long := fs.Bool("l", false, "show size and time")
	recursive := fs.Bool("r", false, "list the folders below too")
	asJSON := fs.Bool("json", false, "print the list as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup ls [options] <location> <snapshot> [folder]")
		fmt.Fprintln(stderr, "\nLists the files of a snapshot. <snapshot> is an id from \"arozbackup snapshots\",")
		fmt.Fprintln(stderr, "at least its first 4 characters, or latest.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) < 2 || len(pos) > 3 {
		fs.Usage()
		return exitUsage
	}
	dir := ""
	if len(pos) == 3 {
		dir = pos[2]
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	s, err := findSnapshot(ctx, r, pos[1])
	if err != nil {
		return fail(stderr, err)
	}
	top, err := r.Lookup(ctx, s, dir)
	if err != nil {
		return fail(stderr, err)
	}
	dir, _ = repo.CleanPath(dir)
	var list []nodeView
	var names []string
	add := func(p string, n *repo.Node) {
		if *asJSON {
			list = append(list, viewOf(p, n))
			return
		}
		name := displayName(p, n)
		if *long {
			size := "-"
			if n.Type == repo.TypeFile {
				size = formatBytes(n.Size)
			}
			name = fmt.Sprintf("%s  %9s  %s", stamp(n.ModTime), size, name)
		}
		names = append(names, name)
	}
	switch {
	case top.Type != repo.TypeDir:
		add(dir, top)
	case *recursive:
		err = r.Walk(ctx, s, dir, func(p string, n *repo.Node) error {
			add(p, n)
			return nil
		})
	default:
		var nodes []repo.Node
		nodes, err = r.ReadDir(ctx, s, dir)
		for i := range nodes {
			add(path.Join(dir, nodes[i].Name), &nodes[i])
		}
	}
	if err != nil {
		return fail(stderr, err)
	}
	if *asJSON {
		if list == nil {
			list = []nodeView{}
		}
		if err := printJSON(stdout, list); err != nil {
			return fail(stderr, err)
		}
		return exitOK
	}
	for _, n := range names {
		fmt.Fprintln(stdout, n)
	}
	return exitOK
}

// matcher returns a name test for a find pattern: a wildcard pattern when
// it has * ? or [, else "contains"; case is ignored.
func matcher(pattern string) (func(string) bool, error) {
	p := strings.ToLower(pattern)
	if strings.ContainsAny(p, "*?[") {
		if _, err := path.Match(p, ""); err != nil {
			return nil, fmt.Errorf("bad pattern %q: %w", pattern, err)
		}
		return func(name string) bool {
			ok, _ := path.Match(p, strings.ToLower(name))
			return ok
		}, nil
	}
	return func(name string) bool { return strings.Contains(strings.ToLower(name), p) }, nil
}

// matchView is the JSON form of a find result.
type matchView struct {
	Snapshot string `json:"snapshot"`
	Time     string `json:"time"`
	nodeView
}

func cmdFind(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("find", flag.ContinueOnError)
	fs.SetOutput(stderr)
	only := fs.String("snapshot", "", "search only this `snapshot`")
	limit := fs.Int("limit", 200, "stop after this many results (0 for no limit)")
	asJSON := fs.Bool("json", false, "print the results as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup find [options] <location> <pattern>")
		fmt.Fprintln(stderr, "\nFinds files and folders by name in every snapshot, newest first. Each")
		fmt.Fprintln(stderr, "version of a file is listed once, with the newest snapshot that holds it.")
		fmt.Fprintln(stderr, "A pattern with * ? or [ is a wildcard pattern (*.jpg); anything else")
		fmt.Fprintln(stderr, "matches names that contain it. Case is ignored.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 2 || *limit < 0 {
		fs.Usage()
		return exitUsage
	}
	match, err := matcher(pos[1])
	if err != nil {
		fmt.Fprintf(stderr, "arozbackup: %v\n", err)
		return exitUsage
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	var snaps []*repo.Snapshot
	if *only != "" {
		s, err := findSnapshot(ctx, r, *only)
		if err != nil {
			return fail(stderr, err)
		}
		snaps = []*repo.Snapshot{s}
	} else if snaps, err = r.Snapshots(ctx); err != nil {
		return fail(stderr, err)
	}
	var found []matchView
	tw := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	n := 0
	err = r.Find(ctx, snaps, match, *limit, func(m repo.Match) error {
		n++
		if *asJSON {
			found = append(found, matchView{m.Snapshot.ID.String(), m.Snapshot.Time.UTC().Format("2006-01-02T15:04:05Z07:00"), viewOf(m.Path, &m.Node)})
			return nil
		}
		size := "-"
		if m.Node.Type == repo.TypeFile {
			size = formatBytes(m.Node.Size)
		}
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", stamp(m.Snapshot.Time), m.Snapshot.ID.Short(), size, displayName(m.Path, &m.Node))
		return nil
	})
	if err != nil {
		return fail(stderr, err)
	}
	if *asJSON {
		if found == nil {
			found = []matchView{}
		}
		if err := printJSON(stdout, found); err != nil {
			return fail(stderr, err)
		}
		return exitOK
	}
	tw.Flush()
	switch {
	case n == 0:
		fmt.Fprintln(stderr, "Nothing found.")
	case *limit > 0 && n >= *limit:
		fmt.Fprintf(stderr, "Showing the first %d results; use -limit to see more.\n", *limit)
	}
	return exitOK
}

func cmdCat(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("cat", flag.ContinueOnError)
	fs.SetOutput(stderr)
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup cat [options] <location> <snapshot> <file>")
		fmt.Fprintln(stderr, "\nWrites one file of a snapshot to standard output.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 3 {
		fs.Usage()
		return exitUsage
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	s, err := findSnapshot(ctx, r, pos[1])
	if err != nil {
		return fail(stderr, err)
	}
	n, err := r.Lookup(ctx, s, pos[2])
	if err != nil {
		return fail(stderr, err)
	}
	if n.Type != repo.TypeFile {
		return fail(stderr, fmt.Errorf("%s is not a file", pos[2]))
	}
	if _, err := r.WriteFile(ctx, n, stdout); err != nil {
		return fail(stderr, err)
	}
	return exitOK
}

// changeMarks are the first column of diff output.
var changeMarks = map[string]string{repo.Added: "+", repo.Removed: "-", repo.Modified: "M"}

func cmdDiff(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("diff", flag.ContinueOnError)
	fs.SetOutput(stderr)
	asJSON := fs.Bool("json", false, "print the changes as JSON")
	sf := addSecretFlags(fs)
	fs.Usage = func() {
		fmt.Fprintln(stderr, "Usage: arozbackup diff [options] <location> <snapshot> <snapshot>")
		fmt.Fprintln(stderr, "\nLists what changed from the first snapshot to the second: + added,")
		fmt.Fprintln(stderr, "- removed, M modified.")
		fmt.Fprint(stderr, secretHelp)
		fs.PrintDefaults()
	}
	pos, err := parse(fs, args)
	if err != nil {
		return parseExit(err)
	}
	if len(pos) != 3 {
		fs.Usage()
		return exitUsage
	}
	r, tree, err := openRepo(ctx, pos[0], sf, stderr)
	if err != nil {
		return fail(stderr, err)
	}
	defer tree.Close()
	a, err := findSnapshot(ctx, r, pos[1])
	if err != nil {
		return fail(stderr, err)
	}
	b, err := findSnapshot(ctx, r, pos[2])
	if err != nil {
		return fail(stderr, err)
	}
	changes := []repo.Change{}
	counts := map[string]int{}
	err = r.Diff(ctx, a, b, func(c repo.Change) error {
		counts[c.Kind]++
		if *asJSON {
			changes = append(changes, c)
			return nil
		}
		n := c.New
		if n == nil {
			n = c.Old
		}
		fmt.Fprintf(stdout, "%s %s\n", changeMarks[c.Kind], displayName(c.Path, n))
		return nil
	})
	if err != nil {
		return fail(stderr, err)
	}
	if *asJSON {
		if err := printJSON(stdout, changes); err != nil {
			return fail(stderr, err)
		}
		return exitOK
	}
	fmt.Fprintf(stderr, "%d added, %d removed, %d modified.\n", counts[repo.Added], counts[repo.Removed], counts[repo.Modified])
	return exitOK
}
