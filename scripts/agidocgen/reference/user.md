---
title: User
section: user
order: 30
---

## `pathCanWrite(vpath)`
```javascript
if (pathCanWrite("user:/Documents")) sendOK();
```

## `getUserPermissionGroup()`
Returns JSON string.

```javascript
var group = JSON.parse(getUserPermissionGroup());
```

## `userIsAdmin()`
```javascript
if (!userIsAdmin()) sendResp("admin only");
```

## `userExists(username)` (admin only)
```javascript
if (userExists("alice")) echo("exists");
```

## `createUser(username, password, defaultGroup)` (admin only)
```javascript
createUser("alice", "StrongPass", "default");
createUser("bob", "StrongPass");   // the group new accounts get by default (since 4.3)
```

## `removeUser(username)` (admin only)
```javascript
removeUser("alice");
```

## `changeUserPassword(username, newPassword, oldPassword)`
Changes a password and returns `true`. Your own password needs the current one
as `oldPassword` (even for an administrator; wrong guesses are slowed down like
failed logins); an administrator sets anyone else's without it. Other users get
`PermissionDenied` for someone else's account; a wrong current password, an
unknown user or an empty new password throw `AGIError`. In a cluster the change
also reaches the identity origin.

```javascript
changeUserPassword(USERNAME, "NewPass", "OldPass");
if (userIsAdmin()) changeUserPassword("alice", "Temp1234");
```

## `editUser(...)`
Currently stubbed and always returns false.
