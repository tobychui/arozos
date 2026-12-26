/*
    Backup Center - keeping backups for other servers (the vault)

    Administrators only, on the Settings page. The vault keeps the
    encrypted backups of other ArozOS servers in a folder on a disk of this
    server; every paired server gets a folder and a space of its own.
    Pairing starts with an invite made here, which the other server's
    administrator pastes into Add server > ArozOS (remotes.js).
*/

var V = null;

// vaultSection draws the vault settings into box.
BC.vaultSection = function (box) {
    box.html('<div class="section"><div class="empty"><i class="circle notch loading icon"></i></div></div>');
    $.when(BC.get("system/backup/vault"), BC.get("system/backup/drives")).then(function (v, drives) {
        V = { view: v, drives: (drives || []).filter(function (d) {
            return d.writable;
        }), box: box };
        vDraw();
    }, function (e) {
        box.html('<div class="section"><div class="note bad"><i class="times circle icon"></i><div>' + BC.esc(e) + "</div></div></div>");
    });
};

// vSplit reads the vault folder as a drive and a path inside it.
function vSplit(folder) {
    var m = /^([^:]+):\/(.*)$/.exec(String(folder || ""));
    return m ? { drive: m[1], path: m[2] } : { drive: "", path: "" };
}

function vDefaultDrive() {
    var pick = V.drives.filter(function (d) {
        return d.kind === "backup";
    })[0] || V.drives.filter(function (d) {
        return d.kind === "local";
    })[0];
    return pick ? pick.id : "";
}

function vDraw() {
    if (!V) {
        return;
    }
    var v = V.view;
    var f = vSplit(v.folder);
    var drive = f.drive || vDefaultDrive();
    var drives = V.drives.map(function (d) {
        var off = d.kind === "network";
        return '<option value="' + BC.esc(d.id) + '"' + (d.id === drive ? " selected" : "") + (off ? " disabled" : "") + ">" + BC.esc(d.name + (d.kind === "backup" ? " (" + BC.kindLabel(d.kind) + ")" : "") +
            (off ? " - " + BC.T("vault/notLocal", "network drive") : "")) + "</option>";
    }).join("");
    var html = '<div class="section"><div class="section-head"><h2>' + BC.esc(BC.T("vault/title", "Keep backups for other servers")) + "</h2></div>" +
        '<div class="card" style="padding:20px 22px;max-width:640px">' +
        '<label class="check"><input type="checkbox" id="vEnabled"' + (v.enabled ? " checked" : "") + "><span>" + BC.esc(BC.T("vault/enable", "Let other ArozOS servers keep their backups here")) +
        "<small>" + BC.esc(BC.T("vault/enableHint", "A server you pair with stores its encrypted versioned backups in a folder of this server. You cannot read them; you only give the space.")) + "</small></span></label>" +
        '<div id="vFields"' + (v.enabled ? "" : " hidden") + ">" +
        '<div class="field"><label for="vName">' + BC.esc(BC.T("vault/name", "Name of this vault")) + '</label><input class="input" id="vName" maxlength="80" value="' +
        BC.esc(v.name || location.hostname) + '"><div class="hint">' + BC.esc(BC.T("vault/nameHint", "The other servers see it under this name.")) + "</div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("vault/folder", "Folder for the backups")) + '</label><div class="row vfolder"><select class="input" id="vDrive">' + drives + "</select>" +
        '<input class="input" id="vPath" value="' + BC.esc(f.path || "Vault") + '"></div>' +
        '<div class="hint">' + BC.esc(BC.T("vault/folderHint", "Best on a backup disk, which nothing else can see or change. Each paired server gets a folder inside it.")) + "</div></div>" +
        '<div class="field"><label for="vURL">' + BC.esc(BC.T("vault/url", "Address of this server")) + '</label><input class="input mono" id="vURL" value="' +
        BC.esc(v.url || location.origin) + '" placeholder="https://nas.example.com"><div class="hint">' +
        BC.esc(BC.T("vault/urlHint", "As the other servers reach it, such as https://nas.example.com. It goes into every invite. Cloudflare and other proxies are fine: everything travels in pieces of at most 4 MB.")) + "</div></div>" +
        '<div class="field"><label for="vQuota">' + BC.esc(BC.T("vault/quota", "Space for each new server")) + '</label><div class="row"><input class="input narrow" id="vQuota" type="number" min="0" step="1" value="' +
        BC.esc(v.quota > 0 ? Math.round(v.quota / 1073741824 * 10) / 10 : "") + '" placeholder="0"><span class="muted">GB</span></div><div class="hint">' +
        BC.esc(BC.T("vault/quotaHint", "Empty for no limit. You can change it for each server later.")) + "</div></div>" +
        "</div>" +
        (v.problem && v.enabled ? '<div class="note bad"><i class="exclamation circle icon"></i><div>' + BC.esc(v.problem) + "</div></div>" : "") +
        '<div class="row" style="justify-content:space-between;flex-wrap:wrap;gap:10px"><button class="btn primary" data-vact="save"><i class="save icon"></i>' + BC.esc(BC.T("action/save", "Save")) + "</button>" +
        (v.key ? '<span class="muted" style="font-size:12px">' + BC.esc(BC.T("vault/key", "This server's key")) + ' <span class="mono">' + BC.esc(v.key) + "</span></span>" : "") + "</div></div>";
    if (v.enabled) {
        html += vPeers(v);
    }
    html += "</div>";
    V.box.html(html);
}

