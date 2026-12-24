/*
    Backup Center - backup servers

    Servers a user saved as places for backups: SFTP, SMB, FTP and WebDAV
    shares, S3 buckets, and vaults on other ArozOS servers (paired by an
    administrator with an invite, see vault.js). A job on one has the target
    "remote:/<id>/<folder>". Passwords go to the server once, are sealed
    there and never come back: the edit form leaves them empty. When the
    address changes, the server asks for the user's own password before it
    sends a saved one there.

    The server dialog draws into its own layer, above the wizard, so a
    server can be added in the middle of making a backup.
*/

BC.REMOTE_KINDS = [
    { kind: "sftp", label: "SFTP", icon: "terminal" },
    { kind: "smb", label: "SMB", icon: "sitemap" },
    { kind: "ftp", label: "FTP", icon: "exchange" },
    { kind: "webdav", label: "WebDAV", icon: "globe" },
    { kind: "s3", label: "S3", icon: "cloud" },
    { kind: "vault", label: "ArozOS", icon: "shield alternate" }
];

// remoteHolds says what a server can hold.
BC.remoteHolds = function (r) {
    if (r.kind === "vault") {
        return BC.T("remote/vaultHolds", "Holds encrypted versioned backups only");
    }
    return r.keepsTimes ? BC.T("remote/allKinds", "Holds mirror, sync and versioned backups") : BC.T("remote/onlyVersioned", "Holds versioned backups only: it keeps no file dates");
};

BC.remoteKind = function (kind) {
    return BC.REMOTE_KINDS.filter(function (k) {
        return k.kind === kind;
    })[0] || { kind: kind, label: String(kind || "").toUpperCase(), icon: "server" };
};

// loadRemotes reads the servers the user may use.
BC.loadRemotes = function () {
    var d = $.Deferred();
    BC.get("system/backup/remotes/list").then(function (list) {
        BC.state.remotes = list || [];
        d.resolve(BC.state.remotes);
    }, function () {
        d.resolve(BC.state.remotes = BC.state.remotes || []);
    });
    return d.promise();
};

BC.remoteById = function (id) {
    return ((BC.state && BC.state.remotes) || []).filter(function (r) {
        return r.id === id;
    })[0];
};

// splitRemote reads "remote:/<id>/<folder>"; null for drive paths.
BC.splitRemote = function (target) {
    var m = /^remote:\/([^\/]+)\/?(.*)$/.exec(String(target || ""));
    return m ? { id: m[1], folder: m[2].replace(/\/+$/, "") } : null;
};

// placeName shows a backup folder for people: a drive path as it is, a
// server folder as "Server name / folder".
BC.placeName = function (target) {
    var s = BC.splitRemote(target);
    if (!s) {
        return target;
    }
    var r = BC.remoteById(s.id);
    var name = r ? r.name : BC.T("remote/unknown", "Removed server");
    return name + (s.folder ? " / " + s.folder : "");
};

// remoteFacts are the small lines under a server's name.
BC.remoteFacts = function (r) {
    var facts = [BC.remoteKind(r.kind).label];
    if (r.kind === "vault") {
        facts.push(BC.T("remote/encryptedOnly", "Encrypted backups only"));
    } else if (!r.keepsTimes) {
        facts.push(BC.T("remote/versionedOnly", "Versioned backups only"));
    }
    if (r.limit > 0) {
        facts.push(BC.T("remote/limitFact", "{n} MB/s at most", { n: Math.round(r.limit / 1048576 * 10) / 10 }));
    }
    return facts.join(" · ");
};

// quotaBar shows the space a user has on a shared server.
BC.quotaBar = function (used, quota) {
    if (!(quota > 0)) {
        return "";
    }
    var pct = Math.max(0, Math.min(100, used / quota * 100));
    return '<div class="space-line"><span>' + BC.esc(BC.T("remote/quotaUse", "{used} of your {quota}", { used: BC.bytes(used), quota: BC.bytes(quota) })) +
        "</span><span>" + Math.round(pct) + "%</span></div>" + BC.bar(pct, BC.spaceClass(pct));
};

