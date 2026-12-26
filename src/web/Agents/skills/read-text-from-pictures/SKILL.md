---
name: Read text from pictures
description: Read the text in photos, scans and screenshots (OCR), such as receipts, signs or letters.
---
Run read.agi with skill_run. The server reads the pictures itself; they are not sent anywhere.

args:
- input: a picture or a list of up to 20, with whole paths
- languages: codes joined with +, most important first: `eng`, `chi_tra` (Traditional Chinese), `jpn`, `deu`, and others an administrator added. Default `eng`. Every extra language makes it slower and less sure, so give only what is on the picture.
- output: a .txt file to write the text to; without it the text is only in the result

Good to know:
- A picture takes a few seconds. The result says how sure the reading is: below 60 is guesswork, so say so.
- Correct obvious misreadings when you summarise (0 and O, 1 and l), but quote numbers and amounts as they were read, and tell the user to check them.
- For a PDF that holds real text, use convert_document to txt instead.
