//Require paramter: memo (JSON string)

newDBTableIfNotExists("Memo");
var succ = false;
try {
    succ = writeDBItem("Memo",USERNAME + "/" + Date.now(),memo);
} catch (e) {
    succ = false;
}
if (succ == false){
    sendJSONResp(JSON.stringify({"error":"Write to database failed"}));
}else{
    sendJSONResp(JSON.stringify("OK"));
}