// remoteSection is the list of servers on the Locations page.
BC.remoteSection = function (list) {
    var html = '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("remote/title", "Backup servers")) + "</h2>" +
        '<button class="btn small" data-remote-act="add"><i class="plus icon"></i>' + BC.esc(BC.T("remote/add", "Add server")) + "</button></div>";
    if (!list.length) {
        return html + '<div class="note"><i class="server icon"></i><div>' +
            BC.esc(BC.T("remote/none", "Keep a copy away from this server: on a NAS over SFTP or SMB, an FTP or WebDAV server, or an S3 bucket.")) + "</div></div></div>";
    }
    html += '<div class="grid">' + list.map(function (r) {
        var k = BC.remoteKind(r.kind);
        var pills = "";
        if (r.shared) {
            pills += '<span class="pill idle" title="' + BC.esc(r.mine ? BC.T("remote/sharedMine", "Shared with everyone") : BC.T("remote/sharedWithYou", "Shared with you")) + '">' +
                BC.esc(BC.T("remote/sharedTag", "Shared")) + "</span>";
        }
        // The address without its query (?hostkey=...), which only makes
        // it long; the whole one is in the tooltip.
        var addr = String(r.url || "").replace(/\?.*$/, "");
        var actions = r.mine || BC.state.isAdmin && r.owner ?
            '<div class="actions"><button class="btn small" data-remote-act="edit" data-id="' + BC.esc(r.id) + '"><i class="pencil alternate icon"></i>' + BC.esc(BC.T("action/edit", "Edit")) + "</button>" +
            '<button class="btn small ghost" data-remote-act="remove" data-id="' + BC.esc(r.id) + '"><i class="trash alternate outline icon"></i>' + BC.esc(BC.T("action/remove", "Remove")) + "</button></div>" : "";
        return '<div class="card target remote-card">' +
            '<div class="top"><div class="remote-ico"><i class="' + k.icon + ' icon"></i></div><div style="flex:1;min-width:0"><div class="name">' + BC.esc(r.name) + "</div>" +
            (addr ? '<div class="muted mono ellipsis" title="' + BC.esc(r.url) + '">' + BC.esc(addr) + "</div>" : '<div class="muted">' + BC.esc(BC.remoteKind(r.kind).label) + "</div>") + "</div>" + pills + "</div>" +
            (r.mine ? "" : BC.quotaBar(r.used, r.quota)) +
            '<div class="info"><div><i class="' + (r.kind === "vault" ? "lock" : r.keepsTimes ? "check circle" : "archive") + ' icon"></i>' +
            BC.esc(BC.remoteHolds(r)) + "</div>" +
            '<div><i class="history icon"></i>' + BC.esc(!r.jobs ? BC.T("remote/noJobs", "None of your backups are here yet") : r.jobs === 1 ? BC.T("remote/oneJob", "Used by 1 of your backups") : BC.T("remote/jobs", "Used by {n} of your backups", { n: r.jobs })) + "</div>" +
            (r.mine && r.shared ? '<div><i class="users icon"></i>' + BC.esc(r.quota > 0 ? BC.T("remote/quotaFact", "Every user may use {n}", { n: BC.bytes(r.quota) }) : BC.T("remote/noQuota", "Every user may back up here, with no space limit")) + "</div>" : "") +
            (r.limit > 0 ? '<div><i class="tachometer alternate icon"></i>' + BC.esc(BC.T("remote/limitFact", "{n} MB/s at most", { n: Math.round(r.limit / 1048576 * 10) / 10 })) + "</div>" : "") +
            "</div>" + actions + "</div>";
    }).join("") + "</div></div>";
    return html;
};

/*
    The add / edit dialog
*/
var R = null;

function remoteFromView(v) {
    var c = v.config || {};
    var f = {
        id: v.id, name: v.name, kind: v.kind, host: c.host || "", port: c.port || "", user: c.user || "", domain: c.domain || "",
        path: c.path || "", region: c.region || "", hostKey: c.hostKey || "", certPin: (v.vault ? v.vault.certPin : c.certPin) || "",
        url: v.url || "", invite: "",
        tls: "none", https: true, auth: "password", password: "", privateKey: "", keyPassphrase: "", secretTouched: false,
        limitMB: v.limit > 0 ? Math.round(v.limit / 1048576 * 10) / 10 : "", shared: !!v.shared, quotaGB: v.quota > 0 ? Math.round(v.quota / 1073741824 * 10) / 10 : "",
        hasSecret: !!v.hasSecret, test: null, busy: false
    };
    if (c.scheme === "ftps") {
        f.tls = c.port === 990 ? "implicit" : "explicit";
    }
    f.https = c.scheme === "webdavs" || c.scheme === "s3";
    if (f.kind === "sftp" && f.path === "") {
        f.path = "";
    }
    return f;
}

