package appstore

import (
	"bytes"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"go.yaml.in/yaml/v3"
)

/*
	project.go

	A compose file opened for reading and changing. It is kept as the tree of
	its YAML nodes, so that everything the store does not know about stays the
	way its author wrote it. Ports, folders and settings are found in both the
	short and the long form of the compose format.
*/

const storeKey = "x-casaos"

var (
	//composeVariable finds $NAME, ${NAME}, ${NAME:-default} and the escaped $$
	composeVariable = regexp.MustCompile(`\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?[-?][^{}$]*)?\}|\$([A-Za-z_][A-Za-z0-9_]*)`)

	windowsPath = regexp.MustCompile(`^[A-Za-z]:[\\/]`)
)

type composeService struct {
	name string
	node *yaml.Node
}

type project struct {
	document *yaml.Node
	root     *yaml.Node
	services []composeService
}

// portEntry is one item of a service's ports
type portEntry struct {
	key       string //service/target/protocol
	service   string
	target    string //Inside the container: 80 or 8000-8010
	published string //On this server, "" when Docker picks one
	hostIP    string
	protocol  string

	list, item *yaml.Node
}

// mountEntry is a folder or file of this server a service uses
type mountEntry struct {
	key      string //service:target
	service  string
	source   string
	target   string
	readOnly bool
	pipe     bool //A Windows named pipe

	list, item *yaml.Node
}

// envEntry is one environment setting of a service
type envEntry struct {
	key     string //service/name
	service string
	name    string
	value   string

	node   *yaml.Node
	inList bool //Written as NAME=value
}

// openProject reads a compose file. JSON is YAML too, so it also reads what
// `docker compose config --format json` prints
func openProject(content string) (result *project, err error) {
	//The file comes from the internet: a parser bug must not stop the server
	defer func() {
		if r := recover(); r != nil {
			result, err = nil, fmt.Errorf("unreadable compose file: %v", r)
		}
	}()
	document := &yaml.Node{}
	if err := yaml.Unmarshal([]byte(content), document); err != nil {
		return nil, err
	}
	if document.Kind != yaml.DocumentNode || len(document.Content) == 0 || document.Content[0].Kind != yaml.MappingNode {
		return nil, errors.New("this is not a compose file")
	}
	if usesReferences(document) {
		//Editing what one service inherits must not change what another does
		var err error
		if document, err = (&expansion{}).copy(document, 0); err != nil {
			return nil, err
		}
	}
	p := &project{document: document, root: document.Content[0]}
	services := mapValue(p.root, "services")
	if services == nil || services.Kind != yaml.MappingNode || len(services.Content) == 0 {
		return nil, errors.New("no services in the compose file")
	}
	for i := 0; i+1 < len(services.Content); i += 2 {
		node := resolveAlias(services.Content[i+1])
		if node.Kind == yaml.MappingNode {
			p.services = append(p.services, composeService{name: services.Content[i].Value, node: node})
		}
	}
	return p, nil
}

/* ---------- Aliases and merge keys ---------- */

// Limits of a file with its aliases written out. A few lines of them can stand
// for more than the memory holds, or for themselves
const (
	maxExpandedNodes = 100000
	maxExpandedText  = 4 << 20
	maxExpandedDepth = 100
)

func isMergeKey(node *yaml.Node) bool {
	return node.Kind == yaml.ScalarNode && node.Value == "<<" && node.ShortTag() == "!!merge"
}

// usesReferences reports whether a file has aliases or merge keys
func usesReferences(node *yaml.Node) bool {
	if node.Kind == yaml.AliasNode || isMergeKey(node) {
		return true
	}
	for _, child := range node.Content {
		if usesReferences(child) {
			return true
		}
	}
	return false
}

// expansion copies a file with every alias and merge key (<<: *defaults)
// written out, so that what a service inherits is seen like everything else
type expansion struct{ nodes, text int }

