/*
    core.parameters.json.js
    A JSON request body becomes global variables and POST_data
    @request json
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.equal("foo", foo, "Hello");
    t.equal("bar", bar, "World");
    t.equal("POST_data holds the whole body", JSON.parse(POST_data).foo, "Hello");
});