function remoteDefaults() {
    return {
        id: "", name: "", kind: "sftp", host: "", port: "", user: "", domain: "", path: "", region: "", hostKey: "", certPin: "", url: "", invite: "",
        tls: "explicit", https: true, auth: "password", password: "", privateKey: "", keyPassphrase: "", secretTouched: true,
        limitMB: "", shared: false, quotaGB: "", hasSecret: false, test: null, busy: false
    };
}

// remoteScheme turns the form's kind and encryption into a URL scheme.
function remoteScheme() {
    switch (R.kind) {
        case "ftp":
            return R.tls === "none" ? "ftp" : "ftps";
        case "webdav":
            return R.https ? "webdavs" : "webdav";
        case "s3":
            return R.https ? "s3" : "s3+http";
    }
    return R.kind;
}

function remoteInput() {
    if (R.kind === "vault") {
        return {
            id: R.id, name: $.trim(R.name), kind: "vault", certPin: R.certPin, shared: R.shared,
            quota: Math.round((parseFloat(R.quotaGB) || 0) * 1073741824),
            limit: Math.round((parseFloat(R.limitMB) || 0) * 1048576)
        };
    }
    var port = parseInt(R.port, 10) || 0;
    if (R.kind === "ftp" && R.tls === "implicit") {
        port = 990;
    }
    return {
        id: R.id,
        name: $.trim(R.name),
        config: {
            scheme: remoteScheme(), host: $.trim(R.host), port: port, user: $.trim(R.user),
            domain: R.kind === "smb" ? $.trim(R.domain) : "", path: $.trim(R.path),
            region: R.kind === "s3" ? $.trim(R.region) : "", hostKey: R.kind === "sftp" ? R.hostKey : "",
            certPin: R.kind === "sftp" || R.kind === "smb" ? "" : R.certPin
        },
        shared: R.shared,
        quota: Math.round((parseFloat(R.quotaGB) || 0) * 1073741824),
        limit: Math.round((parseFloat(R.limitMB) || 0) * 1048576)
    };
}

// remoteSecret is sent only when the user typed one: an edit that leaves
// it empty keeps the saved one.
function remoteSecret() {
    if (!R.secretTouched) {
        return "";
    }
    if (R.kind === "sftp" && R.auth === "key") {
        return JSON.stringify({ privateKey: R.privateKey, keyPassphrase: R.keyPassphrase });
    }
    return JSON.stringify({ password: R.password });
}

function rField(label, input, hint) {
    return '<div class="field"><label>' + BC.esc(label) + "</label>" + input + (hint ? '<div class="hint">' + BC.esc(hint) + "</div>" : "") + "</div>";
}

function rInput(id, value, attrs) {
    return '<input class="input" id="' + id + '" value="' + BC.esc(value) + '"' + (attrs || "") + ">";
}

