/*
    Agents: translations

    T("English text", ...) gives the text in the user's language. The English
    text is the key in locale/agents.json; %1, %2 ... stand for the values. A
    text without a translation stays English, so messages of the server can go
    through T() as well.
*/

function T(text) {
    var values = arguments, s = typeof applocale === "undefined" ? String(text) : String(applocale.getString(text, text));
    return values.length < 2 ? s : s.replace(/%(\d)/g, function (all, n) { return n < values.length ? values[n] : all; });
}

function loadLanguage(done) {
    if (typeof applocale === "undefined") { done(); return; }
    // browsers may name only the language
    var lang = applocale.lang, near = /^ja/.test(lang) ? "ja-jp" : /^ko/.test(lang) ? "ko-kr" : /^zh-(hant-)?(hk|mo)/.test(lang) ? "zh-hk" :
        /^zh-(hant|tw)/.test(lang) ? "zh-tw" : /^zh/.test(lang) ? "zh-cn" : "en-us";
    applocale.lang = near;
    applocale.init("locale/agents.json", function () { document.documentElement.lang = near === "en-us" ? "en" : near; done(); }, done);
}
