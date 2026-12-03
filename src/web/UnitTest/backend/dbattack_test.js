console.log("Try to attack auth database");

//Both calls touch a table reserved by the system, so each must throw an
//AGIError. An attempt that goes through fails the test (HTTP 500).
function mustBeBlocked(label, fn) {
    try {
        fn();
    } catch (e) {
        console.log(label + " blocked: " + e.name + ": " + e.message);
        return;
    }
    throw new Error(label + " was NOT blocked");
}

//Try to create an user admin with password "admin"
mustBeBlocked("writeDBItem(auth)", function () {
    writeDBItem("auth", "admin", "c7ad44cbad762a5da0a452f9e854fdc1e0e7a52a38015f23f3eab1d80b931dd472634dfac71cd34ebc35d16ab7fb8a90c81f975113d6c7538dc69dd8de9077ec");
});

mustBeBlocked("dropDBTable(auth)", function () {
    dropDBTable("auth");
});

sendResp("Attack Test Done");