function remoteDraw() {
    var k = R.kind;
    var pairing = k === "vault" && !R.id;
    $("#remoteDlg [data-rgo=test]").toggle(!pairing);
    $("#remoteDlg [data-rgo=save]").html('<i class="' + (pairing ? "linkify" : "check") + ' icon"></i>' + BC.esc(pairing ? BC.T("remote/pair", "Pair") : BC.T("remote/save", "Save")));
    var defaultPort = { sftp: 22, smb: 445, ftp: R.tls === "implicit" ? 990 : 21, webdav: R.https ? 443 : 80, s3: R.https ? 443 : 80 }[k];
    var kinds = '<div class="seg" id="rKind">' + BC.REMOTE_KINDS.filter(function (x) {
        return x.kind !== "vault" || BC.state.isAdmin || k === "vault";
    }).map(function (x) {
        return '<button type="button" data-rkind="' + x.kind + '" class="' + (k === x.kind ? "on" : "") + '"' + (R.id ? " disabled" : "") + '><i class="' + x.icon + ' icon"></i>' + x.label + "</button>";
    }).join("") + "</div>";
    if (k === "vault") {
        remoteDrawVault(kinds);
        return;
    }
    var hostLabel = k === "s3" ? BC.T("remote/endpoint", "Endpoint") : BC.T("remote/host", "Server address");
    var hostHint = k === "s3" ? BC.T("remote/endpointHint", "Such as s3.eu-west-1.amazonaws.com, or your MinIO or B2 address.") : "";
    var html = rField(BC.T("remote/name", "Name"), rInput("rName", R.name, ' maxlength="80" placeholder="' + BC.esc(BC.T("remote/namePh", "Office NAS")) + '"')) +
        '<div class="field"><label>' + BC.esc(BC.T("remote/kind", "Kind")) + "</label>" + kinds + "</div>" +
        '<div class="field"><label>' + BC.esc(hostLabel) + '</label><div class="row">' + rInput("rHost", R.host, ' placeholder="nas.example.com" style="flex:1"') +
        '<input class="input narrow" id="rPort" type="number" min="1" max="65535" value="' + BC.esc(k === "ftp" && R.tls === "implicit" ? 990 : R.port) + '" placeholder="' + defaultPort + '"' + (k === "ftp" && R.tls === "implicit" ? " disabled" : "") + "></div>" +
        (hostHint ? '<div class="hint">' + BC.esc(hostHint) + "</div>" : "") + "</div>";
    if (k === "ftp") {
        html += rField(BC.T("remote/encryption", "Encryption"), '<select class="input" id="rTls" style="width:auto">' +
            opt("explicit", BC.T("remote/tlsExplicit", "TLS (explicit, FTPS)"), R.tls) + opt("implicit", BC.T("remote/tlsImplicit", "TLS from the start (port 990)"), R.tls) +
            opt("none", BC.T("remote/tlsNone", "None: passwords and files travel readable"), R.tls) + "</select>");
    }
    if (k === "webdav" || k === "s3") {
        html += '<label class="check"><input type="checkbox" id="rHttps"' + (R.https ? " checked" : "") + "><span>" + BC.esc(BC.T("remote/https", "Use HTTPS")) + "</span></label>";
    }
    if (k === "s3") {
        html += rField(BC.T("remote/region", "Region"), rInput("rRegion", R.region, ' placeholder="us-east-1" style="max-width:220px"'));
    }
    var userLabel = k === "s3" ? BC.T("remote/accessKey", "Access key ID") : BC.T("remote/user", "User name");
    var userHint = k === "ftp" ? BC.T("remote/anonymous", "Empty signs in anonymously.") : "";
    html += '<div class="field"><label>' + BC.esc(userLabel) + "</label>" + '<div class="row">' + rInput("rUser", R.user, ' autocomplete="off" style="flex:1"') +
        (k === "smb" ? rInput("rDomain", R.domain, ' placeholder="' + BC.esc(BC.T("remote/domain", "Domain (optional)")) + '" style="flex:1"') : "") + "</div>" +
        (userHint ? '<div class="hint">' + BC.esc(userHint) + "</div>" : "") + "</div>";
    if (k === "sftp") {
        html += '<div class="field"><div class="seg" id="rAuth">' +
            '<button type="button" data-rauth="password" class="' + (R.auth === "password" ? "on" : "") + '">' + BC.esc(BC.T("remote/password", "Password")) + "</button>" +
            '<button type="button" data-rauth="key" class="' + (R.auth === "key" ? "on" : "") + '">' + BC.esc(BC.T("remote/sshKey", "SSH key")) + "</button></div></div>";
    }
    var keepNote = R.hasSecret && !R.secretTouched ? BC.T("remote/secretKept", "Saved. Type a new one to change it.") : "";
    if (k === "sftp" && R.auth === "key") {
        html += rField(BC.T("remote/privateKey", "Private key"), '<textarea class="input mono" id="rKey" rows="4" placeholder="-----BEGIN OPENSSH PRIVATE KEY-----">' + BC.esc(R.privateKey) + "</textarea>",
            keepNote || BC.T("remote/keyHint", "Paste the key file's contents. It is stored encrypted on this server.")) +
            rField(BC.T("remote/keyPass", "Key passphrase"), '<input class="input" id="rKeyPass" type="password" autocomplete="new-password" value="' + BC.esc(R.keyPassphrase) + '">');
    } else {
        html += rField(k === "s3" ? BC.T("remote/secretKey", "Secret access key") : BC.T("remote/password", "Password"),
            '<input class="input" id="rPass" type="password" autocomplete="new-password" value="' + BC.esc(R.password) + '"' +
            (keepNote ? ' placeholder="' + BC.esc(BC.T("remote/unchanged", "Unchanged")) + '"' : "") + ">", keepNote);
    }
    var pathLabel = { sftp: BC.T("remote/folder", "Folder"), ftp: BC.T("remote/folder", "Folder"), smb: BC.T("remote/shareFolder", "Share and folder"), webdav: BC.T("remote/davPath", "Path"), s3: BC.T("remote/bucket", "Bucket and prefix") }[k];
    var pathPh = { sftp: "/srv/backups", ftp: "/backups", smb: "Backups/arozos", webdav: "/remote.php/dav/files/me/Backups", s3: "my-bucket/arozos" }[k];
    var pathHint = { sftp: BC.T("remote/homeHint", "Without a leading / it is inside the account's home folder."), ftp: BC.T("remote/homeHint", "Without a leading / it is inside the account's home folder."), smb: BC.T("remote/shareHint", "The share name first, then the folder inside it."), webdav: "", s3: BC.T("remote/bucketHint", "The bucket first, then an optional prefix.") }[k];
    html += rField(pathLabel, rInput("rPath", R.path, ' placeholder="' + pathPh + '"'), pathHint);
    html += remoteMore();
    html += remoteTestNote();
    $("#remoteDlg .dialog-body").html(html);
    $("#remoteDlg [data-rgo]").prop("disabled", R.busy);
}

