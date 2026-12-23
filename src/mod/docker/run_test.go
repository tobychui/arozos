package docker

import (
	"strings"
	"testing"
)

func TestBuildRunArgs(t *testing.T) {
	tests := []struct {
		name     string
		cfg      RunConfig
		create   bool
		wantErr  bool
		contains []string // argv tokens that must all be present
		absent   []string // argv tokens that must NOT be present
	}{
		{
			name:     "minimal run is detached",
			cfg:      RunConfig{Image: "nginx:alpine"},
			contains: []string{"run", "-d", "nginx:alpine"},
		},
		{
			name:     "create is not detached",
			cfg:      RunConfig{Image: "nginx:alpine"},
			create:   true,
			contains: []string{"create", "nginx:alpine"},
			absent:   []string{"-d"},
		},
		{
			name: "full config",
			cfg: RunConfig{
				Image:         "registry.example.com:5000/team/app:1.0",
				Name:          "web1",
				Ports:         []string{"8080:80", "127.0.0.1:443:443/tcp"},
				Volumes:       []string{"/srv/data:/data", "named:/var/lib:ro"},
				Env:           []string{"FOO=bar", "DEBUG=1"},
				RestartPolicy: "unless-stopped",
				Network:       "mynet",
				Command:       "nginx -g daemon off;",
			},
			contains: []string{"--name", "web1", "-p", "8080:80", "-v", "/srv/data:/data",
				"-e", "FOO=bar", "--restart", "unless-stopped", "--network", "mynet",
				"registry.example.com:5000/team/app:1.0", "daemon"},
		},
		{"bad image", RunConfig{Image: "-rm"}, false, true, nil, nil},
		{"bad name", RunConfig{Image: "nginx", Name: "-x"}, false, true, nil, nil},
		{"bad port", RunConfig{Image: "nginx", Ports: []string{"--privileged"}}, false, true, nil, nil},
		{"bad volume relative dst", RunConfig{Image: "nginx", Volumes: []string{"/host:data"}}, false, true, nil, nil},
		{"bad env", RunConfig{Image: "nginx", Env: []string{"not-an-env"}}, false, true, nil, nil},
		{"bad restart", RunConfig{Image: "nginx", RestartPolicy: "sometimes"}, false, true, nil, nil},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			args, err := buildRunArgs(tt.cfg, tt.create)
			if tt.wantErr {
				if err == nil {
					t.Fatalf("buildRunArgs() expected error, got args %v", args)
				}
				return
			}
			if err != nil {
				t.Fatalf("buildRunArgs() unexpected error: %v", err)
			}
			joined := strings.Join(args, " ")
			for _, tok := range tt.contains {
				if !containsToken(args, tok) {
					t.Errorf("argv %q missing token %q", joined, tok)
				}
			}
			for _, tok := range tt.absent {
				if containsToken(args, tok) {
					t.Errorf("argv %q should not contain token %q", joined, tok)
				}
			}
		})
	}
}

func containsToken(args []string, tok string) bool {
	for _, a := range args {
		if a == tok {
			return true
		}
	}
	return false
}

func TestValidateVolume(t *testing.T) {
	tests := []struct {
		v       string
		wantErr bool
	}{
		{"/host:/container", false},
		{"named:/data", false},
		{"/host:/container:ro", false},
		{"/host:relative", true},
		{"-flag:/x", true},
		{"justonepart", true},
		{"a:b:c:d", true},
	}
	for _, tt := range tests {
		if err := validateVolume(tt.v); (err != nil) != tt.wantErr {
			t.Errorf("validateVolume(%q) err=%v, wantErr=%v", tt.v, err, tt.wantErr)
		}
	}
}

func TestMemorySwapFor(t *testing.T) {
	tests := []struct {
		memory string
		want   string
	}{
		{"512m", "1024m"},
		{"1G", "2G"},
		{"268435456", "536870912"},
		{"100b", "200b"},
		{"0", "0"},
		{"", ""},
		{"1.5g", ""},
		{"-1", ""},
		{"512mb", ""},
		{"9223372036854775807", ""},
		{"99999999999999999999g", ""},
	}
	for _, tt := range tests {
		got, err := memorySwapFor(tt.memory)
		if got != tt.want || (err != nil) != (tt.want == "") {
			t.Errorf("memorySwapFor(%q) = %q, %v, want %q", tt.memory, got, err, tt.want)
		}
	}
}

func TestBuildUpdateArgs(t *testing.T) {
	tests := []struct {
		name string
		cfg  UpdateConfig
		want string //Empty when an error is expected
	}{
		{"memory brings its swap total", UpdateConfig{Ref: "web", Memory: "256m"}, "update --memory 256m --memory-swap 512m web"},
		{"cpus leave memory alone", UpdateConfig{Ref: "web", CPUs: "1.5"}, "update --cpus 1.5 web"},
		{"everything", UpdateConfig{Ref: "web", RestartPolicy: "always", Memory: "1g", CPUs: "2"},
			"update --restart always --memory 1g --memory-swap 2g --cpus 2 web"},
		{"nothing to update", UpdateConfig{Ref: "web"}, ""},
		{"bad container", UpdateConfig{Ref: "--all", CPUs: "1"}, ""},
		{"bad memory", UpdateConfig{Ref: "web", Memory: "lots"}, ""},
		{"bad cpus", UpdateConfig{Ref: "web", CPUs: "-1"}, ""},
		{"bad restart policy", UpdateConfig{Ref: "web", RestartPolicy: "maybe"}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			args, err := buildUpdateArgs(tt.cfg)
			if got := strings.Join(args, " "); got != tt.want || (err != nil) != (tt.want == "") {
				t.Errorf("buildUpdateArgs() = %q, %v, want %q", got, err, tt.want)
			}
		})
	}
}
