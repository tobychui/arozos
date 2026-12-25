/*
    notification.send.js
    Sending notifications. A run leaves one of low priority on your desktop
    @needs notification
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("notification");
    t.equal("PRIORITY_LOW", notification.PRIORITY_LOW, "low");
    t.equal("PRIORITY_MEDIUM", notification.PRIORITY_MEDIUM, "medium");
    t.equal("PRIORITY_HIGH", notification.PRIORITY_HIGH, "high");
    t.equal("send()", notification.send("Unit Tester", "This is a test, there is nothing to do", notification.PRIORITY_LOW), true);
    t.throws("A title is needed", function () {
        notification.send("", "No title");
    }, "NotificationError");
    t.throws("sendToUser() to nobody throws", function () {
        notification.sendToUser("__no_such_user_for_unit_test__", "Title", "Message", "low");
    }, "NotificationError");
});