// vPeers lists the paired servers.
function vPeers(v) {
    var html = '<div class="section-head" style="margin-top:22px"><h2>' + BC.esc(BC.T("vault/peers", "Paired servers")) + "</h2>" +
        '<button class="btn small" data-vact="invite"><i class="linkify icon"></i>' + BC.esc(BC.T("vault/invite", "Make an invite")) + "</button></div>";
    if (v.invites > 0) {
        html += '<div class="note"><i class="envelope open outline icon"></i><div>' + BC.esc(v.invites === 1 ? BC.T("vault/invites1", "1 invite is still open.") :
            BC.T("vault/invites", "{n} invites are still open.", { n: v.invites })) + ' <a href="#" data-vact="cancelInvites">' + BC.esc(BC.T("vault/cancelInvites", "Withdraw them")) + "</a></div></div>";
    }
    if (!v.peers.length) {
        return html + '<div class="note"><i class="server icon"></i><div>' + BC.esc(BC.T("vault/noPeers", "No server keeps its backups here yet. Make an invite and paste it into Add server > ArozOS on the other server.")) + "</div></div>";
    }
    return html + '<div class="grid">' + v.peers.map(function (p) {
        var space = p.quota > 0 ? '<div class="space-line"><span>' + BC.esc(BC.T("vault/used", "{used} of {quota}", { used: BC.bytes(p.used), quota: BC.bytes(p.quota) })) + "</span><span>" +
            Math.round(Math.min(100, p.used / p.quota * 100)) + "%</span></div>" + BC.bar(Math.min(100, p.used / p.quota * 100), BC.spaceClass(p.used / p.quota * 100)) :
            '<div class="muted" style="font-size:12.5px">' + BC.esc(BC.T("vault/usedNoLimit", "{used} used, no limit", { used: BC.bytes(p.used) })) + "</div>";
        var seen = p.seen && !BC.isZero(p.seen) ? BC.T("vault/seen", "Last connected {ago}", { ago: BC.ago(p.seen) }) : BC.T("vault/neverSeen", "Has not connected yet");
        return '<div class="card target">' +
            '<div class="top"><div class="remote-ico"><i class="server icon"></i></div><div style="flex:1;min-width:0"><div class="name">' + BC.esc(p.name) + "</div>" +
            '<div class="muted mono ellipsis">' + BC.esc(p.host && p.host !== p.name ? p.host : p.id) + "</div></div></div>" + space +
            '<div class="info"><div><i class="clock outline icon"></i>' + BC.esc(seen) + "</div>" +
            '<div><i class="linkify icon"></i>' + BC.esc(BC.T("vault/since", "Paired {date}", { date: BC.date(p.created) })) + "</div></div>" +
            '<div class="actions"><button class="btn small" data-vact="edit" data-id="' + BC.esc(p.id) + '"><i class="pencil alternate icon"></i>' + BC.esc(BC.T("action/edit", "Edit")) + "</button>" +
            '<button class="btn small ghost" data-vact="revoke" data-id="' + BC.esc(p.id) + '"><i class="unlink icon"></i>' + BC.esc(BC.T("vault/revoke", "Unpair")) + "</button></div></div>";
    }).join("") + "</div>";
}

