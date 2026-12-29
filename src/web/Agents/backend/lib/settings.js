/*
    Agents: System Settings as tools

    ACTIONS lists what the agent can look up and change. Nothing else can be
    reached: the model names an action, never an address. The requests are made
    by the user's browser with the user's own session (js/settings.js), so the
    server checks every one of them like a click in System Settings.

    This file has no AGI functions in it, because the page loads it too, for
    the titles of the actions.

    An action
        id, area    the name for the model, and the part it is listed under
        desc        for the model
        args        {name: description}; names in optional may be left out
        admin       only for administrators
        title       a change, said to the user in the permission card. An
                    action without a title only reads.
        ask         ask the user every time, also in "Auto run": it affects
                    other people or the server, or opens something up
        run(a, net) does it and returns the answer for the model

    net.get(path, query), net.post(path, form) return the parsed answer and
    throw what the server refuses. net.request takes everything:
        {method, path, query, form}
        tail, search     of a long text only the last lines, or those with a word
        newPassword      form field to fill with a password the browser makes up
                         and shows to the user, not to the model
        secret           the answer is shown to the user, not to the model
        local, value     a setting kept in the browser
        applied, value   what the desktop has to draw anew afterwards

    AgentSettings.create({admin, readOnly, request}) returns
        definitions, has(name), call(name, args)   as AgentTools does
        check(name, args)   what is wrong with a change, before the user is
                            asked about it, or ""
*/

