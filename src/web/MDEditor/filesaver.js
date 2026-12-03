/*
    FileSaver.js
    Author: tobychui

    This file save the notebook files to server side
    Required POST paramters:

    filepath
    content
*/


function error(message){
    sendJSONResp(JSON.stringify({
        "error": message
    }));
}


function main(){
    //Require libraries
    if (!requirelib("filelib")){
        error("Unable to request filelib");
        return
    }

    //Write to the file
    try {
        filelib.writeFile(filepath, content);
    } catch (e){
        error("Unable to save file: " + e.message);
        return
    }
    sendResp("OK");
}

main();