function vPeer(id) {
    return (V && V.view.peers || []).filter(function (p) {
        return p.id === id;
    })[0];
}

function vSave() {
    var enabled = $("#vEnabled").is(":checked");
    var drive = $("#vDrive").val() || "";
    var path = $.trim($("#vPath").val() || "").replace(/^\/+/, "");
    var s = {
        enabled: enabled,
        name: $.trim($("#vName").val() || ""),
        folder: drive ? drive + ":/" + path : "",
        url: $.trim($("#vURL").val() || ""),
        quota: Math.round((parseFloat($("#vQuota").val()) || 0) * 1073741824)
    };
    BC.post("system/backup/vault", { vault: JSON.stringify(s) }).then(function (v) {
        V.view = v;
        vDraw();
        BC.toast(BC.T("settings/saved", "Settings saved"));
    }, BC.fail);
}

// vInvite opens the dialog that makes an invite.
function vInvite() {
    var quota = V.view.quota > 0 ? Math.round(V.view.quota / 1073741824 * 10) / 10 : "";
    var dlg = BC.openLayer('<div class="dialog narrow" id="vdlg"><div class="dialog-head"><div class="kind-ico"><i class="linkify icon"></i></div><h2>' +
        BC.esc(BC.T("vault/inviteTitle", "Invite a server")) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
        '<p class="lead">' + BC.esc(BC.T("vault/inviteLead", "The invite lets one server pair with this vault. Send it to that server's administrator over a channel you trust.")) + "</p>" +
        '<div class="field"><label>' + BC.esc(BC.T("vault/inviteQuota", "Space for this server")) + '</label><div class="row"><input class="input narrow" id="viQuota" type="number" min="0" step="1" value="' +
        BC.esc(quota) + '" placeholder="0"><span class="muted">GB</span></div><div class="hint">' + BC.esc(BC.T("vault/quotaHint", "Empty for no limit. You can change it for each server later.")) + "</div></div>" +
        '<div class="field"><label>' + BC.esc(BC.T("vault/inviteLife", "Valid for")) + '</label><select class="input" id="viHours" style="width:auto">' +
        '<option value="1">' + BC.esc(BC.T("vault/hour1", "1 hour")) + '</option><option value="24" selected>' + BC.esc(BC.T("vault/day1", "1 day")) + "</option>" +
        '<option value="168">' + BC.esc(BC.T("vault/week1", "7 days")) + "</option></select></div>" +
        '<div id="viOut"></div></div>' +
        '<div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-close>' + BC.esc(BC.T("action/close", "Close")) + "</button>" +
        '<button class="btn primary" id="viMake"><i class="linkify icon"></i>' + BC.esc(BC.T("vault/inviteMake", "Make the invite")) + "</button></div></div>");
    dlg.find("#viMake").on("click", function () {
        var btn = $(this).prop("disabled", true);
        var gb = parseFloat($("#viQuota").val());
        BC.post("system/backup/vault/invite", { quota: isNaN(gb) ? 0 : Math.round(gb * 1073741824), hours: $("#viHours").val() }).then(function (res) {
            $("#viQuota, #viHours").prop("disabled", true);
            btn.remove();
            $("#viOut").html('<div class="field"><label>' + BC.esc(BC.T("vault/inviteLine", "Invite")) + '</label><textarea class="input mono" rows="4" readonly spellcheck="false">' + BC.esc(res.invite) + "</textarea>" +
                '<div class="hint">' + BC.esc(BC.T("vault/inviteUse", "Paste it into Add server > ArozOS on the other server. It works once, until {date}.", { date: BC.date(res.expires) })) + "</div></div>" +
                '<button class="btn" id="viCopy"><i class="copy outline icon"></i>' + BC.esc(BC.T("vault/copy", "Copy")) + "</button>");
            $("#viCopy").on("click", function () {
                var ta = $("#viOut textarea")[0];
                ta.select();
                try {
                    document.execCommand("copy");
                    BC.toast(BC.T("kit/copied", "Copied"));
                } catch (e) {}
            });
            BC.get("system/backup/vault").then(function (v) {
                V.view = v;
                vDraw();
            });
        }, function (e) {
            btn.prop("disabled", false);
            BC.fail(e);
        });
    });
}