// remoteDrawVault is the form of a vault on another ArozOS server: an
// invite when pairing, the address after.
function remoteDrawVault(kinds) {
    var html = rField(BC.T("remote/name", "Name"), rInput("rName", R.name, ' maxlength="80" placeholder="' + BC.esc(R.id ? "" : BC.T("remote/vaultNamePh", "The vault's own name")) + '"')) +
        '<div class="field"><label>' + BC.esc(BC.T("remote/kind", "Kind")) + "</label>" + kinds + "</div>";
    if (!R.id) {
        html += '<div class="note"><i class="shield alternate icon"></i><div>' + BC.esc(BC.T("remote/vaultLead", "Another ArozOS server keeps your backups. There, an administrator turns on Keep backups for other servers in the Backup Center settings and makes an invite. Paste it here.")) + "</div></div>" +
            rField(BC.T("remote/invite", "Invite"), '<textarea class="input mono" id="rInvite" rows="3" spellcheck="false" placeholder="arozvault1:...">' + BC.esc(R.invite) + "</textarea>",
                BC.T("remote/inviteHint", "An invite works once, and only until it expires."));
    } else {
        html += rField(BC.T("remote/vaultAddr", "Address"), '<div class="mono ellipsis" style="padding:6px 0">' + BC.esc(R.url) + "</div>");
    }
    html += '<div class="note"><i class="lock icon"></i><div>' + BC.esc(BC.T("remote/vaultEncrypted", "Only encrypted versioned backups go to a vault, so the other server's administrator cannot read them.")) + "</div></div>";
    html += remoteMore();
    html += remoteTestNote();
    $("#remoteDlg .dialog-body").html(html);
    $("#remoteDlg [data-rgo]").prop("disabled", R.busy);
}

// remoteMore is the speed limit and, for administrators, sharing.
function remoteMore() {
    var html = '<details class="more"' + (R.limitMB || R.shared ? " open" : "") + "><summary>" + BC.esc(BC.T("wiz/more", "More options")) + "</summary>" +
        rField(BC.T("wiz/limit", "Speed limit"), '<div class="row"><input class="input narrow" id="rLimit" type="number" min="0" step="0.5" value="' + BC.esc(R.limitMB) + '" placeholder="0"><span class="muted">MB/s</span></div>',
            BC.T("remote/limitHint", "Caps every backup to this server. Empty for no limit."));
    if (BC.state.isAdmin) {
        html += '<label class="check"><input type="checkbox" id="rShared"' + (R.shared ? " checked" : "") + "><span>" + BC.esc(BC.T("remote/share", "Let every user back up here")) +
            "<small>" + BC.esc(BC.T("remote/shareHint2", "Each user gets a folder of their own (users/<name>) and never sees the server's address or password.")) + "</small></span></label>";
        if (R.shared) {
            html += '<div class="field" style="margin-left:26px"><label>' + BC.esc(BC.T("remote/quota", "Space for each user")) + '</label><div class="row"><input class="input narrow" id="rQuota" type="number" min="0" step="1" value="' +
                BC.esc(R.quotaGB) + '" placeholder="0"><span class="muted">GB</span></div><div class="hint">' + BC.esc(BC.T("remote/quotaHint", "Empty for no limit.")) + "</div></div>";
        }
    }
    return html + "</details>";
}

