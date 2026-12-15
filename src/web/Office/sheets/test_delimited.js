/*
    ArozOS Office Sheets - delimited text unit tests (sheets/delimited.js)
    Run with: node test_delimited.js   (exits 1 on failure)
*/
var D = require("./delimited.js");

var failures = 0, passes = 0;
function eq(name, got, want) {
    var g = JSON.stringify(got), w = JSON.stringify(want);
    if (g === w) { passes++; return; }
    failures++;
    console.log("FAIL " + name + "\n  got:  " + g + "\n  want: " + w);
}

/* ---- parse ---- */
[
    ["plain", "a,b\n1,2", ",", [["a", "b"], ["1", "2"]]],
    ["CRLF, BOM, last newline", "﻿a,b\r\n1,2\r\n", ",", [["a", "b"], ["1", "2"]]],
    ["quoted delimiter, newline, quotes", '"a,b","c\nd","e""f"', ",", [["a,b", "c\nd", 'e"f']]],
    ["tabs, commas stay in the cell", '"2"\t"1uF"\t"C1,C2"', "\t", [["2", "1uF", "C1,C2"]]],
    ["empty cells", "a\t\tb\t", "\t", [["a", "", "b", ""]]]
].forEach(function (t) { eq("parse: " + t[0], D.parse(t[1], t[2]), t[3]); });

/* ---- looksTabbed ---- */
// an EasyEDA BOM export: plain header, quoted rows, commas in Designator
var BOM = [
    "ID\tName\tDesignator\tFootprint\tQuantity",
    '"1"\t"PZ2.54"\t"100K_NTC"\t"HDR-TH"\t"1"',
    '"2"\t"1uF"\t"C1,C2"\t"C0805"\t"2"',
    '"11"\t"1k"\t"R1,R2,R3,R4,R5,R6,R7"\t"R0805"\t"7"'
].join("\n");
var longTsv = "name\tnote\n" + new Array(9000).join("row\t\"one, two\"\n");
var longCsv = "name,note\n" + new Array(9000).join("row,\"one\ttwo\"\n");
[
    ["EasyEDA BOM", BOM, true],
    ["EasyEDA BOM, CRLF and BOM", "﻿" + BOM.replace(/\n/g, "\r\n") + "\r\n", true],
    ["decimal commas in every row", "x\ty\n1,5\t2,5\n3,5\t4,5\n5,5\t6,5\n7,5\t8,5\n9,5\t1,5", true],
    ["a title row above the table", "Report\n\na\tb\n1\t2\n3\t4\n5\t6\n7\t8", true],
    ["one row", "a\tb\tc", true],
    ["longer than the sample", longTsv, true],
    ["comma separated", "a,b\n1,2\n3,4", false],
    ["comma separated, tabs inside quotes", 'a,b\n1,"x\ty"\n2,"x\ty"', false],
    ["comma separated, a tab in every row", "a,b,c\n1,2\t,3\n4,5\t,6\n7,8\t,9\n1,2\t,3\n4,5\t,6", false],
    ["comma separated, longer than the sample", longCsv, false],
    ["semicolon separated", "a;b\n1;2", false],
    ["one stray tab", "a\n1\n2\t\n3\n4", false],
    ["one column", "a\nb\nc", false],
    ["empty", "", false]
].forEach(function (t) { eq("looksTabbed: " + t[0], D.looksTabbed(t[1]), t[2]); });

console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);
