/*
  Syntax highlighting for the AGI docs and the playground editor.
  One pass over the text: everything the patterns do not match is escaped
  and kept as it is, so the output always has exactly the input's characters
  (the editor lays it under a transparent textarea).
*/
(function (root) {
  "use strict";

  function set(words) {
    var o = {};
    words.split(" ").forEach(function (w) { o[w] = true; });
    return o;
  }
  var KW = set("break case catch continue debugger default delete do else finally for function if in instanceof new return switch this throw try typeof var void while with let const class");
  var LIT = set("true false null undefined NaN Infinity");
  // Globals AGI injects into every script.
  var GLOB = set("USERNAME USERICON USERQUOTA_TOTAL USERQUOTA_USED USER_VROOTS USER_MODULES BUILD_VERSION INTERNAL_VERSION LOADED_MODULES LOADED_STORAGES __FILE__ HTTP_RESP HTTP_HEADER EXECUTION_ID PARENT_DETACHED PARENT_PAYLOAD POST_data REQ_METHOD");

  var JS_RE = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\[\s\S])*`?)|(\b0[xX][0-9a-fA-F]+\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_$][\w$]*)(?=(\s*\())?/g;

  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function span(cls, text) {
    return '<span class="hl-' + cls + '">' + esc(text) + "</span>";
  }

  function js(src) {
    var out = "", last = 0, m;
    JS_RE.lastIndex = 0;
    while ((m = JS_RE.exec(src)) !== null) {
      if (m[0] === "") { JS_RE.lastIndex++; continue; }
      out += esc(src.slice(last, m.index));
      if (m[1]) out += span("com", m[1]);
      else if (m[2]) out += span("str", m[2]);
      else if (m[3]) out += span("num", m[3]);
      else {
        var w = m[4];
        var prev = src.charAt(m.index - 1);
        if (KW[w] && prev !== ".") out += span("kw", w);
        else if (LIT[w] && prev !== ".") out += span("lit", w);
        else if (GLOB[w] && prev !== ".") out += span("glob", w);
        else if (m[5] !== undefined) out += span("fn", w);
        else out += esc(w);
      }
      last = JS_RE.lastIndex;
    }
    return out + esc(src.slice(last));
  }

  var TAG_RE = /(<!--[\s\S]*?(?:-->|$))|(<\/?)([A-Za-z][\w-]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)(\s*\/?>)?/g;
  var ATTR_RE = /(\s+)([^\s=>\/]+)(?:(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+))?/g;

  function html(src) {
    var out = "", last = 0, m;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(src)) !== null) {
      if (m[0] === "") { TAG_RE.lastIndex++; continue; }
      out += esc(src.slice(last, m.index));
      if (m[1]) {
        out += span("com", m[1]);
      } else {
        out += esc(m[2]) + span("tag", m[3]);
        out += (m[4] || "").replace(ATTR_RE, function (_, sp, name, eq, val) {
          return sp + span("attr", name) + (eq ? esc(eq) + span("str", val) : "");
        });
        out += esc(m[5] || "");
      }
      last = TAG_RE.lastIndex;
      // Script bodies are JavaScript.
      if (m[3] && m[3].toLowerCase() === "script" && m[2] === "<" && m[5]) {
        var end = src.toLowerCase().indexOf("</script", last);
        if (end < 0) end = src.length;
        out += js(src.slice(last, end));
        last = end;
        TAG_RE.lastIndex = end;
      }
    }
    return out + esc(src.slice(last));
  }

  function json(src) {
    // JSON is a subset of what the JavaScript pass understands.
    return js(src);
  }

  function highlight(src, lang) {
    lang = (lang || "").toLowerCase();
    if (lang === "html" || lang === "xml") return html(src);
    if (lang === "json") return json(src);
    if (lang === "text" || lang === "plain" || lang === "") return esc(src);
    return js(src);
  }

  root.AGIHL = { js: js, html: html, json: json, highlight: highlight, escape: esc };
})(window);
