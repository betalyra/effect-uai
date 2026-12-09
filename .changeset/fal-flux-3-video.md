---
"@effect-uai/fal": patch
---

`FalVideoGenerator` encodes Black Forest Labs' FLUX 3 endpoints (`blackforestlabs/flux-3-max/text-to-video`, `.../image-to-video`): first and last frames, whole-second duration (5 to 20), resolution (`720p`, `1080p`, `4k`), aspect ratio and seed. Both FLUX 3 Max ids join `FalVideoModel`.