func (e *expansion) copy(node *yaml.Node, depth int) (*yaml.Node, error) {
	node = resolveAlias(node)
	e.nodes++
	e.text += len(node.Value)
	if e.nodes > maxExpandedNodes || e.text > maxExpandedText || depth > maxExpandedDepth {
		return nil, errors.New("the aliases of the compose file stand for too much")
	}
	result := *node
	result.Anchor, result.Content = "", nil

	//Keys written here win over merged ones
	taken := map[string]bool{}
	if node.Kind == yaml.MappingNode {
		for i := 0; i+1 < len(node.Content); i += 2 {
			if !isMergeKey(node.Content[i]) {
				taken[node.Content[i].Value] = true
			}
		}
	}
	for i := 0; i < len(node.Content); i++ {
		if node.Kind == yaml.MappingNode && i+1 < len(node.Content) && isMergeKey(node.Content[i]) {
			//One mapping, or a list of which the first wins
			sources := []*yaml.Node{resolveAlias(node.Content[i+1])}
			if sources[0].Kind == yaml.SequenceNode {
				sources = sources[0].Content
			}
			for _, source := range sources {
				merged, err := e.copy(source, depth+1)
				if err != nil {
					return nil, err
				}
				if merged.Kind != yaml.MappingNode {
					return nil, errors.New("only a mapping can be merged with <<")
				}
				for k := 0; k+1 < len(merged.Content); k += 2 {
					if key := merged.Content[k].Value; !taken[key] {
						taken[key] = true
						result.Content = append(result.Content, merged.Content[k], merged.Content[k+1])
					}
				}
			}
			i++ //Its value
			continue
		}
		child, err := e.copy(node.Content[i], depth+1)
		if err != nil {
			return nil, err
		}
		result.Content = append(result.Content, child)
	}
	return &result, nil
}

// text writes the compose file
func (p *project) text() (string, error) {
	var buffer bytes.Buffer
	encoder := yaml.NewEncoder(&buffer)
	encoder.SetIndent(2)
	if err := encoder.Encode(p.document); err != nil {
		return "", err
	}
	if err := encoder.Close(); err != nil {
		return "", err
	}
	return buffer.String(), nil
}

// mapValue returns the value of a key, or nil
func mapValue(node *yaml.Node, key string) *yaml.Node {
	if node == nil || node.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			return resolveAlias(node.Content[i+1])
		}
	}
	return nil
}

// mapText returns the single value of a key, or ""
func mapText(node *yaml.Node, key string) string {
	if value := mapValue(node, key); value != nil {
		return scalarValue(value)
	}
	return ""
}

// textNode is a quoted string, so that 8080 or yes stays a text
func textNode(value string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: value, Style: yaml.DoubleQuotedStyle}
}

// setText replaces the value of a key or adds it
func setText(node *yaml.Node, key string, value string) {
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			node.Content[i+1] = textNode(value)
			return
		}
	}
	node.Content = append(node.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, textNode(value))
}

// removeKey deletes a key and its value
func removeKey(node *yaml.Node, key string) {
	for i := 0; i+1 < len(node.Content); i += 2 {
		if node.Content[i].Value == key {
			node.Content = append(node.Content[:i:i], node.Content[i+2:]...)
			return
		}
	}
}

// removeItem deletes one item of a list
func removeItem(list *yaml.Node, item *yaml.Node) {
	for i, other := range list.Content {
		if other == item {
			list.Content = append(list.Content[:i:i], list.Content[i+1:]...)
			return
		}
	}
}

// items returns the entries of a list below key, or nil
func items(node *yaml.Node, key string) (*yaml.Node, []*yaml.Node) {
	list := mapValue(node, key)
	if list == nil || list.Kind != yaml.SequenceNode {
		return nil, nil
	}
	//A copy, as entries may be removed while going through them
	return list, append([]*yaml.Node{}, list.Content...)
}

