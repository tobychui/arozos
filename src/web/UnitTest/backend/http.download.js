/*
    http.download Download the given file to the given path
*/

requirelib("http")

//Download the file
//Usage: URL, save directory, filename (optional)
try {
    http.download("https://filesamples.com/samples/audio/mp3/Symphony%20No.6%20(1st%20movement).mp3", "user:/Desktop", "My Music.mp3");
    sendResp("OK");
} catch (e) {
    //HTTPError on a network failure, PermissionDenied for a folder you cannot write
    sendJSONResp(JSON.stringify({
        error: "Download failed: " + e.message
    }));
}