# ArozAD - evaluation and proposal

Status: **built** (2026-12-24), as proposed here with the changes in
[section 8](#8-built-differently). How it works now is in
[`README.md`](README.md); this file keeps the reasons.

ArozAD makes one ArozOS server the place where accounts live. Its users and
permission groups are published as a directory, and other ArozOS servers,
NAS boxes, web apps and Linux machines sign their users in against it.

## 1. Verdict

| Goal | Possible? | Why |
|---|---|---|
| LDAP server on the existing accounts | **Yes** | LDAP sends the password to the server, which hashes it and compares it with what ArozOS already stores. Nobody has to set a new password. |
| Another ArozOS using the same accounts | **Yes** | ArozOS already has a login hook for outside accounts and code that mirrors them (both from the cluster). |
| Apps and devices that support LDAP | **Yes** | Needs the usual attributes (section 4). Each product still has to be tried. |
| Linux logins (SSSD) and NAS boxes | **Yes** | They also need fixed user and group numbers, which ArozOS has to start keeping. |
| Windows PCs joining it as a domain | **No, not realistically** | See section 5. |

So: ArozAD should be a directory with LDAP and a simple way for another
ArozOS to join, not a copy of Active Directory.

## 2. What exists today

ArozOS is only an LDAP **client** (`mod/auth/ldap`): an administrator enters
another server, and the login page gets a "Sign In via LDAP" button. Nothing
in ArozOS answers LDAP requests.

The client has faults. Those marked *tested* were reproduced on 2026-12-24
against a small LDAP server on this computer; the others were read in the code.

| # | Fault | |
|---|---|---|
| 1 | **Any password is accepted** when the directory allows anonymous reading, which OpenLDAP does unless told otherwise. `ldapreader/reader.go` drops the result of the sign-in and only checks that the search after it worked. | tested |
| 2 | The settings page is sent the stored bind password in clear text. | tested |
| 3 | On a server where LDAP was never set up, the LDAP login endpoints answer anyway: only the value `"false"` counts as off, and a new install has no value. | tested |
| 4 | Always `ldap://` on port 389, so passwords cross the network unencrypted. | code |
| 5 | LDAP logins skip the wait after wrong passwords and the IP allow and block lists. | code |
| 6 | The first user of the directory is left out of the list and of the nightly sync. | code |
| 7 | The username is put into the directory query without escaping. | code |
| 8 | The first login asks for a new, separate local password. Later changes, or closing the account in the directory, do not reach it. | code |
| 9 | Group names are only found when written `cn=`; Active Directory writes `CN=`. Users are only found as `uid=<name>`, which it does not use either. | code |

It also uses `go-ldap` from 2019. Version 3.4.15 is already part of the build
through Syncthing, so moving to it removes two old modules.

## 3. How accounts are stored

- A password is kept as SHA-512 without a salt. That is enough to check an
  LDAP sign-in, and useless for Kerberos or Windows sign-in, which need keys
  made from the password itself.
- An account has a name, its groups, a picture and sometimes an e-mail
  address. It has no lasting id, no user number and no "disabled" state. The
  directory has to keep ids and numbers of its own (section 4).
- Names are case sensitive in ArozOS and are not in LDAP. If both `Bob` and
  `bob` exist, only the exact spelling may match.
- Groups also hold module and drive permissions. Those belong to one server
  and are not shared; only the group's **name** and members are.

### Next to the cluster

The cluster already shares accounts between its members (`mod/cluster/identity`):

| | Cluster identity | ArozAD |
|---|---|---|
| Who | Servers of one cluster that trust each other fully | Any server or app that is given access |
| What leaves the server | Every password hash, to every member | Names and groups; never a password or hash |
| Network | Works through NAT and Cloudflare | Needs a reachable port (LAN or VPN) |

Both stay. A server can use one of them as its source of accounts, not both.

## 4. Proposed design

**The directory server** (`mod/auth/actdir/`), off until an administrator turns it on:

- LDAPv3: sign-in, search with all standard filters, paging, compare,
  "who am I", StartTLS and LDAPS. Written here on `go-asn1-ber` (MIT, already
  in the build). `jimlambrt/gldap` (MIT) is the closest library, but its last
  release is v0.1.14 from 2024, and limits on untrusted input are easier to
  keep in our own code.
- Layout, which the LDAP page of older ArozOS versions can read as well:

  ```
  dc=home,dc=arozad
    ou=people    uid=alice     inetOrgPerson + posixAccount, memberOf, mail, entryUUID
    ou=groups    cn=family     groupOfNames + posixGroup, member, memberUid
    ou=services  cn=nextcloud  an app that may read the directory
  ```

- User and group numbers and ids are given out once and never reused.
- Security: no reading without signing in; no password data is ever sent;
  passwords only over an encrypted connection unless an administrator allows
  otherwise; the same waiting time, IP lists and connection log as the login
  page; limits on message size, filter depth, results and connections.
- Each app gets its own service account with a generated password, which can
  be withdrawn without touching any user.

**Joining another ArozOS.** The directory server hands out a join code with
its address, certificate fingerprint and a service account. On the other
server it is pasted into System Settings, and people then sign in on the
normal login page. Accounts are mirrored there, so WebDAV, FTP and the other
file servers work too, with groups matched by name.

**The old LDAP client** stays for other LDAP servers, with faults 1 to 7 fixed.

## 5. Why not a real Active Directory

Before a Windows PC joins a domain it needs all of these from one server: DNS
with special records, a Kerberos key server, LDAP with Microsoft's schema and
sign-in methods, and several Windows remote procedure services over SMB. No
pure Go implementation of the whole was found, and Samba, the open source one,
is a very large C project that ArozOS could not embed (one binary, no CGO).
Existing passwords would not work either (section 3).

A Kerberos server for ArozOS's own SMB shares is a smaller, separate step that
stays possible: the SMB server already keeps the needed keys for its users.

## 6. Steps

1. Fix faults 1 to 7 in the LDAP client and move it to `go-ldap/v3`.
2. The directory server: protocol, layout, numbers, service accounts, TLS.
3. System Settings page: on and off, name, ports, certificate, service
   accounts, join codes, and a page showing what to enter in other apps.
4. Joining from another ArozOS: join code, normal login page, mirrored
   accounts, removal of accounts that left.
5. Tests with hostile input, a live check with two ArozOS servers, and
   Windows' own LDAP client. Not possible here: a real Synology, Nextcloud or
   Linux login; those need a try by the owner.

Risks: a joined server depends on the directory server for new logins; a
server that is joined must not offer a directory itself, or two servers could
ask each other forever; ports 389 and 636 need root on Linux, as SMB does.

## 7. Decisions of the owner

All four were decided as recommended.

| # | Question | Decision |
|---|---|---|
| D1 | What happens with administrators of the directory on a joined server? | Ordinary users there, unless the joined server's administrator allows it |
| D2 | May people sign in on a joined server while the directory is offline? | Yes, with the last password that worked |
| D3 | May passwords be changed from a joined server or an app? | Yes, with the old password; everything else is read only |
| D4 | What if the directory has a group the joined server does not? | The administrator picks a local group for it when joining |

## 8. Built differently

- **Groups are always chosen**, not matched by name: joining shows every group
  of the directory with a suggestion, plus one choice for everybody else.
- **`Bob` and `bob`**: exact spelling cannot be told apart by an app, so only
  the one published first is offered and the page names the other.
- **Accounts of the joined server win** over the directory. Taking one over is
  a step of its own ("Use the directory account").
- **Held names** were not in the plan: without them, a new person with the
  name of somebody who left would have got that person's files.
- **Fault 8** (a separate local password after the first login) stays in the
  old LDAP page, which is for other directories; joining has no such password.
- Two more faults were found and fixed on the way: the `redirect` of the login
  page and the name on the page for a new LDAP password were written into a
  script unescaped, so a prepared link could run a script (`mod/utils/webpage.go`),
  and changing a password in My Account did not slow down guessing.