// substitute replaces the variables a store expects its app platform to set.
// Others, and an escaped $$, stay as they are: compose takes their default, as
// mod/docker does not let it see the environment of ArozOS
func substitute(text string, values map[string]string) string {
	return composeVariable.ReplaceAllStringFunc(text, func(match string) string {
		groups := composeVariable.FindStringSubmatch(match)
		value, known := values[groups[1]+groups[2]]
		if !known {
			return match
		}
		return escapeDollar(value)
	})
}

// escapeDollar keeps compose from reading a $ as the start of a variable
func escapeDollar(text string) string {
	return strings.ReplaceAll(text, "$", "$$")
}

// unescapeDollar undoes escapeDollar
func unescapeDollar(text string) string {
	return strings.ReplaceAll(text, "$$", "$")
}

// substitute replaces variables in every value of the file
func (p *project) substitute(values map[string]string) {
	var walk func(node *yaml.Node)
	walk = func(node *yaml.Node) {
		if node.Kind == yaml.ScalarNode && strings.Contains(node.Value, "$") {
			if changed := substitute(node.Value, values); changed != node.Value {
				style := node.Style & (yaml.LiteralStyle | yaml.FoldedStyle)
				if style == 0 {
					style = yaml.DoubleQuotedStyle
				}
				node.Value, node.Tag, node.Style = changed, "!!str", style
			}
		}
		for i, child := range node.Content {
			if node.Kind == yaml.MappingNode && i%2 == 0 {
				continue //A key
			}
			walk(child)
		}
	}
	walk(p.root)
}

// removeStoreBlocks takes out what is only meant for the store
func (p *project) removeStoreBlocks() {
	removeKey(p.root, storeKey)
	for _, service := range p.services {
		removeKey(service.node, storeKey)
	}
}

/* ---------- Ports ---------- */

// portRange reads 8080 or 8000-8010
func portRange(text string) (first int, last int, ok bool) {
	from, to, isRange := strings.Cut(text, "-")
	first, err := strconv.Atoi(from)
	if err != nil {
		return 0, 0, false
	}
	last = first
	if isRange {
		if last, err = strconv.Atoi(to); err != nil {
			return 0, 0, false
		}
	}
	return first, last, first >= 1 && last <= 65535 && first <= last
}

// parsePort reads the short form [[ip:]published:]target[/protocol]
func parsePort(text string) (hostIP, published, target, protocol string) {
	text, protocol, _ = strings.Cut(text, "/")
	target = text
	if i := strings.LastIndex(text, ":"); i >= 0 {
		published, target = text[:i], text[i+1:]
		if i := strings.LastIndex(published, ":"); i >= 0 {
			hostIP, published = strings.Trim(published[:i], "[]"), published[i+1:]
		}
	}
	return hostIP, published, target, protocol
}

// ports returns the published ports of every service
func (p *project) ports() []*portEntry {
	results := []*portEntry{}
	seen := map[string]int{}
	for _, service := range p.services {
		list, entries := items(service.node, "ports")
		for _, item := range entries {
			node := resolveAlias(item)
			entry := &portEntry{service: service.name, list: list, item: item}
			switch node.Kind {
			case yaml.ScalarNode:
				entry.hostIP, entry.published, entry.target, entry.protocol = parsePort(scalarValue(node))
			case yaml.MappingNode:
				entry.hostIP = mapText(node, "host_ip")
				entry.published = mapText(node, "published")
				entry.target = mapText(node, "target")
				entry.protocol = mapText(node, "protocol")
			}
			if entry.protocol = strings.ToLower(entry.protocol); entry.protocol == "" {
				entry.protocol = "tcp"
			}
			if _, _, ok := portRange(entry.target); !ok {
				continue
			}
			if _, _, ok := portRange(entry.published); !ok && entry.published != "" {
				continue
			}
			entry.key = entry.service + "/" + entry.target + "/" + entry.protocol
			if seen[entry.key]++; seen[entry.key] > 1 {
				entry.key += "#" + strconv.Itoa(seen[entry.key])
			}
			results = append(results, entry)
		}
	}
	return results
}

