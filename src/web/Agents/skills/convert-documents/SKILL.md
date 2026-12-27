---
name: Convert documents
description: Turn Word, PowerPoint, Excel, OpenDocument, Markdown, HTML or text files into PDF or into each other, one file or a whole folder.
---
Use the tool convert_document, once per file. The Office apps of ArozOS do the work in the user's browser, so the result looks the way the document does there, with its pictures.

| From | To |
| --- | --- |
| docx, doc, odt, md, html, txt | pdf, docx, odt, md, html, txt |
| pptx, ppt, odp | pdf, pptx, odp |
| xlsx, xls, ods, csv, tsv | pdf, xlsx, ods, csv, tsv |
| pdf | docx, odt, md, html, txt |

1. Put the result beside the original with the same name and the new extension, unless the user wants it elsewhere.
2. For a folder, list the files first (`find "user:/Desktop/Reports" -name "*.docx"`) and say how many there are. Go on after a file that fails, and name the failed ones at the end.
3. If the output exists, ask before you set overwrite, or pick another name.
4. Text of your own to PDF: write it as Markdown with write_file, then convert that file. Say where both are.

Good to know:
- A PDF turned into a Word document is laid out again: the text and pictures are there, the page looks a little different. A scanned PDF holds pictures of text and gives no text.
- csv and tsv keep one sheet and only values. What a format could not hold is listed under "Left out" in the result; pass that on.
- A PDF of an Excel file shows the cells and charts of every sheet, each on pages of its own. The text is all of one size, without the cells' own fonts and borders.
- The Agents window has to stay open while it works. A long document can take a minute.
- PowerPoint animations and videos do not exist in a PDF.
