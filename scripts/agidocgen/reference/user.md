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
```

## `removeUser(username)` (admin only)
```javascript
removeUser("alice");
```

## `editUser(...)`
Currently stubbed and always returns false.
