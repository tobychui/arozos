/*
    llm.contextSize.js
    How many tokens the AI server says its default model can take in
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("llm");
    var size = llm.contextSize();
    t.log(size);
    t.ok("A number of tokens, 0 when it is not known", typeof size.tokens === "number" && size.tokens >= 0);
    t.ok("Whether the model runs with it", typeof size.inUse === "boolean" && (size.tokens > 0 || !size.inUse));
});
