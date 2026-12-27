---
name: Weather
description: The weather now and the forecast for any place, by day or hour, with rain, wind, sunrise and air quality.
---
Run forecast.agi with skill_run. It asks Open-Meteo, which is free and needs no key.

args:
- place: a town, best by its English name, such as `Taipei` or `Munich`. A region or country behind a comma picks between places of the same name: `Springfield, Illinois`. Or give latitude and longitude instead.
- days: how many days to list, today included, 1 to 16. Default 3
- hours: how many hours to list from now on, up to 72. Default 0; use it for "this afternoon" or "when does the rain stop"
- units: `metric` (default) or `imperial`
- air: `true` adds the air quality
- language: a two letter code for the place names, such as `zh` or `ja`. Default `en`

Good to know:
- Open-Meteo sees the place that is asked for, so send a town, never the user's address.
- If the user names no place, use the one you remember for them; otherwise ask, and offer to remember it.
- All times are local to the place. The first line of the result says which place was found; when others share the name they are listed, so check that it is the one the user means.
- Answer the question first ("Yes, take an umbrella: rain from 15:00"), then the numbers that matter, not the whole table. More than a week ahead is only a trend, so say so.
- Mention Open-Meteo as the source.
