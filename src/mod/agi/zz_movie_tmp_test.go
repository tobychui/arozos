package agi

import (
	"os"
	"path/filepath"
	"testing"

	"imuslab.com/arozos/mod/agi/static"
)

func TestTmpMovieBrackets(t *testing.T) {
	src := os.Getenv("MOVIE_SRC")
	if src == "" {
		src = "../../web/Movie/backend"
	}
	u, dir := newFsTestUser(t)
	for _, f := range []string{
		"Video/Show [1080p]/Season [1]/a.mp4", "Video/Broken [1080p/b.mkv", "Video/Empty []/c.mp4",
		"Video/[-Sub] Title/d.mp4", "Video/Plain/p.mp4", "Video/Plain/._p.mp4", "Video/Plain/n.txt",
		"Video/Plain/.metadata/.trash/gone.mp4", "Video/.hide/h.mp4", "Video/loose [.mp4",
		"Movie/[Group] Film [END-]/f.mp4", "Anime/Title [/e1.mp4",
	} {
		p := filepath.Join(dir, filepath.FromSlash(f))
		os.MkdirAll(filepath.Dir(p), 0755)
		os.WriteFile(p, []byte("x"), 0644)
	}
	common, _ := os.ReadFile(filepath.Join(src, "common.js"))
	run := func(script, folder string) {
		vm, out := newStringFixVM(t), ""
		minimalGateway().injectFileLibFunctions(&static.AgiLibInjectionPayload{VM: vm, User: u})
		vm.Set("_out", func(s string) { out = s })
		vm.Set("folder", folder)
		body, _ := os.ReadFile(filepath.Join(src, script))
		stubs := `var includes=function(){}, requirelib=function(){}, sendJSONResp=function(s){_out(s)};
			var imagelib={loadThumbString:function(){return ""}}; filelib.writeFile=function(){}; filelib.mkdir=function(){};
			var _g=filelib.glob; filelib.glob=function(p){return p==="/"?["test:/"]:_g(p)};
			var forceRefresh="1";` + "\n"
		if _, err := vm.Run(stubs + string(common) + "\n" + string(body)); err != nil {
			t.Errorf("%s %s: %v", script, folder, err)
			return
		}
		t.Logf("%s %s\n%s", script, folder, out)
	}
	run("getLibrary.js", "")
	run("getEpisodes.js", "test:/Video/Broken [1080p/")
	run("getEpisodes.js", "test:/Video/Show [1080p]/Season [1]/")
}