var AgentSettings = (function () {
    var MAX_TEXT = 16000;

    var AREAS = {
        account: "My account", desktop: "Desktop", apps: "Apps", notifications: "Notifications", storage: "Storage",
        network: "Network", users: "Users and groups", security: "Security", tasks: "Scheduled tasks",
        system: "System", ai: "AI", containers: "Containers", cluster: "Cluster"
    };

    var LEVELS = {none: "denied", read: "readonly", write: "readwrite"};

    // ── Helpers of the actions

    function pick(o, names) {
        var out = {};
        names.split(" ").forEach(function (n) { if (o && o[n] !== undefined && o[n] !== "") out[n] = o[n]; });
        return out;
    }

    function each(list, names) { return (list || []).map(function (o) { return pick(o, names); }); }

    function yes(v) { return v === true || String(v).toLowerCase() === "true"; }

    function list(v) {
        if (Array.isArray(v)) return v.map(String);
        return String(v).split(",").map(function (s) { return s.trim(); }).filter(function (s) { return s; });
    }

    // Sizes: -1 is no limit, the server counts in bytes
    function toBytes(gb) {
        var n = parseFloat(gb);
        if (isNaN(n)) throw new Error("the quota has to be a number of GB");
        return n < 0 ? -1 : Math.round(n * 1073741824);
    }

    function toGB(bytes) { return bytes < 0 ? "unlimited" : Math.round(bytes / 1073741824 * 100) / 100 + " GB"; }

    function user(net, name) {
        var u = net.post("system/users/editUser", {username: name});
        return {username: u.Username, groups: u.Usergroup || [], quotaBytes: u.Quota};
    }

    function saveUser(net, u) {
        net.post("system/users/editUser", {opr: "updateUserGroup", username: u.username, newgroup: JSON.stringify(u.groups), quota: u.quotaBytes});
    }

    function group(net, name) { return net.request({method: "POST", path: "system/permission/editgroup", query: {list: "true"}, form: {groupname: name}}); }

    function allApps(net) { return net.get("system/modules/list"); }

    function appName(net, name) {
        var want = String(name).toLowerCase(), found = allApps(net).filter(function (m) { return m.Name.toLowerCase() === want; });
        return found.length ? found[0].Name : String(name);
    }

    function pool(net, id) {
        var want = String(id).replace(/[:\/]+$/, ""), found = net.get("system/storage/drives").drives.filter(function (d) { return d.uuid === want; });
        if (!found.length) throw new Error("there is no drive with the id " + want + "; see storage.drives");
        return found[0];
    }

    function container(what) { return function (a, net) { net.post("system/docker/containers/" + what, {id: a.container}); return "Done"; }; }

    function stack(what) { return function (a, net) { net.post("system/docker/compose/" + what, {name: a.stack}); return "Done"; }; }

    // ── What there is

    var ACTIONS = [
        // My account
        {id: "account.info", area: "account", desc: "Name and permission groups of the signed in user.", run: function (a, net) {
            return pick(net.get("system/users/userinfo"), "Username Usergroup");
        }},
        {id: "account.email", area: "account", desc: "The email address of the account.", run: function (a, net) { return {email: net.post("system/register/email", {})}; }},
        {id: "account.set_email", area: "account", title: "Change the email address of your account", ask: true, desc: "Change the email address. It is also used to reset a forgotten password.",
            args: {email: "New address"}, run: function (a, net) { net.post("system/register/email", {email: a.email}); return "Saved"; }},
        {id: "account.quota", area: "account", desc: "Storage used and allowed for the account.", run: function (a, net) {
            var q = net.get("system/disk/quota/quotaInfo");
            return {used: toGB(q.Used), total: toGB(q.Total)};
        }},

        // Desktop
        {id: "desktop.get", area: "desktop", desc: "Theme (dark or light), theme color, wallpaper and language in use.", run: function (a, net) {
            return {
                theme: net.request({path: "system/file_system/preference", query: {key: "file_explorer/theme"}}) === "darkTheme" ? "dark" : "light",
                color: net.post("system/desktop/preference", {preference: "themecolor"}) || "default",
                wallpaper: net.get("system/desktop/theme", {get: "true"}) || "default",
                language: net.request({local: "language"})
            };
        }},
        {id: "desktop.set_theme", area: "desktop", title: "Change the desktop theme", desc: "Switch between the dark and the light theme.", args: {theme: "dark or light"},
            check: function (a) { return /^(dark|light)$/.test(a.theme) ? "" : "theme has to be dark or light"; },
            run: function (a, net) {
                var value = a.theme === "dark" ? "darkTheme" : "whiteTheme";
                net.request({path: "system/file_system/preference", query: {key: "file_explorer/theme", value: value}, applied: "theme", value: value});
                return "The theme is now " + a.theme;
            }},
        {id: "desktop.set_color", area: "desktop", title: "Change the theme color", desc: "Change the theme color of windows and the dock.", args: {color: "A colour like #1976d2, or default"},
            check: function (a) { return /^(#[0-9a-f]{6}|default)$/i.test(a.color) ? "" : "color has to look like #1976d2, or be default"; },
            run: function (a, net) {
                var back = a.color.toLowerCase() === "default";
                net.request({method: "POST", path: "system/desktop/preference", form: back ? {preference: "themecolor", remove: "true"} : {preference: "themecolor", value: a.color}, applied: "color", value: back ? "" : a.color});
                return "Saved";
            }},
        {id: "desktop.wallpapers", area: "desktop", desc: "The wallpaper sets that can be chosen.", run: function (a, net) {
            return net.get("system/desktop/theme").map(function (t) { return t.Theme + " (" + (t.Bglist || []).length + " pictures)"; });
        }},
        {id: "desktop.set_wallpaper", area: "desktop", title: "Change the wallpaper", desc: "Choose a wallpaper set, or a folder with the user's own pictures.",
            args: {wallpaper: "Name of a set from desktop.wallpapers, or a folder like user:/Photo/Wallpaper/"}, run: function (a, net) {
                var w = a.wallpaper, own = /:\//.test(w);
                if (own) {
                    if (!/\/$/.test(w)) w += "/";
                    if (!(net.get("system/desktop/theme", {load: w}) || []).length) throw new Error("there are no pictures in " + w);
                } else if (!net.get("system/desktop/theme").some(function (t) { return t.Theme === w; })) {
                    throw new Error("there is no wallpaper set named " + w + "; see desktop.wallpapers");
                }
                net.request({path: "system/desktop/theme", query: {set: w}, applied: "wallpaper", value: w});
                return "Saved";
            }},
        {id: "desktop.set_language", area: "desktop", title: "Change the language", desc: "Change the language of ArozOS in this browser. Windows opened from then on use it.",
            args: {language: "en-us, zh-tw, zh-hk, zh-cn, ja-jp, ko-kr, or default for the language of the browser"},
            check: function (a) { return /^([a-z]{2}(-[a-z]{2,4})?|default)$/.test(a.language) ? "" : "language has to look like en-us"; },
            run: function (a, net) { net.request({local: "language", value: a.language}); return "Saved. Pages show it once they are opened again."; }},
        {id: "desktop.fonts", area: "desktop", desc: "Font used per language, and the font families in the library.", run: function (a, net) {
            var f = net.get("system/fonts/list");
            return {languages: each(f.languages, "code name choice effective"), families: (f.families || []).map(function (x) { return x.family || x.name || x.id || x; })};
        }},
        {id: "desktop.set_font", area: "desktop", title: "Change the font", desc: "Choose the font of a language for this user.",
            args: {language: "Language code from desktop.fonts", family: "Family from desktop.fonts, @system for the fonts of the device, or default"},
            run: function (a, net) { net.post("system/fonts/preference", {lang: a.language, family: a.family === "default" ? "" : a.family}); return "Saved. Pages use it once they are opened again."; }},

        // Apps
        {id: "apps.list", area: "apps", desc: "The apps this user can open. Apps that are switched off are not in it.", run: function (a, net) {
            return allApps(net).map(function (m) { return m.Name + " [" + m.Group + "]" + (m.Desc ? ": " + m.Desc : ""); }).join("\n");
        }},
        {id: "apps.openers", area: "apps", desc: "Which app opens which kind of file.", run: function (a, net) {
            var out = {};
            net.get("system/modules/getDefault", {opr: "list"}).forEach(function (r) { out[r[0]] = r[1]; });
            return out;
        }},
        {id: "apps.set_opener", area: "apps", title: "Change the app that opens a kind of file", desc: "Choose the app that opens files with an extension.",
            args: {extension: "For example .md", app: "Name of the app"}, run: function (a, net) {
                net.post("system/modules/getDefault", {opr: "set", ext: "." + a.extension.replace(/^\./, "").toLowerCase(), module: appName(net, a.app)});
                return "Saved";
            }},
        {id: "apps.set_enabled", area: "apps", admin: true, ask: true, title: "Switch an app on or off", desc: "Switch an app on or off for everyone. Its files stay.",
            args: {app: "Name of the app", enabled: "true or false"}, run: function (a, net) {
                net.post("system/modules/setEnabled", {module: appName(net, a.app), enabled: String(yes(a.enabled))});
                return "Saved";
            }},
        {id: "apps.services", area: "apps", admin: true, desc: "Subservices: programs that run beside ArozOS.", run: function (a, net) {
            var s = net.get("system/subservice/list");
            return {running: (s.Enabled || []).map(function (x) { return {service: x.ServiceDir, name: (x.Info || {}).Name, port: x.Port}; }), stopped: (s.Disabled || []).map(function (x) { return x.ServiceDir; })};
        }},
        {id: "apps.start_service", area: "apps", admin: true, ask: true, title: "Start a subservice", desc: "Start a subservice.", args: {service: "The service as apps.services gives it"},
            run: function (a, net) { net.post("system/subservice/start", {serviceDir: a.service}); return "Started"; }},
        {id: "apps.stop_service", area: "apps", admin: true, ask: true, title: "Stop a subservice", desc: "Stop a subservice.", args: {service: "The service as apps.services gives it"},
            run: function (a, net) { net.post("system/subservice/kill", {serviceDir: a.service}); return "Stopped"; }},

        // Notifications
        {id: "notifications.get", area: "notifications", desc: "The ways a notification can arrive, and for which importance (low, medium, high) the user switched each on.", run: function (a, net) {
            return {ways: each(net.get("system/notification/agents"), "name desc available"), channels: (net.get("system/notification/preference") || {}).channels || {}};
        }},
        {id: "notifications.set", area: "notifications", title: "Change which notifications you get", desc: "Switch one way of notification on or off for one importance.",
            args: {way: "Name of a way from notifications.get, for example desktop", importance: "low, medium or high", enabled: "true or false"},
            check: function (a) { return /^(low|medium|high)$/.test(a.importance) ? "" : "importance has to be low, medium or high"; },
            run: function (a, net) {
                if (!net.get("system/notification/agents").some(function (w) { return w.name === a.way; })) throw new Error("there is no way named " + a.way + "; see notifications.get");
                var c = (net.get("system/notification/preference") || {}).channels || {};
                c[a.way] = c[a.way] || {};
                c[a.way][a.importance] = yes(a.enabled);
                net.post("system/notification/preference", {channels: JSON.stringify(c)});
                return "Saved";
            }},

        // Storage
        {id: "storage.disks", area: "storage", desc: "Disks of the server with their size and free space.", run: function (a, net) { return net.get("system/disk/space/list"); }},
        {id: "storage.drives", area: "storage", admin: true, desc: "The drives of ArozOS: id, pool, state, folder on the server, and who may use them.", run: function (a, net) {
            var s = net.get("system/storage/drives");
            return {groups: s.groups.map(function (g) { return g.name; }), drives: s.drives.map(function (d) {
                var o = pick(d, "uuid name pool state path filesystem readOnly");
                o.access = {everyone_else: word(d.rule.other), groups: words(d.rule.groups)};
                return o;
            })};
        }},
        {id: "storage.explain_access", area: "storage", admin: true, desc: "What a user may do on a drive, and why.", args: {user: "Username", drive: "Id of the drive"}, run: function (a, net) {
            return net.get("system/storage/access/explain", {user: a.user, drive: a.drive.replace(/[:\/]+$/, "")});
        }},
        {id: "storage.set_access", area: "storage", admin: true, ask: true, title: "Change who can use a drive", desc: "Set what a permission group may do on a drive.",
            args: {drive: "Id of the drive", group: "Permission group, or everyone_else for all groups without a level of their own", level: "none, read, write, or default to remove the level of a group"},
            check: function (a) { return LEVELS[a.level] || a.level === "default" ? "" : "level has to be none, read, write or default"; },
            run: function (a, net) {
                var d = pool(net, a.drive), rule = {other: d.rule.other, groups: d.rule.groups || {}};
                if (a.group === "everyone_else") {
                    if (a.level === "default") throw new Error("everyone_else needs the level none, read or write");
                    rule.other = LEVELS[a.level];
                } else {
                    if (!net.get("system/permission/listgroup").some(function (g) { return g === a.group; })) throw new Error("there is no group named " + a.group);
                    if (a.level === "default") delete rule.groups[a.group]; else rule.groups[a.group] = LEVELS[a.level];
                }
                net.post("system/storage/access", {uuid: d.uuid, rule: JSON.stringify(rule)});
                return "Saved";
            }},

        // Network
        {id: "network.info", area: "network", desc: "Network interfaces of the server with their addresses.", run: function (a, net) {
            return each(net.get("system/network/getNICinfo"), "Name IPv4Addr IPv4Mask IPv6Addr HardwareAddr OperState Speed Type");
        }},
        {id: "network.file_servers", area: "network", desc: "File servers (WebDAV, SFTP, FTP, SMB, ...): whether they run and how this user can reach them.", run: function (a, net) {
            var on = net.get("system/network/server/status"), at = net.get("system/network/server/endpoints");
            return net.get("system/network/server/list").map(function (s) { return {id: s.ID, name: s.Name, running: on[s.ID] === true, endpoints: at[s.ID] || []}; });
        }},
        {id: "network.set_file_server", area: "network", admin: true, ask: true, title: "Switch a file server on or off", desc: "Start or stop a file server for everyone.",
            args: {server: "Id from network.file_servers", enabled: "true or false"},
            run: function (a, net) { net.post("system/network/server/toggle", {id: a.server, enable: String(yes(a.enabled))}); return yes(a.enabled) ? "Started" : "Stopped"; }},
        {id: "network.ports", area: "network", desc: "Ports the router forwards to this server (UPnP).", run: function (a, net) { return net.post("system/network/portforward", {}); }},
        {id: "network.open_port", area: "network", ask: true, title: "Forward a port of the router", desc: "Make a port of the server reachable from the internet through the router (UPnP).",
            args: {port: "Port number", name: "What it is for"}, run: function (a, net) { net.post("system/network/portforward", {opr: "add", port: a.port, name: a.name}); return "The port is forwarded"; }},
        {id: "network.close_port", area: "network", ask: true, title: "Stop forwarding a port", desc: "Stop forwarding a port.", args: {port: "Port number"},
            run: function (a, net) { net.post("system/network/portforward", {opr: "remove", port: a.port}); return "The port is not forwarded any more"; }},
        {id: "network.homepage", area: "network", desc: "The personal page of the user: whether it is on, and its folder.", run: function (a, net) {
            var root = "";
            try { root = net.post("system/network/www/webRoot", {}); } catch (e) { /* none chosen yet */ }
            return {enabled: yes(net.post("system/network/www/toggle", {})), folder: root};
        }},
        {id: "network.set_homepage", area: "network", ask: true, title: "Change your public personal page", desc: "Switch the personal page on or off, or choose its folder. Everyone can read what is in that folder while the page is on.",
            args: {enabled: "true or false", folder: "Folder with the web page, for example user:/www"}, optional: ["enabled", "folder"], run: function (a, net) {
                if (a.folder !== undefined) net.post("system/network/www/webRoot", {set: a.folder});
                if (a.enabled !== undefined) net.post("system/network/www/toggle", {set: String(yes(a.enabled))});
                return "Saved";
            }},

        // Users and groups
        {id: "users.list", area: "users", admin: true, desc: "All accounts with their groups.", run: function (a, net) {
            return net.get("system/users/list", {noicon: "true"}).map(function (u) { return {username: u[0], groups: u[1], current: u[3] ? true : undefined}; });
        }},
        {id: "users.get", area: "users", admin: true, desc: "One account: groups and storage quota.", args: {username: "Name of the account"}, run: function (a, net) {
            var u = user(net, a.username);
            return {username: u.username, groups: u.groups, quota: toGB(u.quotaBytes)};
        }},
        {id: "users.create", area: "users", admin: true, ask: true, title: "Create an account", desc: "Create an account. The password is made up by the browser and shown to the user; you do not get to see it.",
            args: {username: "Letters, digits and . - _ @, no spaces", group: "Permission group"}, run: function (a, net) {
                net.request({method: "POST", path: "system/auth/register", form: {username: a.username, group: a.group}, newPassword: "password"});
                return "Created " + a.username + ". The password is shown to the user in the card of this step, only once.";
            }},
        {id: "users.set_groups", area: "users", admin: true, ask: true, title: "Change the groups of an account", desc: "Replace the groups an account is in.",
            args: {username: "Name of the account", groups: "All groups it should be in, separated by commas"}, run: function (a, net) {
                var u = user(net, a.username);
                u.groups = list(a.groups);
                saveUser(net, u);
                return a.username + " is now in " + u.groups.join(", ");
            }},
        {id: "users.set_quota", area: "users", admin: true, ask: true, title: "Change the storage quota of an account", desc: "Change how much an account may store.",
            args: {username: "Name of the account", quota: "In GB, 0 for read only, -1 for no limit"}, run: function (a, net) {
                var u = user(net, a.username);
                u.quotaBytes = toBytes(a.quota);
                saveUser(net, u);
                return a.username + " may now store: " + toGB(u.quotaBytes);
            }},
        {id: "users.reset_password", area: "users", admin: true, ask: true, title: "Reset the password of an account", desc: "Give an account a new password. It is shown to the user; you do not get to see it.",
            args: {username: "Name of the account"}, run: function (a, net) {
                net.request({method: "POST", path: "system/users/editUser", form: {opr: "resetPassword", username: a.username}, secret: true});
                return "The new password of " + a.username + " is shown to the user in the card of this step, only once.";
            }},
        {id: "users.remove", area: "users", admin: true, ask: true, title: "Delete an account", desc: "Delete one account. It cannot be brought back.", args: {username: "Name of the account"},
            run: function (a, net) { net.post("system/users/removeUser", {username: a.username}); return "Deleted " + a.username; }},
        {id: "groups.list", area: "users", admin: true, desc: "All permission groups: administrators or not, apps, default quota.", run: function (a, net) {
            var g = net.get("system/permission/listgroup", {showper: "true"}), out = {};
            Object.keys(g).forEach(function (n) { out[n] = {admin: g[n][1], apps: g[n][1] ? "all" : g[n][0], defaultQuota: toGB(g[n][2])}; });
            return out;
        }},
        {id: "groups.members", area: "users", admin: true, desc: "The accounts in a group.", args: {group: "Name of the group"}, run: function (a, net) {
            return net.get("system/permission/listgroupusers", {groupname: a.group}).map(function (u) { return u.username || u.Username; });
        }},
        {id: "groups.create", area: "users", admin: true, ask: true, title: "Create a permission group", desc: "Create a group. Its members can use the given apps; apps of the groups Utilities and System Tools are open to everyone.",
            args: {group: "Name", apps: "Names of apps, separated by commas", quota: "Default quota of new members in GB, -1 for no limit", admin: "true to make every member an administrator"},
            optional: ["admin"], run: function (a, net) {
                net.post("system/permission/newgroup", {groupname: a.group, permission: JSON.stringify(list(a.apps)), isAdmin: String(yes(a.admin)), defaultQuota: toBytes(a.quota), interfaceModule: "Desktop"});
                return "Created " + a.group;
            }},
        {id: "groups.edit", area: "users", admin: true, ask: true, title: "Change a permission group", desc: "Change a group. What is left out stays as it is.",
            args: {group: "Name of the group", add_apps: "Apps to allow, separated by commas", remove_apps: "Apps to take away", quota: "Default quota of new members in GB, -1 for no limit", admin: "true or false: members are administrators"},
            optional: ["add_apps", "remove_apps", "quota", "admin"], run: function (a, net) {
                var g = group(net, a.group), away = list(a.remove_apps || "").map(function (s) { return s.toLowerCase(); });
                var apps = (g.AccessibleModules || []).filter(function (m) { return away.indexOf(m.toLowerCase()) < 0; });
                list(a.add_apps || "").forEach(function (m) { if (apps.indexOf(m) < 0) apps.push(m); });
                net.post("system/permission/editgroup", {
                    groupname: a.group, permission: JSON.stringify(apps), isAdmin: String(a.admin === undefined ? g.IsAdmin : yes(a.admin)),
                    defaultQuota: a.quota === undefined ? g.DefaultStorageQuota : toBytes(a.quota), interfaceModule: g.DefaultInterfaceModule || "Desktop"
                });
                return "Saved";
            }},
        {id: "groups.remove", area: "users", admin: true, ask: true, title: "Delete a permission group", desc: "Delete a group and move its members to another one.",
            args: {group: "Group to delete", move_to: "Group its members go to"}, run: function (a, net) {
                net.post("system/permission/delgroupwithhandling", {groupname: a.group, action: "reassign", targetgroup: a.move_to});
                return "Deleted " + a.group;
            }},
        {id: "signup.get", area: "users", admin: true, desc: "Whether visitors can sign up by themselves, and the group they get.", run: function (a, net) {
            return {open: net.get("system/register/getAllowRegistry"), group: net.post("system/register/setDefaultGroup", {get: "true"})};
        }},
        {id: "signup.set", area: "users", admin: true, ask: true, title: "Change whether visitors can sign up", desc: "Let visitors create accounts by themselves, or stop it, and choose their group.",
            args: {open: "true or false", group: "Group of new accounts"}, optional: ["open", "group"], run: function (a, net) {
                if (a.group !== undefined) net.post("system/register/setDefaultGroup", {defaultGroup: a.group});
                if (a.open !== undefined) net.post("system/register/setAllowRegistry", {allow: String(yes(a.open))});
                return "Saved";
            }},

        // Security
        {id: "security.addresses", area: "security", admin: true, desc: "The blacklist and whitelist of IP addresses, and whether they are in use.", run: function (a, net) {
            return {
                blacklist: {enabled: net.post("system/auth/blacklist/enable", {}), addresses: net.get("system/auth/blacklist/list")},
                whitelist: {enabled: net.post("system/auth/whitelist/enable", {}), addresses: net.get("system/auth/whitelist/list")}
            };
        }},
        {id: "security.edit_addresses", area: "security", admin: true, ask: true, title: "Change the list of allowed or blocked addresses", desc: "Add an IP address or range to the blacklist or whitelist, or remove it.",
            args: {list: "blacklist or whitelist", change: "add or remove", address: "For example 192.168.1.5, or a range like 192.168.1.10-192.168.1.20"},
            check: function (a) { return !/^(black|white)list$/.test(a.list) ? "list has to be blacklist or whitelist" : /^(add|remove)$/.test(a.change) ? "" : "change has to be add or remove"; },
            run: function (a, net) {
                var what = a.list === "blacklist" ? (a.change === "add" ? "ban" : "unban") : a.change === "add" ? "set" : "unset";
                net.post("system/auth/" + a.list + "/" + what, {iprange: a.address});
                return "Saved";
            }},
        {id: "security.use_list", area: "security", admin: true, ask: true, title: "Switch the blacklist or whitelist on or off", desc: "Switch the blacklist or whitelist on or off. With the whitelist on, only its addresses can sign in: make sure first that the user's own address is on it.",
            args: {list: "blacklist or whitelist", enabled: "true or false"},
            check: function (a) { return /^(black|white)list$/.test(a.list) ? "" : "list has to be blacklist or whitelist"; },
            run: function (a, net) { net.post("system/auth/" + a.list + "/enable", {enable: String(yes(a.enabled))}); return "Saved"; }},
        {id: "security.logins", area: "security", admin: true, desc: "Sign-ins and failed attempts of a month, the latest first.", args: {month: "One of the months it lists; the latest when left out", failed: "true for failed attempts only"},
            optional: ["month", "failed"], run: function (a, net) {
                var months = net.get("system/auth/logger/index"), month = a.month || months[0];
                if (!month) return "There are no records";
                var all = net.post("system/auth/logger/list", {record: month}) || [];
                if (yes(a.failed)) all = all.filter(function (r) { return !r.LoginSucceed; });
                all.sort(function (x, y) { return y.Timestamp - x.Timestamp; });
                return {months: months, month: month, count: all.length, records: all.slice(0, 80).map(function (r) {
                    return new Date(r.Timestamp * 1000).toISOString().substring(0, 19) + "Z " + (r.LoginSucceed ? "ok " : "FAILED ") + r.TargetUsername + " " + r.IpAddr + " " + r.AuthType;
                })};
            }},

        // Scheduled tasks
        {id: "tasks.list", area: "tasks", desc: "Scheduled scripts of the user, or of everyone for an administrator.", args: {everyone: "true for the tasks of all users"}, optional: ["everyone"], run: function (a, net) {
            return net.get("system/arsm/aecron/list", yes(a.everyone) ? {listall: "true"} : {}).map(function (j) {
                return {name: j.Name, by: j.Creator, description: j.Description, every_seconds: j.ExecutionInterval, counted_from: new Date(j.BaseTime * 1000).toISOString(), script: j.ScriptVpath, app: j.AppName || undefined};
            });
        }},
        {id: "tasks.add", area: "tasks", ask: true, title: "Schedule a script", desc: "Run an AGI script file again and again with the permissions of the user. Write the script with write_file first and try it with run_agi.",
            args: {name: "Short name, at most 32 characters", script: "Virtual path of the .agi file", every_seconds: "Seconds between runs, for example 86400 for daily", first_run: "Date and time of a run to count from, for example 2026-01-31T03:00:00+08:00", description: "What it does"},
            optional: ["first_run", "description"], run: function (a, net) {
                var f = {name: a.name, path: a.script, interval: parseInt(a.every_seconds, 10), desc: a.description || ""};
                if (!(f.interval >= 60)) throw new Error("every_seconds has to be a number of at least 60");
                if (a.first_run) {
                    f.base = Math.floor(new Date(a.first_run).getTime() / 1000);
                    if (isNaN(f.base)) throw new Error("first_run is not a date");
                }
                net.post("system/arsm/aecron/add", f);
                return "Scheduled";
            }},
        {id: "tasks.remove", area: "tasks", ask: true, title: "Remove a scheduled task", desc: "Remove a scheduled task. Its script stays.", args: {name: "Name of the task"},
            run: function (a, net) { net.post("system/arsm/aecron/remove", {name: a.name}); return "Removed"; }},
        {id: "tasks.permissions", area: "tasks", admin: true, desc: "Which groups may schedule tasks.", run: function (a, net) { return net.get("system/arsm/aecron/groupperm/list"); }},
        {id: "tasks.set_permission", area: "tasks", admin: true, ask: true, title: "Change who can schedule tasks", desc: "Let a group schedule tasks, or stop it.", args: {group: "Name of the group", allowed: "true or false"},
            run: function (a, net) { net.post("system/arsm/aecron/groupperm/set", {group: a.group, allow: String(yes(a.allowed))}); return "Saved"; }},
        {id: "scripts.running", area: "tasks", desc: "AGI scripts that are running now. This conversation is one of them.", run: function (a, net) { return net.get("system/ajgi/runtime/list"); }},
        {id: "scripts.stop", area: "tasks", ask: true, title: "Stop a running script", desc: "Stop a running AGI script.", args: {id: "execID from scripts.running"},
            run: function (a, net) { net.post("system/ajgi/runtime/stop", {execid: a.id}); return "Stopped"; }},

        // System
        {id: "system.info", area: "system", desc: "Version, host name, uptime, and the load of processor and memory.", run: function (a, net) {
            var up = net.get("system/info/getRuntimeInfo");
            return {system: net.get("system/info/getArOZInfo"), started: new Date(up.StartupTime * 1000).toISOString(), running_seconds: up.ContinuesRuntime, load: net.get("system/info/getUsageInfo")};
        }},
        {id: "system.hardware", area: "system", desc: "Processor, memory and USB devices of the server.", run: function (a, net) {
            return {cpu: net.get("system/info/getCPUinfo"), ram_bytes: net.get("system/info/getRAMinfo"), usb: net.get("system/info/usbPorts")};
        }},
        {id: "system.runtime", area: "system", admin: true, desc: "Runtime settings: host name, upload limits, compression. Those in FromStartFlag come from the start command and return at the next start.",
            run: function (a, net) { return net.post("system/bootflags", {}); }},
        {id: "system.set_runtime", area: "system", admin: true, ask: true, title: "Change a runtime setting", desc: "Change one runtime setting.", args: {setting: "Name as system.runtime gives it, for example Hostname", value: "New value"},
            run: function (a, net) {
                var now = net.post("system/bootflags", {}), one = {}, old = now[a.setting];
                if (old === undefined || a.setting === "FromStartFlag") throw new Error("there is no runtime setting named " + a.setting + "; see system.runtime");
                one[a.setting] = typeof old === "boolean" ? yes(a.value) : typeof old === "number" ? parseInt(a.value, 10) : String(a.value);
                if (one[a.setting] !== one[a.setting]) throw new Error("the value has to be a number");
                net.post("system/bootflags", {opr: "set", value: JSON.stringify(one)});
                return a.setting + " was " + old + " and is now " + one[a.setting];
            }},
        {id: "system.logs", area: "system", admin: true, desc: "The files of the system log.", run: function (a, net) {
            var all = net.get("system/log/list"), out = {};
            Object.keys(all).forEach(function (c) { out[c] = all[c].slice(-24).map(function (f) { return f.Filename + " (" + Math.ceil(f.Filesize / 1024) + " KB)"; }); });
            return out;
        }},
        {id: "system.read_log", area: "system", admin: true, desc: "The end of a log file, or its lines with a word in them.", args: {category: "Category from system.logs", file: "File name from system.logs", search: "Only lines with this text", lines: "How many lines, 100 when left out"},
            optional: ["search", "lines"], run: function (a, net) {
                return net.request({path: "system/log/read", query: {catergory: a.category, file: a.file}, tail: Math.min(500, parseInt(a.lines, 10) || 100), search: a.search || ""}) || "No such lines";
            }},

        // AI
        {id: "ai.get", area: "ai", admin: true, desc: "The AI server, its default model and the usage so far. apiFormat is the kind of server: openai (Ollama and others), lmstudio, openai-responses (OpenAI itself) or anthropic. The key is never shown.", run: function (a, net) {
            return {config: pick(net.get("system/aimodel/config"), "endpoint defaultModel apiFormat currency hasKey"), usage: net.get("system/aimodel/metrics")};
        }},
        {id: "ai.set_default_model", area: "ai", admin: true, ask: true, title: "Change the default AI model", desc: "Change the model all apps use by default.", args: {model: "Name of the model"}, run: function (a, net) {
            var c = net.get("system/aimodel/config");
            net.post("system/aimodel/config", {endpoint: c.endpoint, defaultModel: a.model, apiFormat: c.apiFormat, currency: c.currency});
            return "Saved";
        }},
        {id: "ai.text_languages", area: "ai", admin: true, desc: "Languages that text recognition in pictures has installed.", run: function (a, net) { return net.get("system/ocr/languages").installed; }},

        // Containers
        {id: "containers.list", area: "containers", admin: true, desc: "Docker containers with their state and ports.", run: function (a, net) { return each(net.get("system/docker/containers/list"), "Names Image State Status Ports"); }},
        {id: "containers.start", area: "containers", admin: true, ask: true, title: "Start a container", desc: "Start a container.", args: {container: "Its name"}, run: container("start")},
        {id: "containers.stop", area: "containers", admin: true, ask: true, title: "Stop a container", desc: "Stop a container.", args: {container: "Its name"}, run: container("stop")},
        {id: "containers.restart", area: "containers", admin: true, ask: true, title: "Restart a container", desc: "Restart a container.", args: {container: "Its name"}, run: container("restart")},
        {id: "stacks.list", area: "containers", admin: true, desc: "Compose stacks and whether they run.", run: function (a, net) { return net.get("system/docker/compose/list"); }},
        {id: "stacks.start", area: "containers", admin: true, ask: true, title: "Start a stack of containers", desc: "Start a compose stack.", args: {stack: "Its name"}, run: stack("deploy")},
        {id: "stacks.stop", area: "containers", admin: true, ask: true, title: "Stop a stack of containers", desc: "Stop a compose stack.", args: {stack: "Its name"}, run: stack("down")},

        // Cluster
        {id: "cluster.status", area: "cluster", admin: true, desc: "Whether this server is in a cluster, and its members.", run: function (a, net) { return net.get("system/cluster/status"); }}
    ];

    function word(level) { return level === "denied" ? "none" : level === "readonly" ? "read" : level === "readwrite" ? "write" : level; }

    function words(groups) {
        var out = {};
        Object.keys(groups || {}).forEach(function (g) { out[g] = word(groups[g]); });
        return out;
    }

    var byId = {};
    ACTIONS.forEach(function (x) { byId[x.id] = x; });

    function find(id) { return typeof id === "string" && Object.prototype.hasOwnProperty.call(byId, id) ? byId[id] : null; }

    // ── The tools

    function def(name, description, properties, required) {
        return {type: "function", "function": {name: name, description: description, parameters: {type: "object", properties: properties, required: required || []}}};
    }

    var ARGS = {type: "object", description: "The arguments of the action, as settings_docs lists them"};

    var DOCS = def("settings_docs", "Look up what can be read and changed in System Settings (account, desktop, apps, storage, network, users, security, scheduled tasks, logs, containers ...). " +
        "Without arguments: every area with its actions. Call it before settings_read or settings_change.", {
        area: {type: "string", description: "Show the actions of this area with their arguments"}
    });

    var READ = def("settings_read", "Read system settings or information about the server.", {
        action: {type: "string", description: "An action from settings_docs, for example users.list"}, args: ARGS
    }, ["action"]);

    var CHANGE = def("settings_change", "Change a system setting. Read the present state first.", {
        action: {type: "string", description: "An action from settings_docs, for example desktop.set_theme"}, args: ARGS
    }, ["action", "args"]);

    var OPEN = def("settings_open", "Show the user a button that opens a page of System Settings, for what you cannot change yourself: passwords, disks, shutting down, sign-in servers ...", {
        page: {type: "string", description: "Name of the page, from the list in settings_docs"}
    }, ["page"]);

    // Models put the arguments beside "args" now and then, or send them as text
    function argsOf(call) {
        var v = call.args;
        if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { v = null; } }
        if (!v || typeof v !== "object" || Array.isArray(v)) {
            v = {};
            Object.keys(call).forEach(function (k) { if (k !== "action" && k !== "args") v[k] = call[k]; });
        }
        var out = {};
        Object.keys(v).forEach(function (k) {
            if (v[k] === null || v[k] === undefined) return;
            out[k] = Array.isArray(v[k]) ? v[k].join(", ") : typeof v[k] === "object" ? JSON.stringify(v[k]) : String(v[k]).trim();
        });
        return out;
    }

    function create(env) {
        var pages = null;
        var definitions = env.readOnly ? [DOCS, READ, OPEN] : [DOCS, READ, CHANGE, OPEN];

        function usable(x) { return (!x.admin || env.admin) && (!x.title || !env.readOnly); }

        function problem(x, call, change) {
            if (!x) return "there is no action \"" + call.action + "\"; look it up with settings_docs";
            if (x.admin && !env.admin) return x.id + " is only for administrators";
            if (change && !x.title) return x.id + " only reads; use settings_read";
            if (!change && x.title) return env.readOnly ? "settings cannot be changed in a private chat" : x.id + " changes something; use settings_change";
            var a = argsOf(call), known = Object.keys(x.args || {}), i;
            for (i = 0; i < known.length; i++) {
                if ((x.optional || []).indexOf(known[i]) < 0 && (a[known[i]] === undefined || a[known[i]] === "")) return "the argument \"" + known[i] + "\" is missing: " + x.args[known[i]];
            }
            // what the user is asked about has to be what happens
            for (var k in a) if (known.indexOf(k) < 0) return "there is no argument \"" + k + "\"" + (known.length ? ", only " + known.join(", ") : "");
            return x.check ? x.check(a) : "";
        }

        function answer(o) {
            var r = env.request(o);
            if (!r || r.error) throw new Error(r && r.error ? r.error : "the browser did not answer");
            var v = r.text === undefined ? "" : r.text, text = String(v).trim();
            if (/^[\[{"]|^(true|false|null|-?\d+(\.\d+)?)$/.test(text)) { try { v = JSON.parse(text); } catch (e) { v = r.text; } }
            if (v && typeof v === "object" && !Array.isArray(v) && typeof v.error === "string") throw new Error(v.error);
            return v;
        }

        var net = {
            request: answer,
            get: function (path, query) { return answer({method: "GET", path: path, query: query || {}}); },
            post: function (path, form) { return answer({method: "POST", path: path, form: form || {}}); }
        };

        function listPages() {
            if (!pages) {
                pages = [];
                net.get("system/setting/list", {tree: "true"}).forEach(function (g) {
                    (g.Modules || g.modules || []).forEach(function (m) { pages.push({group: m.Group, name: m.Name}); });
                });
            }
            return pages;
        }

        function line(x) {
            return "- " + x.id + (x.title ? " [change]" : "") + ": " + x.desc + Object.keys(x.args || {}).map(function (k) {
                return "\n    " + k + ((x.optional || []).indexOf(k) >= 0 ? " (optional)" : "") + ": " + x.args[k];
            }).join("");
        }

        function docs(area) {
            var mine = ACTIONS.filter(usable), out = [], others = [], key = String(area || "").toLowerCase();
            Object.keys(AREAS).forEach(function (k) { if (AREAS[k].toLowerCase() === key) key = k; });
            // an action was asked for
            if (key && !AREAS[key]) key = (find(key) || {}).area || "";
            Object.keys(AREAS).forEach(function (k) {
                var here = mine.filter(function (x) { return x.area === k; });
                if (!here.length) return;
                if (k === key) out.push(AREAS[k] + ". Read with settings_read, actions with [change] with settings_change.\n" + here.map(line).join("\n"));
                else others.push("- " + k + ": " + here.map(function (x) { return x.id + (x.title ? "*" : ""); }).join(", "));
            });
            // models often open one area at once, so each answer names the rest
            if (key) return (out[0] || "This user can do nothing there.") + "\n\nOther areas, * changes something:\n" + others.join("\n");
            return (area ? "There is no area \"" + area + "\".\n" : "") + "Areas and their actions, * changes something. Call settings_docs with the area to see the arguments.\n" + others.join("\n") +
                "\n\nPages for settings_open: " + listPages().map(function (p) { return p.name; }).join(", ");
        }

        function show(v) {
            var t = typeof v === "string" ? v : JSON.stringify(v, null, 1);
            return t.length > MAX_TEXT ? t.substring(0, MAX_TEXT) + "\n[cut short, " + (t.length - MAX_TEXT) + " more characters]" : t || "[empty]";
        }

        function act(call, change) {
            var x = find(call.action), wrong = problem(x, call, change);
            if (wrong) throw new Error(wrong);
            return {text: show(x.run(argsOf(call), net))};
        }

        var run = {
            settings_docs: function (a) { return {text: docs(a.area)}; },
            settings_read: function (a) { return act(a, false); },
            settings_change: function (a) { return act(a, true); },
            settings_open: function (a) {
                var want = String(a.page || "").toLowerCase(), found = listPages().filter(function (p) { return p.name.toLowerCase() === want; })[0];
                if (!found) throw new Error("there is no page \"" + a.page + "\". Pages: " + listPages().map(function (p) { return p.name; }).join(", "));
                return {text: "The user sees a button that opens the page " + found.name, extra: {page: found}};
            }
        };

        return {
            definitions: definitions,
            has: function (name) { return definitions.some(function (d) { return d["function"].name === name; }); },
            check: function (name, args) { return name === "settings_change" ? problem(find(args.action), args, true) : ""; },
            call: function (name, args) {
                try {
                    var r = run[name](args);
                    return {text: r.text, ok: true, extra: r.extra || null};
                } catch (e) {
                    if (e && e.agentStop) throw e;
                    return {text: "Error: " + (e && e.message || e), ok: false, extra: null};
                }
            }
        };
    }

    return {
        create: create, areas: AREAS, actions: ACTIONS, argsOf: argsOf,
        title: function (id) { return (find(id) || {}).title || ""; },
        area: function (id) { return AREAS[(find(id) || {}).area] || ""; },
        // Has the user to be asked, whatever the mode is?
        always: function (id) { var x = find(id); return !x || !!x.ask; }
    };
})();
