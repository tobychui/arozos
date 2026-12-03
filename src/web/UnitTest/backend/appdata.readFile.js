/*
    appdata.readFile.js

    This script test the appdata read file function.
    This should be able to read file 
*/

//Require the appdata library
var succ = requirelib("appdata");

function main(){
    //Get a file from the UnitTest WebApp. This path is relative from the web root
    //readFile throws an AppdataError when the file cannot be read
    try {
        var webAppDataFileContent = appdata.readFile("UnitTest/appdata.txt");
        sendResp(webAppDataFileContent);
    } catch (e) {
        sendJSONResp(JSON.stringify({
            error: "Unable to get appdata from app folder: " + e.message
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