// vEdit renames a paired server or changes its space.
function vEdit(p) {
    var dlg = BC.openLayer('<div class="dialog narrow" id="vdlg"><div class="dialog-head"><div class="kind-ico"><i class="server icon"></i></div><h2>' +
        BC.esc(p.name) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
        '<div class="field"><label>' + BC.esc(BC.T("remote/name", "Name")) + '</label><input class="input" id="vpName" maxlength="80" value="' + BC.esc(p.name) + '"></div>' +
        '<div class="field"><label>' + BC.esc(BC.T("vault/inviteQuota", "Space for this server")) + '</label><div class="row"><input class="input narrow" id="vpQuota" type="number" min="0" step="1" value="' +
        BC.esc(p.quota > 0 ? Math.round(p.quota / 1073741824 * 10) / 10 : "") + '" placeholder="0"><span class="muted">GB</span></div><div class="hint">' +
        BC.esc(BC.T("vault/quotaLower", "Empty for no limit. A lower limit than it uses stops its next backups; nothing it keeps is deleted.")) + "</div></div></div>" +
        '<div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-close>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn primary" id="vpSave"><i class="check icon"></i>' + BC.esc(BC.T("action/save", "Save")) + "</button></div></div>");
    dlg.find("#vpSave").on("click", function () {
        BC.post("system/backup/vault/peer", { id: p.id, name: $.trim($("#vpName").val()), quota: Math.round((parseFloat($("#vpQuota").val()) || 0) * 1073741824) }).then(function () {
            BC.closeLayer();
            BC.vaultSection(V.box);
        }, BC.fail);
    });
}

// vRevoke unpairs a server, and deletes its backups if asked to.
function vRevoke(p) {
    var dlg = BC.openLayer('<div class="dialog narrow" id="vdlg"><div class="dialog-head"><div class="kind-ico"><i class="unlink icon"></i></div><h2>' +
        BC.esc(BC.T("vault/revokeTitle", "Unpair {name}?", { name: p.name })) + '</h2><button class="icon-btn" data-close><i class="close icon"></i></button></div><div class="dialog-body">' +
        '<p class="lead">' + BC.esc(BC.T("vault/revokeLead", "The server can no longer reach this vault, and its backups here stop. To pair again it needs a new invite.")) + "</p>" +
        '<label class="check"><input type="checkbox" id="vrDelete"><span>' + BC.esc(BC.T("vault/revokeDelete", "Also delete its backups on this server ({used})", { used: BC.bytes(p.used) })) +
        "<small>" + BC.esc(BC.T("vault/revokeDeleteHint", "This cannot be undone. Leave it off to keep them for now; they stay in the vault's folder.")) + "</small></span></label></div>" +
        '<div class="dialog-foot"><div class="spacer"></div><button class="btn ghost" data-close>' + BC.esc(BC.T("action/cancel", "Cancel")) + "</button>" +
        '<button class="btn danger" id="vrGo"><i class="unlink icon"></i>' + BC.esc(BC.T("vault/revoke", "Unpair")) + "</button></div></div>");
    dlg.find("#vrGo").on("click", function () {
        BC.post("system/backup/vault/revoke", { id: p.id, "delete": $("#vrDelete").is(":checked") ? "true" : "false" }).then(function () {
            BC.closeLayer();
            BC.toast(BC.T("vault/revoked", "{name} was unpaired", { name: p.name }));
            BC.vaultSection(V.box);
        }, BC.fail);
    });
}

$(document).on("change", "#vEnabled", function () {
    $("#vFields").prop("hidden", !this.checked);
});

$(document).on("click", "[data-vact]", function (e) {
    e.preventDefault();
    if (!V) {
        return;
    }
    var act = $(this).attr("data-vact");
    var p = vPeer($(this).attr("data-id"));
    switch (act) {
        case "save":
            vSave();
            break;
        case "invite":
            vInvite();
            break;
        case "cancelInvites":
            ssConfirm({
                title: BC.T("vault/cancelTitle", "Withdraw the open invites?"),
                text: BC.T("vault/cancelText", "Servers that have not paired yet can no longer pair with them. Paired servers stay paired."),
                confirmLabel: BC.T("vault/cancelInvites", "Withdraw them")
            }, function () {
                BC.post("system/backup/vault/cancelInvites", {}).then(function () {
                    BC.vaultSection(V.box);
                }, BC.fail);
            });
            break;
        case "edit":
            if (p) {
                vEdit(p);
            }
            break;
        case "revoke":
            if (p) {
                vRevoke(p);
            }
            break;
    }
});
