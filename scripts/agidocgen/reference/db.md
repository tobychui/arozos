---
title: DB
section: db
order: 20
---

## `newDBTableIfNotExists(tableName)`
```javascript
newDBTableIfNotExists("my_table");
```

## `DBTableExists(tableName)`
```javascript
if (DBTableExists("my_table")) sendOK();
```

## `writeDBItem(tableName, key, value)`
```javascript
writeDBItem("my_table", "theme", "dark");
```

## `readDBItem(tableName, key)`
```javascript
var v = readDBItem("my_table", "theme");
```

## `listDBTable(tableName)`
Returns key-value object.

```javascript
var kv = listDBTable("my_table");
sendJSONResp(kv);
```

## `deleteDBItem(tableName, key)`
```javascript
deleteDBItem("my_table", "theme");
```

## `dropDBTable(tableName)`
```javascript
dropDBTable("my_table");
```