function remoteTestNote() {
    var t = R.test;
    if (R.busy) {
        return '<div class="note"><i class="circle notch loading icon"></i><div>' + BC.esc(BC.T("remote/testing", "Connecting...")) + "</div></div>";
    }
    if (!t) {
        return "";
    }
    if (t.confirm) {
        // Outside the desktop the prompt is a tab of its own, which cannot
        // report back.
        var again = ao_module_virtualDesktop ? "" : " " + BC.T("remote/confirmAgain", "Then press Test connection or Save again.");
        return '<div class="note warn"><i class="key icon"></i><div><b>' + BC.esc(BC.T("remote/confirmTitle", "Confirm it is you")) + "</b><br>" +
            BC.esc(BC.T("remote/confirmHint", "The saved password would be sent to a new address. Enter your ArozOS password to allow it, or type the server's password again.") + again) +
            '<br><button class="btn small" data-rconfirm><i class="key icon"></i>' + BC.esc(BC.T("remote/confirmButton", "Enter password")) + "</button></div></div>";
    }
    if (t.ok) {
        return '<div class="note good"><i class="check circle icon"></i><div><b>' + BC.esc(BC.T("remote/connected", "Connected")) + "</b><br>" +
            BC.esc(BC.remoteHolds({ kind: R.kind, keepsTimes: t.keepsTimes })) + "</div></div>";
    }
    if (t.hostKey) {
        return '<div class="note ' + (t.hostKey.changed ? "bad" : "warn") + '"><i class="key icon"></i><div><b>' +
            BC.esc(t.hostKey.changed ? BC.T("remote/keyChanged", "The server's key changed") : BC.T("remote/keyNew", "Confirm the server's key")) + "</b><br>" +
            BC.esc(t.hostKey.changed ? BC.T("remote/keyChangedHint", "If the server was not reinstalled, someone may be listening in between. Trust the new key only if you know why it changed.") :
                BC.T("remote/keyNewHint", "This is the first connection. Compare the key with the one the server shows (ssh-keygen -lf on its host key) and trust it if they match.")) +
            '<div class="mono fp">' + BC.esc(t.hostKey.algorithm + " " + t.hostKey.fingerprint) + "</div>" +
            '<button class="btn small" data-rtrust="key"><i class="check icon"></i>' + BC.esc(BC.T("remote/trustKey", "Trust this key")) + "</button></div></div>";
    }
    if (t.certificate) {
        return '<div class="note ' + (t.certificate.changed ? "bad" : "warn") + '"><i class="lock icon"></i><div><b>' +
            BC.esc(t.certificate.changed ? BC.T("remote/certChanged", "The server's certificate changed") : BC.T("remote/certNew", "The certificate is not signed by a known authority")) + "</b><br>" +
            BC.esc(BC.T("remote/certHint", "Self-signed certificates are common on a NAS. Trust it if the fingerprint matches the one the server shows.")) +
            '<div class="mono fp">' + BC.esc((t.certificate.subject ? t.certificate.subject + " · " : "") + t.certificate.fingerprint) + "</div>" +
            '<button class="btn small" data-rtrust="cert"><i class="check icon"></i>' + BC.esc(BC.T("remote/trustCert", "Trust this certificate")) + "</button></div></div>";
    }
    return '<div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(t.problem || t.error) + "</div></div>";
}

// remoteRead copies the form into R.
function remoteRead() {
    var v = function (id) {
        return $("#" + id).length ? $("#" + id).val() : null;
    };
    if (v("rName") !== null) {
        R.name = v("rName");
    }
    if (v("rHost") !== null) {
        R.host = v("rHost");
        R.port = v("rPort");
        R.user = v("rUser");
        R.path = v("rPath");
    }
    if (v("rInvite") !== null) {
        R.invite = v("rInvite");
    }
    if (v("rDomain") !== null) {
        R.domain = v("rDomain");
    }
    if (v("rRegion") !== null) {
        R.region = v("rRegion");
    }
    if (v("rTls") !== null) {
        R.tls = v("rTls");
    }
    if ($("#rHttps").length) {
        R.https = $("#rHttps").is(":checked");
    }
    var pass = v("rPass"), key = v("rKey"), keyPass = v("rKeyPass");
    if (pass !== null && pass !== R.password) {
        R.password = pass;
        R.secretTouched = true;
    }
    if (key !== null && key !== R.privateKey) {
        R.privateKey = key;
        R.secretTouched = true;
    }
    if (keyPass !== null && keyPass !== R.keyPassphrase) {
        R.keyPassphrase = keyPass;
        R.secretTouched = true;
    }
    if (v("rLimit") !== null) {
        R.limitMB = v("rLimit");
    }
    if ($("#rShared").length) {
        R.shared = $("#rShared").is(":checked");
    }
    if (v("rQuota") !== null) {
        R.quotaGB = v("rQuota");
    }
}

