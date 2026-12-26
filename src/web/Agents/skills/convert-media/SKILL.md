---
name: Convert video and audio
description: Convert, shrink or resize video and audio with ffmpeg, take the sound out of a video, or make a GIF from it.
---
Run convert.agi with skill_run, once per file. It needs ffmpeg on the server and says so when there is none.

args:
- input: the file, with its whole path such as `user:/Video/trip.mov`
- output: the new file; its extension says the format
- height: for video, the new height in pixels: 144, 240, 360, 480, 576, 720, 1080, 1440 or 2160. Leave it out to keep the size.
- shrink: for video, 1 to 100. About 45 gives a good picture, 55 a small file, 65 and more looks poor. Leave it out for the usual quality.
- sampleRate: for audio, for example 44100
- overwrite: true to replace an existing output, only when the user wants that

Formats: video mp4, mkv, webm, mov, avi; audio mp3, m4a, aac, ogg, flac, wav, opus; gif.

Examples:
- A phone video for sharing: `{"input": "user:/Video/a.mov", "output": "user:/Video/a.mp4", "height": 720, "shrink": 50}`
- Only the sound: `{"input": "user:/Video/a.mp4", "output": "user:/Music/a.mp3"}`

Good to know:
- mp4 plays nearly everywhere. webm takes much longer to make.
- A GIF gets very large: use height 240 or 360, and only for clips of a few seconds.
- Converting takes as long as it takes; a film can need an hour on a small server. Tell the user before starting several long ones.
- Tell the user the old and the new size from the result. Do not delete the original unless asked.
