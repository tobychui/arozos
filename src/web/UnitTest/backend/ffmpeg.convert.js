/*
    ffmpeg.convert.js
    Converting a sound file with ffmpeg
    @needs ffmpeg
*/
includes("../lib/unittest.js");

unittest(function (t) {
    t.needLib("ffmpeg", "ffmpeg is not installed on this server");

    //Half a second of silence: 8000 samples a second, 8 bits, one channel
    function le(n, bytes) {
        var hex = "";
        for (var i = 0; i < bytes; i++) {
            hex += ("0" + (n % 256).toString(16)).slice(-2);
            n = Math.floor(n / 256);
        }
        return hex;
    }
    var samples = 4000;
    var wav = t.path("silence.wav");
    filelib.writeBinaryFile(wav, "52494646" + le(36 + samples, 4) + "57415645" + "666d7420" + le(16, 4) +
        le(1, 2) + le(1, 2) + le(8000, 4) + le(8000, 4) + le(1, 2) + le(8, 2) +
        "64617461" + le(samples, 4) + new Array(samples + 1).join("80"), "hex");

    var mp3 = t.path("silence.mp3");
    t.ok("convert()", ffmpeg.convert(wav, mp3));
    t.ok("The new file has content", filelib.filesize(mp3) > 0);
    t.log("WAV " + filelib.filesize(wav) + " bytes, MP3 " + filelib.filesize(mp3) + " bytes");
});