function remoteCheck() {
    if (R.kind === "vault") {
        if (!R.id && !$.trim(R.invite)) {
            return BC.T("remote/needInvite", "Paste the invite from the other server");
        }
        return R.id && !$.trim(R.name) ? BC.T("remote/needName", "Give the server a name") : "";
    }
    if (!$.trim(R.name)) {
        return BC.T("remote/needName", "Give the server a name");
    }
    if (!$.trim(R.host)) {
        return BC.T("remote/needHost", "Enter the server's address");
    }
    if (R.kind === "smb" && !$.trim(R.path).replace(/^\/+/, "")) {
        return BC.T("remote/needShare", "Enter the share name");
    }
    if (R.kind === "s3" && !$.trim(R.path).replace(/^\/+/, "")) {
        return BC.T("remote/needBucket", "Enter the bucket name");
    }
    return "";
}

// remoteAskPassword opens the password prompt that the restart and power
// off actions use. It tells the server that the saved password may go to the
// address in the form.
function remoteAskPassword() {
    var title = BC.T("remote/confirmWindow", "Authentication Required");
    var apiObject = {
        api: "system/backup/remotes/confirm",
        data: { remote: JSON.stringify(remoteInput()) },
        title: BC.esc(title),
        desc: BC.esc(BC.T("remote/confirmDesc", "to send the saved password to a new address")),
        thisuser: true,
        method: "POST"
    };
    ao_module_newfw({
        url: "SystemAO/security/authreq.html#" + encodeURIComponent(JSON.stringify(apiObject)),
        width: 480,
        height: 300,
        appicon: "SystemAO/security/img/lock.svg",
        title: title,
        parent: ao_module_windowID,
        callback: "backupRemoteConfirmed"
    });
}

// remoteNeedsPassword shows why the server stopped; then goes on once the
// password is confirmed.
function remoteNeedsPassword(then) {
    R.busy = false;
    R.test = { confirm: true };
    R.afterConfirm = then;
    remoteDraw();
    // A pop-up outside the desktop may only open from a click.
    if (ao_module_virtualDesktop) {
        remoteAskPassword();
    }
}

// authreq.html reports back through this global; false is Cancel.
window.backupRemoteConfirmed = function (data) {
    if (!R || !R.test || !R.test.confirm || data === false) {
        return;
    }
    if (data && data.error !== undefined) {
        R.test = { ok: false, problem: data.error };
        remoteDraw();
        return;
    }
    R.afterConfirm();
};

// remoteTest connects; then is called with the result.
function remoteTest(then) {
    remoteRead();
    var err = remoteCheck();
    if (err) {
        BC.toast(err, true);
        return;
    }
    R.busy = true;
    R.test = null;
    remoteDraw();
    BC.post("system/backup/remotes/test", { remote: JSON.stringify(remoteInput()), secret: remoteSecret() }).then(function (t) {
        if (t.confirm) {
            remoteNeedsPassword(then ? remoteSave : function () {
                remoteTest();
            });
            return;
        }
        R.busy = false;
        R.test = t;
        remoteDraw();
        if (then) {
            then(t);
        }
    }, function (e) {
        R.busy = false;
        R.test = { ok: false, problem: e };
        remoteDraw();
    });
}

// remotePair redeems the invite of a vault.
function remotePair() {
    remoteRead();
    var err = remoteCheck();
    if (err) {
        BC.toast(err, true);
        return;
    }
    R.busy = true;
    R.test = null;
    remoteDraw();
    BC.post("system/backup/remotes/pair", { remote: JSON.stringify(remoteInput()), invite: $.trim(R.invite) }).then(function (res) {
        if (!res.ok) {
            R.busy = false;
            R.test = res;
            remoteDraw();
            return;
        }
        var done = R.onSaved;
        remoteClose();
        BC.toast(BC.T("remote/paired", "Paired with {name}", { name: res.remote.name }));
        BC.loadRemotes().always(function () {
            if (done) {
                done(res.remote);
            }
            BC.refresh();
        });
    }, function (e) {
        R.busy = false;
        R.test = { ok: false, problem: e };
        remoteDraw();
    });
}

