# macOS check list for `backup_center`

Temporary file: delete it before `backup_center` is merged into `master`.

You are an agent on a MacBook. The changes listed here were written and tested on
Windows only (plus Linux in CI for a part of them). Find out whether they work
on macOS, and report. Read `CLAUDE.md` first.

**Rules**

- Do not push, and do not commit unless the owner asks. Commits never name an
  AI as co-author.
- No CGO may become necessary: every fix has to build with `CGO_ENABLED=0`.
- Never test on the owner's real data, accounts, backups or their running
  ArozOS. Everything below runs in temporary folders.
- Stop only processes you started. Ask before anything that needs `sudo`,
  changes System Settings or the keychain, or installs software.
- A failure is only a finding if it is new: check it against the older commit
  (section 2) before you report it.

## 1. Get the code: do not `git pull`

The history of this branch was rewritten after the Mac last had it (the Mac's
`7af808cd` is `f01d70c2` now), so a pull would merge two copies of the same
commits.

```sh
cd <the arozos folder>
git status --short            # must print nothing; otherwise stop and ask
git branch --show-current     # backup_center
git log -1 --format='%h %s'   # expected: 7af808cd Escape quotes in HTML helper functions
git fetch origin
git log --oneline -40 origin/backup_center | grep "Rename the ArozAD code to actdir"
```

- The last command prints nothing: the owner has not pushed yet. Stop and say so.
- `HEAD` is neither `7af808cd` nor part of `origin/backup_center`
  (`git merge-base --is-ancestor HEAD origin/backup_center`): there may be work
  that exists only on this Mac. Stop and ask.

Otherwise keep the old state under a name and move the branch:

```sh
git branch mac-before-reset
git reset --hard origin/backup_center
```

## 2. Build and automatic tests

```sh
cd src
W=$(mktemp -d); echo "$W"                       # build here, never into src/
go version; sw_vers; uname -m
CGO_ENABLED=0 go build -o "$W/arozos" .         # what releases are
go build -o "$W/arozos_cgo" .                   # needs the Xcode command line tools
CGO_ENABLED=0 go build -o "$W/arozbackup" ./mod/backup/cmd/arozbackup
go vet ./... ; gofmt -l .
go test -count=1 -timeout 20m ./... 2>&1 | grep -v "no test files" | tee "$W/tests.txt" | grep -v '^ok'
CGO_ENABLED=0 go test -count=1 -timeout 20m ./mod/backup/... ./mod/auth/...
go test -count=5 -timeout 20m ./mod/backup/... ./mod/auth/... ./mod/docker/ ./mod/info/usageinfo/
```

The last line looks for a test that fails only now and then. CI showed one such
failure and nobody has found it yet, so note the name and the output of
anything that fails even once.

Compare a failure with the state before these changes:

```sh
git worktree add "$W/before" f01d70c2 && (cd "$W/before/src" && go test -count=1 ./mod/<package>/)
git worktree remove "$W/before"
```

Look at these in particular, as they behave differently on macOS:

| Package | Why |
|---|---|
| `mod/docker` | `TestFindDockerCLI` found the machine's real Docker before; it must pass with and without Docker, OrbStack or Colima installed |
| `mod/backup/source/localdir`, `mod/backup/backend/local` | APFS refuses names that are not UTF-8: those tests may skip, not fail |
| `mod/backup/manager` | live jobs use FSEvents with cgo and do not exist without it |
| `mod/auth/actdir`, `mod/auth/ldap/...` | real LDAP connections over the loopback address |
| `mod/info/usageinfo` | the CPU test was changed |

## 3. ArozAD (new, never run on macOS)

ArozAD shares the accounts of one ArozOS server over LDAP; another ArozOS joins
with a code. The code calls it `actdir` (`src/mod/auth/actdir/`, read its
`README.md`); "ArozAD" is only the name people see.

### 3.1 The whole way through, with a script

Save this as `$W/try-arozad.sh` and run
`sh "$W/try-arozad.sh" "$W/arozos" <the arozos folder>`. It starts two
throwaway servers in a temporary folder with random passwords, checks each step
and removes everything again. It opens the real LDAP ports without root, which
macOS should allow; that is one of the things to find out. If something else
uses them, set `LDAP=13891 LDAPS=16361`.

