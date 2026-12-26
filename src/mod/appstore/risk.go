package appstore

import (
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"

	"go.yaml.in/yaml/v3"
)

/*
	risk.go

	What an app may do on this server beyond running in its container. A setting
	of the compose format that is not known to be harmless is listed too, so
	that a new feature of Docker does not slip through.
*/

// Kinds of access
const (
	accessPrivileged   = "privileged"
	accessHostNetwork  = "hostnetwork"
	accessNamespace    = "namespace"  //pid, ipc, uts or user names of the server
	accessContainer    = "container"  //Shares parts of another container
	accessDockerSocket = "docker"     //Controls Docker, and so the server
	accessDevice       = "device"     //
	accessCapability   = "capability" //
	accessUnconfined   = "unconfined" //Other security rules than usual
	accessAllData      = "alldata"    //The data of every app
	accessShared       = "shared"     //The data of one other app
	accessFolder       = "folder"     //A folder outside the data folder
	accessVolume       = "volume"     //A Docker volume that is not its own
	accessSetting      = "setting"    //A setting that is not known here
)

// Access is one thing an app may do. Danger means that an administrator has to
// agree to it first
type Access struct {
	ID      string
	Kind    string
	Service string
	Detail  string
	By      string //The stack whose data it is
	Danger  bool
}

// harmlessSettings only affect the container itself
var harmlessSettings = nameSet(`annotations attach blkio_config cap_drop command configs container_name
	cpu_count cpu_percent cpu_period cpu_quota cpu_rt_period cpu_rt_runtime cpu_shares cpus cpuset depends_on deploy
	dns dns_opt dns_search domainname entrypoint environment expose external_links extra_hosts group_add healthcheck
	hostname image init labels links logging mac_address mem_limit mem_reservation mem_swappiness memswap_limit
	networks oom_kill_disable oom_score_adj pids_limit platform ports profiles pull_policy read_only restart scale
	secrets shm_size stdin_open stop_grace_period stop_signal storage_opt sysctls tmpfs tty ulimits user volumes
	working_dir`)

// checkedSettings are looked at one by one below
var checkedSettings = nameSet(`cap_add devices device_cgroup_rules gpus ipc isolation network_mode pid privileged
	security_opt userns_mode uts volumes_from cgroup`)

// usualCapabilities are what every container has unless it is told otherwise
var usualCapabilities = nameSet(`AUDIT_WRITE CHOWN DAC_OVERRIDE FOWNER FSETID KILL MKNOD NET_BIND_SERVICE NET_RAW
	SETFCAP SETGID SETPCAP SETUID SYS_CHROOT`)

var harmlessSections = nameSet(`name version services volumes networks configs secrets`)

var dockerSocket = regexp.MustCompile(`(?i)(docker|podman|containerd)[^/\\]*(\.sock|_engine)$`)

func nameSet(names string) map[string]bool {
	set := map[string]bool{}
	for _, name := range strings.Fields(names) {
		set[name] = true
	}
	return set
}

// comparablePath is a path in the form two of them can be compared in
func comparablePath(path string) string {
	path = filepath.Clean(path)
	if runtime.GOOS == "windows" {
		path = strings.ToLower(path)
	}
	return path
}

// within reports whether path is root or something in it
func within(root string, path string) bool {
	root, path = comparablePath(root), comparablePath(path)
	if root == path {
		return true
	}
	return strings.HasPrefix(path, strings.TrimSuffix(root, string(filepath.Separator))+string(filepath.Separator))
}

// clockFiles are the files of this server that only hold its time zone
var clockFiles = nameSet(`/etc/localtime /etc/timezone`)

// clockFile reports whether a mount only passes on the time zone. The whole
// path counts: a private file or folder may be called timezone too
func clockFile(source string) bool {
	return clockFiles[filepath.ToSlash(filepath.Clean(source))]
}

// textItems returns the single values of a list, or a single value
func textItems(node *yaml.Node, key string) []string {
	list := scalarList{}
	if value := mapValue(node, key); value != nil {
		list.UnmarshalYAML(value)
	}
	return list
}