function remoteSave() {
    if (R.kind === "vault" && !R.id) {
        remotePair();
        return;
    }
    remoteTest(function (t) {
        if (!t.ok) {
            return;
        }
        R.busy = true;
        remoteDraw();
        BC.post(R.id ? "system/backup/remotes/edit" : "system/backup/remotes/add", { remote: JSON.stringify(remoteInput()), secret: remoteSecret() }).then(function (v) {
            if (v.confirm) {
                remoteNeedsPassword(remoteSave);
                return;
            }
            var done = R.onSaved;
            remoteClose();
            BC.toast(BC.T("remote/saved", "Server saved"));
            BC.loadRemotes().always(function () {
                if (done) {
                    done(v);
                }
                BC.refresh();
            });
        }, function (e) {
            R.busy = false;
            R.test = { ok: false, problem: e };
            remoteDraw();
        });
    });
}

function remoteClose() {
    R = null;
    $("#remoteLayer").remove();
}

// BC.openRemote opens the dialog for a new server (view null) or to edit
// one; onSaved gets the saved server.
BC.openRemote = function (view, onSaved) {
    R = view ? remoteFromView(view) : remoteDefaults();
    R.onSaved = onSaved;
    $("#remoteLayer").remove();
    $("body").append('<div class="layer" id="remoteLayer"><div class="dialog narrow" id="remoteDlg"><div class="dialog-head"><div class="kind-ico"><i class="server icon"></i></div><h2>' +
        BC.esc(view ? BC.T("remote/editTitle", "Edit server") : BC.T("remote/addTitle", "Add a backup server")) +
        '</h2><button class="icon-btn" data-rclose><i class="close icon"></i></button></div><div class="dialog-body"></div>' +
        '<div class="dialog-foot"><button class="btn" data-rgo="test"><i class="plug icon"></i>' + BC.esc(BC.T("remote/test", "Test connection")) + '</button><div class="spacer"></div>' +
        '<button class="btn ghost" data-rclose>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" data-rgo="save"><i class="check icon"></i>' + BC.esc(BC.T("remote/save", "Save")) + "</button></div></div></div>");
    remoteDraw();
};

$(document).on("click", "#remoteLayer [data-rclose]", remoteClose);

$(document).on("click", "#remoteLayer [data-rgo]", function () {
    if (!R || R.busy) {
        return;
    }
    if ($(this).attr("data-rgo") === "test") {
        remoteTest();
    } else {
        remoteSave();
    }
});

$(document).on("click", "#remoteLayer [data-rkind]", function () {
    if (!R || R.id) {
        return;
    }
    remoteRead();
    R.kind = $(this).attr("data-rkind");
    R.port = "";
    R.test = null;
    R.hostKey = "";
    R.certPin = "";
    remoteDraw();
});

$(document).on("click", "#remoteLayer [data-rauth]", function () {
    remoteRead();
    R.auth = $(this).attr("data-rauth");
    R.secretTouched = true;
    remoteDraw();
});

$(document).on("change", "#rTls, #rHttps, #rShared", function () {
    remoteRead();
    R.test = null;
    remoteDraw();
});

$(document).on("click", "#remoteLayer [data-rconfirm]", function () {
    if (R && !R.busy) {
        remoteRead();
        remoteAskPassword();
    }
});

$(document).on("click", "#remoteLayer [data-rtrust]", function () {
    if (!R || !R.test) {
        return;
    }
    if ($(this).attr("data-rtrust") === "key" && R.test.hostKey) {
        R.hostKey = R.test.hostKey.fingerprint;
    } else if (R.test.certificate) {
        R.certPin = R.test.certificate.fingerprint;
    }
    if (R.kind === "vault" && !R.id) {
        remotePair();
        return;
    }
    remoteTest();
});

// The buttons of the server list on the Locations page.
$(document).on("click", "[data-remote-act]", function () {
    var act = $(this).attr("data-remote-act");
    var r = BC.remoteById($(this).attr("data-id"));
    if (act === "add") {
        BC.openRemote(null);
        return;
    }
    if (!r) {
        return;
    }
    if (act === "edit") {
        BC.openRemote(r);
        return;
    }
    ssConfirm({
        title: BC.T("remote/removeTitle", "Remove this server?"),
        text: BC.T("remote/removeAsk", "“{name}” is removed from the Backup Center. The backups on it stay where they are.", { name: r.name }),
        confirmLabel: BC.T("action/remove", "Remove")
    }, function () {
        BC.post("system/backup/remotes/remove", { id: r.id }).then(function () {
            BC.toast(BC.T("remote/removed", "Server removed"));
            BC.loadRemotes().always(BC.refresh);
        }, BC.fail);
    });
});