```sh
#!/bin/sh
# usage: try-arozad.sh <arozos binary> <repository>
BIN=$1; REPO=$2; LDAP=${LDAP:-389}; LDAPS=${LDAPS:-636}
A=http://localhost:18091; B=http://127.0.0.1:18092   # two host names, two sets of cookies
D=$(mktemp -d); PA=; PB=; FAILED=0
stop() { [ -n "$1" ] && kill "$1" 2>/dev/null && wait "$1" 2>/dev/null; }
trap 'stop "$PA"; stop "$PB"; [ $FAILED = 0 ] && rm -rf "${D:?}" || echo "logs kept in $D"' EXIT
random() { head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
start() { ( cd "$D/$1" && exec ./arozos -port "$2" -hostname "Test $1" -allow_mdns=false -allow_ssdp=false >>server.log 2>&1 ) & }
ready() { i=0; until curl -s -o /dev/null "$1/system/auth/checkLogin"; do i=$((i+1)); [ $i -gt 60 ] && { echo "no answer from $1"; FAILED=1; exit 1; }; sleep 1; done; }
check() { case "$3" in *"$2"*) echo "ok    $1";; *) echo "FAIL  $1: got $3"; FAILED=1;; esac; }
register() { curl -s -b "$2" -c "$2" "$1/system/auth/register" -d "username=$3" -d "password=$4" -d "group=$5"; }
# After a wrong password the next login has to wait, and a try during the wait doubles it: wait as long as it says
login() {
  while :; do
    rm -f "$2"; r=$(curl -s -c "$2" "$1/system/auth/login" -d "username=$3" -d "password=$4" -d rmbme=false)
    w=$(echo "$r" | sed -n 's/.*Next retry in \([0-9]*\) seconds.*/\1/p')
    [ -n "$w" ] && [ "$w" -lt 30 ] || break
    sleep $((w+1))
  done; echo "$r"
}
post() { base=$1; jar=$2; path=$3; shift 3; t=$(curl -s -b "$jar" -c "$jar" "$base/system/csrf/new" | tr -d '"'); curl -s -b "$jar" -c "$jar" "$base$path" --data-urlencode "csrft=$t" "$@"; }

for n in a b; do
  mkdir -p "$D/$n/files"; cp "$BIN" "$D/$n/arozos"; ln -s "$REPO/src/web" "$D/$n/web"
  git -C "$REPO" archive HEAD src/system | tar -x -C "$D/$n" && mv "$D/$n/src/system" "$D/$n/system" && rmdir "$D/$n/src"
done
pa=$(random); pb=$(random); pc=$(random); pn=$(random); ja=$D/ja; jb=$D/jb; jc=$D/jc
start a 18091; PA=$!; start b 18092; PB=$!; ready $A; ready $B

register $A "$ja" boss "$pa" administrator >/dev/null; login $A "$ja" boss "$pa" >/dev/null; register $A "$ja" alice "$pc" default >/dev/null
register $B "$jb" root "$pb" administrator >/dev/null; login $B "$jb" root "$pb" >/dev/null
check "directory turned on, ports $LDAP and $LDAPS" OK "$(post $A "$ja" /system/actdir/server --data-urlencode "settings={\"enabled\":true,\"domain\":\"home.example\",\"address\":\"127.0.0.1\",\"plainPort\":$LDAP,\"securePort\":$LDAPS}")"
curl -s -b "$ja" $A/system/actdir/certificate > "$D/ca.pem"
check "certificate names ArozAD" ArozAD "$(openssl x509 -noout -subject -in "$D/ca.pem" 2>&1)"
check "certificate is accepted by openssl" "Verify return code: 0" "$(openssl s_client -connect 127.0.0.1:$LDAPS -CAfile "$D/ca.pem" </dev/null 2>/dev/null)"
app=$(post $A "$ja" /system/actdir/services/add -d kind=app -d name=testapp)
dn=$(echo "$app" | sed -E 's/.*"dn":"([^"]*)".*/\1/'); dp=$(echo "$app" | sed -E 's/.*"password":"([^"]*)".*/\1/')
if command -v ldapsearch >/dev/null; then
  export LDAPTLS_CACERT="$D/ca.pem"
  check "ldapsearch over LDAPS" "uid: alice" "$(ldapsearch -x -H ldaps://127.0.0.1:$LDAPS -D "$dn" -w "$dp" -b dc=home,dc=example '(uid=alice)' 2>&1)"
  check "ldapsearch with StartTLS" "uid: alice" "$(ldapsearch -x -ZZ -H ldap://127.0.0.1:$LDAP -D "$dn" -w "$dp" -b dc=home,dc=example '(uid=alice)' 2>&1)"
  check "ldapsearch with a wrong password is refused" "Invalid credentials" "$(ldapsearch -x -H ldaps://127.0.0.1:$LDAPS -D "$dn" -w wrong -b dc=home,dc=example 2>&1)"
else echo "skip  ldapsearch is not installed"; fi
code=$(post $A "$ja" /system/actdir/services/add -d kind=server -d name=second | sed -E 's/.*"code":"([^"]*)".*/\1/')
check "join code" AROZAD1- "$code"
check "second server joins" OK "$(post $B "$jb" /system/actdir/member/join --data-urlencode "code=$code" --data-urlencode 'choice={"groups":{},"defaultGroup":"default"}')"
check "a code works once" error "$(post $B "$jb" /system/actdir/member/join --data-urlencode "code=$code" --data-urlencode 'choice={"groups":{},"defaultGroup":"default"}')"
check "alice signs in on the second server" OK "$(login $B "$jc" alice "$pc")"
check "a wrong password is refused there" "Invalid username or password" "$(login $B "$D/jx" alice wrong)"
check "alice changes the password there" OK "$(login $B "$jc" alice "$pc" >/dev/null; post $B "$jc" /system/users/userinfo -d opr=changepw -d "oldpw=$pc" -d "newpw=$pn")"
check "the new password works on the first server" OK "$(login $A "$D/jx" alice "$pn")"
check "the old one does not" "Invalid username or password" "$(login $A "$D/jx" alice "$pc")"
login $B "$jc" alice "$pn" >/dev/null
stop "$PA"; PA=
check "directory away: alice still signs in" OK "$(login $B "$jc" alice "$pn")"
start a 18091; PA=$!; ready $A; login $A "$ja" boss "$pa" >/dev/null
check "directory is back after a restart" '"running":true' "$(curl -s -b "$ja" $A/system/actdir/status)"
post $A "$ja" /system/users/removeUser -d username=alice >/dev/null; sleep 3
post $B "$jb" /system/actdir/member/sync >/dev/null
check "alice removed on the first server cannot sign in on the second" "Invalid username or password" "$(login $B "$D/jx" alice "$pn")"
check "second server leaves" OK "$(post $B "$jb" /system/actdir/member/leave -d remove=true)"
check "directory turned off" OK "$(post $A "$ja" /system/actdir/server --data-urlencode "settings={\"enabled\":false,\"domain\":\"home.example\",\"plainPort\":$LDAP,\"securePort\":$LDAPS}")"
[ $FAILED = 0 ] && echo "all passed" || echo "something failed"
```

