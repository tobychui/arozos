package agi

import "testing"

// Archive applets of the Terminal shell (web/Terminal/backend/shell/archive.js),
// run against the real ziplib.
func TestTerminalShellArchive(t *testing.T) {
	src := map[string]string{"src/a.txt": "A", "src/sub/b.txt": "B"}
	runShellCases(t, []shellCase{
		{name: "tar.gz round trip", files: src, lines: []string{`tar czf out.tgz src && mkdir x && tar xzf out.tgz -C x && cat x/src/a.txt x/src/sub/b.txt`}, out: "AB"},
		{name: "tar round trip", files: src, lines: []string{`tar -cf out.tar src; mkdir x; tar -x -f out.tar -C x; cat x/src/sub/b.txt`}, out: "B"},
		{name: "tar -v", files: src, lines: []string{`tar cvf out.tar src`}, err: "src/sub/b.txt"},
		{name: "tar t", files: src, lines: []string{`tar cf out.tar src; tar tf out.tar`}, err: "not supported", status: 2},
		{name: "tar without mode", lines: []string{`tar f x.tar`}, err: "exactly one", status: 2},
		{name: "gzip and gunzip", lines: []string{`printf 'hello' > g.txt; gzip g.txt; ls; gunzip g.txt.gz; cat g.txt`}, out: "g.txt.gz\nhello"},
		{name: "gzip -k", lines: []string{`printf 'hello' > g.txt; gzip -k g.txt; ls`}, out: "g.txt\ng.txt.gz\n"},
		{name: "unzip -l", files: src, lines: []string{`zip -q out.zip src; unzip -l out.zip`},
			out: "Archive:  out.zip\n   Length  Name\n---------  ----\n        0  src/\n        1  src/a.txt\n        0  src/sub/\n        1  src/sub/b.txt\n---------  -------\n        2  2 files\n"},
		{name: "unzip -d", files: src, lines: []string{`zip -q out.zip src; mkdir x; unzip -q out.zip -d x; cat x/src/sub/b.txt`}, out: "B"},
		{name: "unzip refuses to overwrite", files: src, lines: []string{`zip -q out.zip src; unzip out.zip`}, out: "Archive:  out.zip\n", err: "already exists", status: 1},
		{name: "unzip -o", files: src, lines: []string{`zip -q out.zip src; echo changed > src/a.txt; unzip -oq out.zip; cat src/a.txt`}, out: "A"},
		{name: "zip adds to an archive", files: src, lines: []string{`zip -q out src/a.txt; zip out.zip src/sub; unzip -l out.zip | tail -1`}, out: "updated: out.zip\n        2  2 files\n"},
		{name: "7z on a zip", files: src, lines: []string{`zip -q out.zip src; 7z x out.zip -ox | wc -l; cat x/src/a.txt`}, out: "4\nA"},
		{name: "7z cannot create", lines: []string{`7z a new.7z x`}, err: "cannot be created", status: 2},
	})
}

// System applets (system.js) that need no server library.
func TestTerminalShellSystem(t *testing.T) {
	runShellCases(t, []shellCase{
		{name: "date format", lines: []string{`date -u -d @0 '+%Y-%m-%d %H:%M:%S %a %b %j %s'`}, out: "1970-01-01 00:00:00 Thu Jan 001 0\n"},
		{name: "date parse", lines: []string{`date -u -d '2024-02-29 13:05:09' +%F_%T_%e_%I%p; date -u -d @86400 +%A`}, out: "2024-02-29_13:05:09_29_01PM\nFriday\n"},
		{name: "date zone", lines: []string{`date -u -d '2024-01-01T08:00:00+08:00' +%T`}, out: "00:00:00\n"},
		{name: "date relative", lines: []string{`test $(date -d '1 day ago' +%s) -lt $(date +%s) && echo earlier`}, out: "earlier\n"},
		{name: "date invalid", lines: []string{`date -d nonsense`}, err: "invalid date", status: 1},
		{name: "cal", lines: []string{`cal 2 2024`},
			out: "   February 2024\nSu Mo Tu We Th Fr Sa\n             1  2  3\n 4  5  6  7  8  9 10\n11 12 13 14 15 16 17\n18 19 20 21 22 23 24\n25 26 27 28 29\n"},
		{name: "cal year", lines: []string{`cal 2024 | grep -c Su`}, out: "12\n"},
		{name: "unknown drive is no match", lines: []string{`echo http://x.test/a?b nodrive:/*`}, out: "http://x.test/a?b nodrive:/*\n"},
		{name: "uname and id", lines: []string{`uname; id -u`}, out: "ArozOS\nalice\n"},
		{name: "free without data", lines: []string{`free`}, err: "not available", status: 1},
	})
}