// access lists what the app may do. drives are folders whose content belongs to
// users of this server, which an administrator picks on purpose
func (p *project) access(dataDir string, drives []string) []Access {
	results := []Access{}
	seen := map[string]bool{}
	add := func(kind string, service string, detail string, danger bool) {
		item := Access{ID: kind + "|" + service + "|" + detail, Kind: kind, Service: service, Detail: detail, Danger: danger}
		if !seen[item.ID] {
			seen[item.ID] = true
			results = append(results, item)
		}
	}
	folder := func(service string, source string, readOnly bool) {
		switch {
		case dockerSocket.MatchString(source):
			add(accessDockerSocket, service, source, true)
		case comparablePath(source) == comparablePath(dataDir),
			comparablePath(source) == comparablePath(filepath.Join(dataDir, appDataFolder)):
			add(accessAllData, service, source, true)
		case within(dataDir, source):
		case readOnly && clockFile(source):
		default:
			chosen := false
			for _, drive := range drives {
				chosen = chosen || within(drive, source)
			}
			add(accessFolder, service, source, !chosen)
		}
	}

	for _, service := range p.services {
		node, name := service.node, service.name
		if privileged := mapText(node, "privileged"); privileged != "" && privileged != "false" {
			add(accessPrivileged, name, "", true)
		}
		if mode := mapText(node, "network_mode"); mode == "host" {
			add(accessHostNetwork, name, "", true)
		} else if strings.HasPrefix(mode, "container:") {
			add(accessContainer, name, strings.TrimPrefix(mode, "container:"), true)
		}
		for _, key := range []string{"pid", "ipc", "uts", "userns_mode", "cgroup"} {
			if mode := mapText(node, key); mode == "host" {
				add(accessNamespace, name, key, true)
			} else if strings.HasPrefix(mode, "container:") {
				add(accessContainer, name, strings.TrimPrefix(mode, "container:"), true)
			}
		}
		for _, item := range textItems(node, "volumes_from") {
			if strings.HasPrefix(item, "container:") {
				add(accessContainer, name, strings.TrimPrefix(item, "container:"), true)
			}
		}
		for _, capability := range textItems(node, "cap_add") {
			if !usualCapabilities[strings.TrimPrefix(strings.ToUpper(capability), "CAP_")] {
				add(accessCapability, name, capability, true)
			}
		}
		for _, option := range textItems(node, "security_opt") {
			if !strings.HasPrefix(option, "no-new-privileges") {
				add(accessUnconfined, name, option, true)
			}
		}
		if _, devices := items(node, "devices"); devices != nil {
			for _, item := range devices {
				item = resolveAlias(item)
				device := mapText(item, "source")
				if item.Kind == yaml.ScalarNode {
					device, _, _ = strings.Cut(scalarValue(item), ":")
				}
				add(accessDevice, name, device, true)
			}
		}
		for _, rule := range textItems(node, "device_cgroup_rules") {
			add(accessDevice, name, rule, true)
		}
		reservations := mapValue(mapValue(mapValue(node, "deploy"), "resources"), "reservations")
		if mapValue(node, "gpus") != nil || mapValue(reservations, "devices") != nil {
			add(accessDevice, name, "GPU", true)
		}
		for i := 0; i+1 < len(node.Content); i += 2 {
			key := node.Content[i].Value
			if !harmlessSettings[key] && !checkedSettings[key] && !strings.HasPrefix(key, "x-") && !emptyNode(node.Content[i+1]) {
				add(accessSetting, name, key, true)
			}
		}
	}

	for _, mount := range p.mounts() {
		folder(mount.service, mount.source, mount.readOnly)
	}

	//A volume can be a folder of the server in disguise, or that of another app:
	//one from outside, or any with a name compose would not give it here
	for _, volume := range p.volumes(mapText(p.root, "name")) {
		if volume.device != "" {
			folder("", volume.device, false)
		}
		if volume.external || volume.custom {
			add(accessVolume, "", volume.name, true)
		}
	}
	for _, section := range []string{"configs", "secrets"} {
		p.eachIn(section, func(name string, node *yaml.Node) {
			if file := mapText(node, "file"); file != "" {
				folder("", file, true)
			}
			if variable := mapText(node, "environment"); variable != "" {
				add(accessSetting, "", section+": "+variable, true)
			}
		})
	}
	for i := 0; i+1 < len(p.root.Content); i += 2 {
		if key := p.root.Content[i].Value; !harmlessSections[key] && !strings.HasPrefix(key, "x-") && !emptyNode(p.root.Content[i+1]) {
			add(accessSetting, "", key, true)
		}
	}

	sort.SliceStable(results, func(i, j int) bool { return results[i].Danger && !results[j].Danger })
	return results
}

// eachIn goes through the named entries of a top level section
func (p *project) eachIn(section string, visit func(name string, node *yaml.Node)) {
	list := mapValue(p.root, section)
	if list == nil || list.Kind != yaml.MappingNode {
		return
	}
	for i := 0; i+1 < len(list.Content); i += 2 {
		visit(list.Content[i].Value, resolveAlias(list.Content[i+1]))
	}
}

// emptyNode reports whether a value is null, "", an empty list or an empty map
func emptyNode(node *yaml.Node) bool {
	node = resolveAlias(node)
	if node.Kind == yaml.ScalarNode {
		return scalarValue(node) == ""
	}
	return len(node.Content) == 0
}
