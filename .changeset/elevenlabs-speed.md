---
"@effect-uai/elevenlabs": patch
---

Fix: the common `speed` on a synthesize request reaches ElevenLabs as `voice_settings.speed`. It used to be dropped silently. An explicit `voiceSettings.speed` still wins.
