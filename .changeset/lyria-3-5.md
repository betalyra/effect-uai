---
"@effect-uai/google": patch
---

`LyriaGenerator` supports `lyria-3.5`, Google's full-song model (a couple of minutes, length set in the prompt), and lists it in `LyriaModel`. MP3 requests no longer send a `responseFormat` (MP3 is the default), and WAV is requested as `AUDIO_WAV`, the spelling the API documents.