### 3.2 By hand

- [ ] The page System Settings > Security & Auth > ArozAD in Safari: turn it
      on, add a server and an app, download the certificate, no errors in the
      console, texts right in another language too.
- [ ] macOS asks whether the program may accept incoming connections (firewall
      on). Refusing must not make ArozOS or the page hang.
- [ ] Another computer on the network reaches the directory at the addresses
      the page lists (they should be real ones, not `utun` or `awdl`).
- [ ] Close the lid for a few minutes: afterwards the joined server signs people in
      again on its own.
- [ ] With the owner's permission only, as it changes the keychain and the
      system: trust the certificate in Keychain Access, add the server in Directory
      Utility (LDAPv3, RFC 2307) and look `alice` up with `dscl`. Remove both again.
      Nobody has tried macOS as a client, so write down what is missing.
- [ ] Apple's `ldapsearch` may ignore `LDAPTLS_CACERT` and ask the keychain. If
      only the certificate is refused, confirm it with `LDAPTLS_REQCERT=never` and
      note it as a limit of the client.

## 4. Signing in

- [ ] `/login.html?redirect=` followed by `https://example.com`,
      `//example.com`, `javascript:alert(1)` or `/\example.com`: signing in must
      stay on this server. A path such as `/SystemAO/system_setting/` still works.