// wget and curl against a stand-in for the http library: the request each
// call makes is echoed back as the response body.
func TestTerminalShellNet(t *testing.T) {
	const fakeHTTP = `
		var http = {
			request: function (o) {
				if (/down$/.test(o.url)) throw new Error("dial tcp: no such host");
				var parts = [o.method || "GET", o.url];
				if (o.body !== undefined) parts.push(o.body);
				if (o.contentType) parts.push("ctype=" + o.contentType);
				var hk = Object.keys(o.headers || {}).sort();
				for (var i = 0; i < hk.length; i++) parts.push("hdr=" + hk[i] + ":" + o.headers[hk[i]]);
				if (o.username) parts.push("user=" + o.username + "/" + o.password);
				if (o.followRedirect) parts.push("follow");
				var body = parts.join(" "), status = /404$/.test(o.url) ? 404 : 200;
				if (o.responseType === "base64") body = TermShell.util.base64Encode(TermShell.util.utf8Encode(body));
				return {ok: status < 300, status: status, statusText: status === 200 ? "200 OK" : "404 Not Found",
					headers: {"Content-Type": ["text/plain"]}, body: body};
			},
			get: function (url) { return "body of " + url; },
			download: function (url, dir, name) { filelib.writeFile(dir + name, "content of " + url); return true; }
		};`
	cases := []shellCase{
		{name: "wget", lines: []string{`wget -q http://x.test/files/a.txt; cat a.txt`}, out: "content of http://x.test/files/a.txt"},
		{name: "wget numbers copies", lines: []string{`wget -q http://x.test/a.txt; wget -q http://x.test/a.txt?v=2; ls`}, out: "a.txt\na.txt.1\n"},
		{name: "wget -O", lines: []string{`wget -qO - http://x.test/page; echo; wget -q -O saved.bin http://x.test/a; cat saved.bin`},
			out: "body of http://x.test/page\ncontent of http://x.test/a"},
		{name: "wget -P", lines: []string{`mkdir dl; wget -q -P dl http://x.test/; ls dl`}, out: "index.html\n"},
		{name: "wget messages", lines: []string{`wget http://x.test/m.txt`}, err: "'m.txt' saved"},
		{name: "wget bad scheme", lines: []string{`wget ftp://x.test/a`}, err: "unsupported URL", status: 1},
		{name: "curl", lines: []string{`curl http://x.test/echo; echo; curl x.test/y`}, out: "GET http://x.test/echo\nGET http://x.test/y"},
		{name: "curl -d", lines: []string{`curl -s -d a=1 -d b=2 http://x.test/p`}, out: "POST http://x.test/p a=1&b=2 ctype=application/x-www-form-urlencoded"},
		{name: "curl -X -H -u -L", lines: []string{`curl -sL -X PUT -H 'X-Token: t' -u bob:pw http://x.test/q`}, out: "PUT http://x.test/q hdr=X-Token:t user=bob/pw follow"},
		{name: "curl --json", lines: []string{`curl --json '{"a":1}' http://x.test/j`},
			out: `POST http://x.test/j {"a":1} hdr=Accept:application/json hdr=Content-Type:application/json`},
		{name: "curl -G", lines: []string{`curl -G -d q=1 http://x.test/s`}, out: "GET http://x.test/s?q=1"},
		{name: "curl -i", lines: []string{`curl -i http://x.test/`}, out: "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nGET http://x.test/"},
		{name: "curl -f", lines: []string{`curl -f http://x.test/404`}, err: "(22)", status: 22},
		{name: "curl -o -w", lines: []string{`curl -s -o out.txt -w '%{http_code}\n' http://x.test/f; cat out.txt`}, out: "200\nGET http://x.test/f"},
		{name: "curl -O", lines: []string{`curl -sO http://x.test/dir/file.txt; cat file.txt`}, out: "GET http://x.test/dir/file.txt"},
		{name: "curl silent failure", lines: []string{`curl -s http://x.test/down`}, status: 6},
		{name: "curl shown failure", lines: []string{`curl -sS http://x.test/down`}, err: "no such host", status: 6},
	}
	for i := range cases {
		cases[i].setup = fakeHTTP
	}
	runShellCases(t, cases)
}
