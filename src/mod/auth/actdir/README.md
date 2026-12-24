# ArozAD

ArozAD lets several ArozOS servers, NAS boxes and apps use the accounts of one
ArozOS server. That server answers LDAP; another ArozOS joins it with a code.
It is not a Microsoft Active Directory: Windows PCs cannot join it as a domain
(why: [`PROPOSAL.md`](PROPOSAL.md), section 5).

The page is System Settings > Security & Auth > ArozAD
(`web/SystemAO/advance/actdir.html`), off until an administrator turns it on.
The package, its endpoints and its files are called `actdir`; ArozAD is the name
people see, kept in one place (`ProductName` and the lines below it).

## Parts

| File | What |
|---|---|
| `actdir.go` | `Manager`: settings, start and stop, what the rest of ArozOS calls |
| `directory.go` | What the directory holds, who may read what, password checks |
| `services.go` | Service accounts of joined servers and apps |
| `ids.go` | User and group numbers (from 70000) and UUIDs, never given out twice |
| `certificate.go` | Own certificate authority and the server's certificate |
| `throttle.go` | Waiting time after wrong passwords |
| `joincode.go` | The code another ArozOS joins with |
| `client.go` | Connection of a joined server to its directory |
| `member.go` | Joined server: sign-in, comparing accounts, held names, leaving |
| `web.go` | Requests of the settings page |
| `ldapserver/` | The LDAP protocol. Knows nothing about ArozOS |

`src/actdir.go` connects this to the accounts, groups and drives, and sets
the hooks of `mod/auth` (`DirectoryAuth`, `DirectoryPassword`,
`ManagedByDirectory`, `OnUserRemoved`).

State: table `actdir` in the system database; `system/actdir/` holds the
certificate authority, the certificate and the key that seals passwords.
**Without `authority.pem` every joined server has to join again**, so a new
one is never made quietly while an old one exists but cannot be read.

## The directory server

```
dc=home,dc=arozad
  ou=people    uid=alice      inetOrgPerson, posixAccount: mail, memberOf, uidNumber, entryUUID
  ou=groups    cn=family      groupOfNames, posixGroup: member, memberUid, gidNumber
  ou=services  cn=nextcloud   service accounts, each sees only itself
```

- **Reading:** service accounts and administrators read everything, other
  people themselves and their groups (without the other members), and nobody
  reads without signing in. No answer holds a password or a hash.
- **Changing:** only the password, by its owner, with the old one.
- **Encryption:** LDAPS on 636, StartTLS on 389. A password on an unencrypted
  connection is refused, except from this computer or when an administrator
  allows it.
- **Guessing** is slowed down per name and address, and the IP lists and the
  connection log of the login page apply. A joined server is exempt for the
  people it signs in, because it slows guessing down itself.
- **Names:** LDAP ignores case, ArozOS does not. Of `Bob` and `bob`, only the
  one published first is offered; the page lists the other.
- The list of accounts is up to 2 seconds old, passwords are always checked
  against the live account.

## A joined server

- **Who decides:** an account made on the joined server itself always wins.
  Every other name is asked at the directory, on every way to sign in that
  uses the login password (login page, WebDAV, FTP, SFTP, tokens). The account
  is made at the first sign-in.
- **Groups:** an administrator picks a local group for each group of the
  directory, and one for everybody else (or nobody). Groups with
  administrator rights can only be picked after switching that on.
- **Every 10 minutes** the accounts are compared: groups follow the
  directory, and people who left it, or lost their groups, are removed here.
- **Directory away:** the last password that worked keeps working. Nobody new
  can sign in, and no password can be changed.
- **Removed on the directory server** (the server itself, not a person):
  people of the directory cannot sign in until it leaves or joins again.
- **Held names:** when somebody leaves the directory their files stay, so the
  name is held. If the directory later has a new person of that name (another
  UUID), they are refused until an administrator releases the name. The same
  goes for a name whose earlier local account left files.
- **Adopt** ("Use the directory account") hands an existing local account to
  the person of the same name. Administrators cannot be handed over, so that
  somebody can always sign in.
- **Leaving** keeps the accounts, with their last password, or removes them.
- A joined server cannot offer a directory, and a server whose accounts come
  from another member of its cluster cannot join; two servers could otherwise
  ask each other forever.

Passwords that are set apart from the login password (SMB, Sync Server) stay
those of the joined server. They end with the account, so up to 10 minutes
after somebody left the directory.

## Join codes

`AROZAD1-` and base64url JSON: directory name, addresses, fingerprint of the
certificate authority, name and password of a new service account. The server
is only accepted when its certificate comes from that authority, whatever
the address. The password is replaced while joining, so a code works once; an
unused one ends after 24 hours.

## Rules for changes

- `ldapserver` reads bytes of anybody on the network. Every new parser needs
  a limit and cases in `parse_test.go`; run the tests with `GOARCH=386`, too.
- Nothing may be answered before StartTLS that was sent after it.
- Every error an administrator can see is a `problem(key, text)` and needs
  its translation in `system/locale/system_settings/actdir.json`
  (`TestEveryTextIsTranslated`). People who are not administrators get no
  addresses or network errors (`forPeople`).
- Change the password or groups of an account through `mod/auth`, which
  refuses it for accounts that belong to a directory.

## Setting up an app

Add it under "Servers and apps with access", which shows a bind DN and a
password once, and copy the values of "Settings for apps and devices". The app
has to trust the certificate from the same page. Apps that ask for one filter
for signing in usually want `(&(objectClass=inetOrgPerson)(uid=%s))`, with
their own placeholder for the name.

Tried so far: another ArozOS, Windows' LDAP library (LDAPS, StartTLS, paging,
ADSI), curl and go-ldap. **Not tried:** Synology, Nextcloud, Linux sign-in
with SSSD, macOS.