// change sets the port on this server and the one inside the container
func (e *portEntry) change(published string, target string) {
	e.published, e.target = published, target
	node := resolveAlias(e.item)
	if node.Kind == yaml.MappingNode {
		setText(node, "published", published)
		setText(node, "target", target)
		return
	}
	text := published + ":" + target
	if e.hostIP != "" {
		ip := e.hostIP
		if strings.Contains(ip, ":") {
			ip = "[" + ip + "]"
		}
		text = ip + ":" + text
	}
	*node = *textNode(text + "/" + e.protocol)
}

/* ---------- Folders ---------- */

// isHostPath tells a path of this server from the name of a Docker volume
func isHostPath(source string) bool {
	return strings.HasPrefix(source, "/") || strings.HasPrefix(source, ".") || strings.HasPrefix(source, "~") ||
		strings.HasPrefix(source, `\`) || windowsPath.MatchString(source)
}

// splitVolume reads the short form [source:]target[:options]
func splitVolume(text string) (source, target, options string) {
	start := 0
	if windowsPath.MatchString(text) {
		start = 2
	}
	i := strings.Index(text[start:], ":")
	if i < 0 {
		return "", text, ""
	}
	source = text[:start+i]
	target, options, _ = strings.Cut(text[start+i+1:], ":")
	return source, target, options
}

// mounts returns what every service uses of this server's file system
func (p *project) mounts() []*mountEntry {
	results := []*mountEntry{}
	seen := map[string]int{}
	for _, service := range p.services {
		list, entries := items(service.node, "volumes")
		for _, item := range entries {
			node := resolveAlias(item)
			entry := &mountEntry{service: service.name, list: list, item: item}
			switch node.Kind {
			case yaml.ScalarNode:
				text := scalarValue(node)
				if strings.Contains(text, "${") {
					continue //Only known once compose filled it in
				}
				options := ""
				entry.source, entry.target, options = splitVolume(text)
				for _, option := range strings.Split(options, ",") {
					entry.readOnly = entry.readOnly || option == "ro"
				}
			case yaml.MappingNode:
				kind := mapText(node, "type")
				entry.source = mapText(node, "source")
				entry.target = mapText(node, "target")
				entry.readOnly = mapText(node, "read_only") == "true"
				entry.pipe = kind == "npipe"
				if kind != "" && kind != "bind" && !entry.pipe {
					continue
				}
			}
			if entry.target == "" || (!entry.pipe && !isHostPath(entry.source)) {
				continue
			}
			entry.key = entry.service + ":" + entry.target
			if seen[entry.key]++; seen[entry.key] > 1 {
				entry.key += "#" + strconv.Itoa(seen[entry.key])
			}
			results = append(results, entry)
		}
	}
	return results
}

// change sets the folder on this server
func (e *mountEntry) change(source string) {
	e.source = source
	node := resolveAlias(e.item)
	escaped := escapeDollar(source)
	if node.Kind == yaml.MappingNode {
		setText(node, "source", escaped)
		return
	}
	_, target, options := splitVolume(node.Value)
	if !strings.Contains(source, ":") {
		text := escaped + ":" + target
		if options != "" {
			text += ":" + options
		}
		*node = *textNode(text)
		return
	}

	//The short form cannot hold a path with a colon in it
	long := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	setText(long, "type", "bind")
	setText(long, "source", escaped)
	setText(long, "target", target)
	bind := &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	for _, option := range strings.Split(options, ",") {
		switch option {
		case "ro":
			long.Content = append(long.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "read_only"},
				&yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: "true"})
		case "z", "Z":
			setText(bind, "selinux", option)
		case "shared", "slave", "private", "rshared", "rslave", "rprivate":
			setText(bind, "propagation", option)
		}
	}
	if len(bind.Content) > 0 {
		long.Content = append(long.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: "bind"}, bind)
	}
	*node = *long
}

/* ---------- Docker volumes ---------- */

// volumeEntry is a named volume of the volumes section
type volumeEntry struct {
	name     string //What Docker calls it
	device   string //driver_opts.device: usually the folder it is bound to
	external bool   //Made by somebody else
	custom   bool   //Not the name compose would give it in this project
}

// volumes returns the named volumes of a compose project
func (p *project) volumes(projectName string) []volumeEntry {
	results := []volumeEntry{}
	p.eachIn("volumes", func(key string, node *yaml.Node) {
		entry := volumeEntry{name: mapText(node, "name"), device: mapText(mapValue(node, "driver_opts"), "device")}
		if external := mapValue(node, "external"); external != nil {
			//true, or the old form {name: x}
			entry.external = external.Kind == yaml.MappingNode || (scalarValue(external) != "" && scalarValue(external) != "false")
			if entry.name == "" {
				entry.name = mapText(external, "name")
			}
		}
		own := projectName + "_" + key
		entry.custom = entry.name != "" && entry.name != own
		if entry.name == "" {
			if entry.name = own; entry.external {
				entry.name = key
			}
		}
		results = append(results, entry)
	})
	return results
}

// ownVolumes names the volumes Docker keeps for a stack, leaving out those of
// others
func (p *project) ownVolumes(projectName string) []string {
	results := []string{}
	for _, volume := range p.volumes(projectName) {
		if !volume.external {
			results = append(results, volume.name)
		}
	}
	return results
}

// hostFolders returns every folder or file of this server a stack works on:
// those of its services and those its volumes are bound to
func (p *project) hostFolders() []string {
	results := []string{}
	for _, mount := range p.mounts() {
		results = append(results, unescapeDollar(mount.source))
	}
	for _, volume := range p.volumes("") {
		if isHostPath(volume.device) {
			results = append(results, unescapeDollar(volume.device))
		}
	}
	return results
}

/* ---------- Settings ---------- */

// environment returns the settings of every service in the order they were
// written
func (p *project) environment() []*envEntry {
	results := []*envEntry{}
	for _, service := range p.services {
		node := mapValue(service.node, "environment")
		if node == nil {
			continue
		}
		add := func(name string, value string, node *yaml.Node, inList bool) {
			if name = strings.TrimSpace(name); name != "" {
				results = append(results, &envEntry{key: service.name + "/" + name, service: service.name, name: name, value: value, node: node, inList: inList})
			}
		}
		switch node.Kind {
		case yaml.MappingNode:
			for i := 0; i+1 < len(node.Content); i += 2 {
				value := resolveAlias(node.Content[i+1])
				if value.Kind == yaml.ScalarNode {
					text := value.Value
					if value.ShortTag() == "!!null" {
						text = ""
					}
					add(node.Content[i].Value, text, value, false)
				}
			}
		case yaml.SequenceNode:
			for _, item := range node.Content {
				if item = resolveAlias(item); item.Kind == yaml.ScalarNode && item.ShortTag() != "!!null" {
					name, value, _ := strings.Cut(item.Value, "=")
					add(name, value, item, true)
				}
			}
		}
	}
	return results
}

// shown is the value as an administrator reads it: with a single $, unless the
// store uses the rules of compose in it
func (e *envEntry) shown() string {
	if strings.Contains(strings.ReplaceAll(e.value, "$$", ""), "$") {
		return e.value
	}
	return unescapeDollar(e.value)
}

// change sets the value, taken literally
func (e *envEntry) change(value string) {
	e.value = escapeDollar(value)
	if e.inList {
		*e.node = *textNode(e.name + "=" + e.value)
		return
	}
	*e.node = *textNode(e.value)
}