- [ ] Changing a password (own, and by an administrator) signs the user out
      elsewhere and works for WebDAV, SFTP and FTP afterwards.
- [ ] System Settings > Security & Auth > LDAP against the ArozAD server of
      another instance: right password in, wrong or empty password refused, off
      until turned on.

## 5. Backup Center (fixes that depend on the disk)

Use the web app on a throwaway server set up like in the script, with sources and
targets in temporary folders. Do every point for a **mirror** and a **versioned**
backup, then restore into a new folder and compare with `diff -r`. The rules are
in "When something goes wrong" of `src/mod/backup/README.md`.

- [ ] **Accents:** two files whose names are the composed and the decomposed form of
      `é` (`printf 'caf\303\251'` and `printf 'cafe\314\201'`). APFS treats them as
      the same name, and the code does not convert between the forms, so look closely:
      a second run must have nothing to do, a name must come back as it was, and a
      backup made on Linux or Windows holding both must restore both.
- [ ] **Letter case:** `Photo.jpg` renamed to `photo.jpg` between two runs. Then the same
      on a case-sensitive APFS disk image (`hdiutil create -fs "Case-sensitive APFS"`)
      with both names present: the local backend always assumes that macOS ignores case.
- [ ] **Names:** 255 bytes long; with `:` `\` `*` `?`, a line break, a space or a dot at
      the end; Chinese and Japanese.
- [ ] **Links:** a symbolic link inside the source, one that points to its own
      parent, and a second backup into the same folder through a link and through
      `/tmp` and `/private/tmp`: this has to be refused.
- [ ] **What Finder leaves:** `.DS_Store`, `._*` files on an exFAT disk, extended
      attributes, a package such as a `.app`. Note what is lost.
- [ ] **No permission:** a source macOS protects (`~/Documents`, a USB disk) without
      allowing it. The run must report it, and must **not** treat the files as deleted.
- [ ] **Disk gone:** detach a disk image used as target, then as source, during a run:
      the run stops or waits, nothing already backed up is removed, and the next run
      goes on. No folder may appear under `/Volumes` in place of the missing disk.
- [ ] **Disk full:** a target image of a few MB.
- [ ] **Same size and date:** change a file, then set the old date with `touch -r`:
      a versioned backup stores the new content and marks the run; a mirror reports it and
      asks before it replaces the good copy.
- [ ] **Damage:** overwrite some bytes in a pack of a versioned backup and in a file of a
      mirror, then Repair. Restore over a damaged file of the same size and date.
- [ ] **Live jobs:** `arozos_cgo` picks up changes within seconds, also inside new folders,
      after a rename of a folder and after sleep. `arozos` (no cgo) must say
      plainly that live jobs do not exist there, and scheduled runs still work.
- [ ] **Download as ZIP** of a snapshot folder with one damaged file: Finder opens it, and
      `Missing files.txt` lists the file.
- [ ] **`arozbackup`:** `info`, `check -read-data`, `restore`, `repair` and `serve`
      on the backups above; Finder's "Connect to Server" on the address `serve`
      prints.

## 6. Short look at the rest

- [ ] SMB and SFTP drives: copy a file, then a shorter one over it, both ways, and compare
      checksums (macOS File Sharing and Remote Login can be the server, if the owner
      has them on).
- [ ] Docker Manager still finds Docker Desktop, OrbStack or Colima when ArozOS is
      started by launchd, where `PATH` is short.
- [ ] Task Manager and Device Manager open and show plausible values.

## 7. Report

Give the owner the versions (`sw_vers`, chip, Go), the commit, and one line for each
point: passed, failed, or not tried and why. For a failure: the steps, what
happened, what was expected, the log lines, whether `f01d70c2` has it too, and a
proposed fix. Remove the temporary folders, disk images and test servers, and
mention `mac-before-reset`, which the owner can delete.
