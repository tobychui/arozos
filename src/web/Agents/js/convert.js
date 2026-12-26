/*
    Agents: documents in other formats (the tool convert_document)

    convertDocument({app, path, output}) returns {promise, stop()}; the
    promise gives {notes: [what the format could not hold]} or {error}.

    The apps of the Office suite open the file in a frame nobody sees and
    write it in the other format; see "a job for another page" in
    Office/common/office.js. The frame has a real size and is only moved out
    of sight, since a hidden one has no layout to make pages from.
*/

function convertDocument(request) {
    var MINUTES = 5, frame = null, timer = 0, finish;
    var promise = new Promise(function (resolve) {
        finish = function (result) {
            if (!frame) return;
            clearTimeout(timer);
            frame.remove();
            frame = null;
            resolve(result);
        };
        frame = el("iframe.converter", {"aria-hidden": "true", tabindex: "-1"});
        frame.onload = function () {
            var app = null;
            try { app = frame.contentWindow.OfficeApp; } catch (e) { /* the sign-in page of another site */ }
            if (!app || !app.convertTo) { finish({error: "the Office apps are not available to this user on this server"}); return; }
            app.convertTo(request.output, function (notes) { finish({notes: notes}); }, function (message) { finish({error: String(message || "the document could not be converted")}); });
        };
        frame.src = "../Office/" + request.app + "/index.html?job=convert#" +
            encodeURIComponent(JSON.stringify([{filepath: request.path, filename: request.path.split("/").pop()}]));
        document.body.appendChild(frame);
        timer = setTimeout(function () {
            finish({error: "it took longer than " + MINUTES + " minutes. It is slower while the Agents window is hidden behind another tab."});
        }, MINUTES * 60000);
    });
    return {promise: promise, stop: function () { finish({error: "stopped"}); }};
}
