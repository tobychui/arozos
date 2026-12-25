/*
    user.account.js
    Creating and removing a user account
    @needs admin
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needAdmin();
    var name = t.account();
    unittestRemoveAccount(name);

    //Nobody knows this password, and the account only lives for this test
    var password = "";
    while (password.length < 32) {
        password += Math.floor(Math.random() * 1000000);
    }
    t.equal("The account does not exist yet", userExists(name), false);
    t.ok("createUser()", createUser(name, password));
    t.ok("The account exists", userExists(name));
    t.throws("The same name cannot be used twice", function () {
        createUser(name, password);
    }, "AGIError");
    t.ok("removeUser()", removeUser(name));
    t.equal("The account is gone", userExists(name), false);
});
