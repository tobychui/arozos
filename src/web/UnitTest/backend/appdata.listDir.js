/*
    appdata.listDir.js

    This script test the appdata list dir function.
*/

//Require the appdata library
var succ = requirelib("appdata");

function main(){
    //List all files within the UnitTest backend example library
    //listDir throws an AppdataError when the folder cannot be listed
    try {
        var backendExamples = appdata.listDir("UnitTest/backend/");
        sendJSONResp(backendExamples);
    } catch (e) {
        sendJSONResp(JSON.stringify({
            error: "Unable to list backend example library: " + e.message
        }));
    }
}

if (!succ){
    //Library include failed.
    sendResp("Include Appdata lib failed. Is your ArozOS version too old?")
}else{
    //Library include succeed. Start reading from webroot
    main();
}
