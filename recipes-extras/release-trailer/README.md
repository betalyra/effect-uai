---
title: Release trailer
description: Point it at a release's notes and get a narrated trailer back. An agent researches the release in the repo, animates scenes in a browser and checks its own frames, then cuts them to music.
source: recipes-extras/release-trailer
icon: PiFilmSlate
---

Every release deserves a trailer, and nobody has time to cut one. This
recipe reads the release notes, finds the real API and the real code in
the repo, and writes, voices, animates and cuts a 45 to 60 second trailer
that ends on "This video was made with effect-uai". Nothing in it is tied
to one release: run it again next time with the new notes.

An extras recipe because it films pages in headless Chromium, decodes with
FFmpeg (`node-av`, prebuilt bindings) and encodes with `mediabunny`.

## Run it

From the repo root, with `GOOGLE_API_KEY`, `ELEVENLABS_API_KEY`,
`FAL_API_KEY` and `RELEASE_TRAILER_VOICE` (see [The narrator](#the-narrator))
set:

```sh
pnpm -C recipes-extras/release-trailer install
cp recipes-extras/release-trailer/brand/brand.example.json \
  recipes-extras/release-trailer/brand/brand.json

./recipes-extras/release-trailer/node_modules/.bin/tsx \
  recipes-extras/release-trailer/run.ts --release 0.20 --since 0.19 \
  --brief recipes-extras/release-trailer/releases/0.20/brief.md \
  --demos recipes-extras/release-trailer/releases/0.20/demos.json
```

### The narrator

The recipe ships no voice: pick one from your speech provider
(`--voice-model`, ElevenLabs by default) and pass its id as
`--voice <id>`, as `RELEASE_TRAILER_VOICE`, or as `"voice"` in your
`brand.json`, in that order of precedence. Without one it stops before
anything is generated. ElevenLabs retires its built-in voices on
2026-12-31; their replacements, the "Infinity" voices (marked ∞), live in
the Voice Library, and a Library voice has to be added to your account's
voices before the API will speak with it. Try it with
`--say "This video was made with effect-uai."`, which only voices that
line.

## What is yours to change

- **Every release:** a folder under [`releases/`](./releases/) with a
  `brief.md` (what matters this time, in plain words: priorities, facts,
  exact wording for a callout) and a `demos.json` (the apps you have
  running, and which one must be shown). The director follows the brief's
  priorities and tells the story its own way.
- **Once, for the brand:** [`brand/`](./brand/) holds the logo, colours,
  fonts, the look of generated stills, the house music style, the
  narrator's pronunciation of names (`effect-uai` is "effect-why"),
  and `story.md`: who watches, what the product stands for, what never to
  claim, and where to read up. The director reads it on every run.
  Only `brand.example.json` is committed: copy it to `brand.json`
  (gitignored) and make it yours before the first run.
- **Never:** how a trailer is told and made (story shape, narration style,
  what makes a code excerpt worth showing, motion, rhythm) lives in the
  recipe and applies to every release.

To make trailers for your own product, write your own `brand/` and a
`releases/<version>/` folder. Nothing in the recipe's code names
effect-uai.

It reads the pending changesets in `.changeset/`, and writes
`output/release-trailer/<timestamp>/trailer.mp4` beside the `script.json`
it was made from and a `poster.png` of its opening card. Chrome or
Chromium has to be installed; the recipe launches it headless and closes
it when it is done.

| Flag                                | What it does                                                                |
| ----------------------------------- | --------------------------------------------------------------------------- |
| `--release 0.20`                    | what the trailer calls the release                                          |
| `--since 0.19`                      | the release before it, so the director knows what "new" is measured against |
| `--notes <file or dir>`             | release notes to work from (default `.changeset`)                           |
| `--script <script.json>`            | film an edited script instead of directing a new one                        |
| `--video-budget 10` / `--no-video`  | seconds of generated video to spend; without it every shot is a still       |
| `--model`                           | director and animator (default `google:gemini-4-neon`)                      |
| `--image-model`                     | stills (`google:gemini-3-pro-image`)                                        |
| `--video-model`                     | clips (`fal:blackforestlabs/flux-3-max/image-to-video`)                     |
| `--music-model` / `--voice-model`   | `google:lyria-3.5`, `elevenlabs:eleven_v4`                                  |
| `--voice <id>`                      | the narrator; see [The narrator](#the-narrator)                             |
| `--voice-speed 1.1`                 | narration pace; narration voices are recorded slow                          |
| `--chrome <binary>` / `--cdp <url>` | which browser films the pages                                               |
| `--brand <dir>`                     | another `brand.json`, `logo.svg` and `story.md`                             |
| `--brief <brief.md>`                | this release's brief for the director                                       |
| `--demos <demos.json>`              | running apps the director may show, and the steps that drive them           |
| `--note "..."`                      | a one-line addition to the brief                                            |
| `--say "..."`                       | only speak this line (as `say.mp3`), to try a respelling in `brand.json`    |

Every model flag is `provider:model`, so `--video-model
google:gemini-omni-1.2-flash` moves the clips to Google with no other
change.

## How it works

```
direct   an agent researches the release in the repo and writes the script
voice    every scene's line is spoken; its length sets the scene's
score    music for the planned length, then measured: its real tempo and beats
time     scenes snap to those beats, back to back
make     one take per scene, concurrently: a page, an animation, a still, a clip, a demo
film     every take becomes a segment in the house format
cut      the segments end to end, over music dipped under the voice
```

- **The cut follows the music.** A generated track keeps roughly the tempo
  it was asked for, rarely exactly (one asked for 116 BPM ran at 114.9), so
  the recipe measures the beats itself. Every cut lands on a real beat, and
  pictures kick gently on the strong ones. Text never does: it is read.
- **A transition is an idea, not a house style.** Most cuts are soft: the
  scene dips to its ground for a few frames either side of the beat. Every
  fourth one is designed (a red mask, a push, a whip), rotating so the same
  one never comes twice in a row.
- **The music dips, it does not pump.** It sits a few dB lower while the
  narrator speaks, stays down through the short pauses between lines, and
  rises only in real gaps.
- **A quiet broadcast layer.** Corner marks, the release tag and a scene
  counter sit over every page.
- **Captions for the muted feed.** The narration appears a phrase at a
  time, each word as it is said. Words are timed from the line's own
  audio (where speech starts and ends, spread by word length), so no
  transcription service is needed.
- **One explaining graphic, where it earns its place.** A feature can
  carry a terminal typing a command, the old way struck through with the
  new one typed under it, a short chat, a counter or a stamp.

- **The director is an agent.** `search_code` and `read_file` tools let it
  find the real API before it writes a word, and the script comes back as
  structured output. Every line of code it quotes is checked against the
  file (and against the width of the screen), and a misquote goes back to
  it to fix. Then it reviews its own script as a sceptical engineer:
  claims that are not literally true, names that could be confused, and
  lines that sound like a product video are rewritten.
- **A scene is a web page with a clock.** Each page exposes
  `scene.seek(t)`, which pauses every CSS animation and places it at `t`.
  The recipe films it frame by frame through the generic `Browser`, so a
  take is identical however long each screenshot takes.
- **The animator sees its own work.** For a Motion scene, the model writes
  HTML and CSS, looks at frames of its render, and approves them or revises.
- **Live demos are real.** A release's `demos.json` (see [`releases/0.20/`](./releases/0.20/demos.json)) lists apps you run
  yourself, with the steps that drive them (`click`, `type`, `press`,
  `waitFor`, `wait`). A fiber photographs the tab while the steps play;
  the Demo scene is then a page that plays the photographs back inside a
  browser window, fast-forwarded up to 3x, with captions and chrome like
  any other page. Each recording is cached; delete its folder under
  `cache/demos/` to record again.
- **Video is spent where it counts.** Every shot is a still first. Within
  the budget, the director's picks become clips with the still as their
  first frame; the rest get a slow push-in. A shot can put the logo in the
  scene: the image model is handed the real logo, rendered from
  `logo.svg`, to copy.
- **Nothing is paid for twice.** Voices, stills, clips, music and filmed
  segments are cached by a hash of what made them, and a video job's ref is
  saved before polling, so a rerun collects a clip still rendering.
- **Edit, then refilm.** Change a line in `script.json` and pass it back
  with `--script`: only the scenes you touched are made again.
