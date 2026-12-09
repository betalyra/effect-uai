/**
 * Every scene that is not footage is a web page with one contract:
 * `scene.ready` resolves once fonts and images are in, and `scene.seek(t)`
 * shows the page at `t` seconds. Every CSS animation is paused and placed by
 * hand, so a page films identically however slow the screenshots are.
 */
import { Array as A, Match, Option, Predicate } from "effect"
import type { Phrase } from "./captions.js"
import type { Brand, Device, Title } from "./script.js"

// ---------------------------------------------------------------------------
// Escaped HTML
// ---------------------------------------------------------------------------

export type Html = { readonly _tag: "Html"; readonly value: string }
export const raw = (value: string): Html => ({ _tag: "Html", value })

type Hole = string | number | Html | ReadonlyArray<Html>

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

const fill: (hole: Hole) => string = Match.type<Hole>().pipe(
  Match.when(Predicate.isString, escape),
  Match.when(Predicate.isNumber, String),
  Match.when(
    (hole: Hole): hole is ReadonlyArray<Html> => Array.isArray(hole),
    (all) => A.map(all, (h) => h.value).join(""),
  ),
  Match.orElse((h) => h.value),
)

/** Interpolated strings are escaped; `Html` goes in as is. */
export const html = (strings: TemplateStringsArray, ...holes: ReadonlyArray<Hole>): Html =>
  raw(strings.reduce((out, s, i) => out + s + (i < holes.length ? fill(holes[i]!) : ""), ""))

const at = (seconds: number) => `--at:${seconds.toFixed(2)}s`

/** Each word rises out of its own mask, one after another. */
const words = (text: string, from: number, step = 0.05): Html =>
  A.map(
    text.split(/\s+/).filter((w) => w !== ""),
    (word, i) =>
      html`<span class="word"><span style="${at(from + i * step)}">${word}</span></span> `,
  ).reduce((all, w) => raw(all.value + w.value), raw(""))

// ---------------------------------------------------------------------------
// The frame every page shares
// ---------------------------------------------------------------------------

export const WIDTH = 1920
export const HEIGHT = 1080

export type Tone = "paper" | "night"

/**
 * How a cut is made. Each one is a pair: the scene before plays its exit,
 * the scene after its entrance. `cut` is a hard cut; `dip` fades the scene
 * to its ground for a few frames either side, which reads as a soft cut.
 */
export type Transition = "cut" | "dip" | "whip" | "push" | "mask"

/** The quiet broadcast layer over every page: it does not move with the scene. */
export type Chrome = {
  /** Small label, top right: the library and release. */
  readonly tag: string
  /** Scene number, bottom right, e.g. `03 / 09`. */
  readonly counter: string
}

export type Page = {
  readonly length: number
  readonly tone: Tone
  readonly body: Html
  /** Page-specific CSS, appended after the house styles. */
  readonly css?: string
  readonly enter?: Transition
  readonly exit?: Transition
  /** Beats within the page, in page seconds: the page kicks gently on each. */
  readonly beats?: ReadonlyArray<{ readonly at: number; readonly strength: number }>
  /** How hard a full-strength beat kicks, as a fraction of scale. */
  readonly punch?: number
  readonly chrome?: Chrome
  /** The narration on screen, a phrase at a time, in page seconds. */
  readonly captions?: ReadonlyArray<Phrase>
  /** Photographs to play in the page's `#frame` image: a recorded demo. */
  readonly frames?: Frames
}

/** A recording played back: each shot shown from its time, `speed` times faster than recorded. */
export type Frames = {
  readonly speed: number
  readonly shots: ReadonlyArray<{ readonly at: number; readonly file: string }>
}

const fonts = (brand: Brand) =>
  [brand.fonts.display, brand.fonts.mono]
    .map((family) => `family=${family.replaceAll(" ", "+")}:wght@400;500;600;700;800`)
    .join("&")

/** A beat's kick rises in 30 ms and decays with this time constant. */
const DECAY = 0.13

/**
 * `seek(t)` places every CSS animation at `t`, then sets what depends on
 * time but not on an animation: the beat kick (`--punch`), counters, and a
 * demo's current frame.
 */
const harness = (page: Page) => `
const beats = ${JSON.stringify(page.beats ?? [])}
const punch = ${page.punch ?? 0}
const frames = ${JSON.stringify(page.frames ?? null)}
const kick = (t) => beats.reduce((sum, b) => b.at > t ? sum
  : sum + b.strength * punch * Math.min(1, (t - b.at) / 0.03) * Math.exp(-(t - b.at) / ${DECAY}), 0)
const ease = (x) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3)
// Counters roll from data-from to data-to over data-for seconds, starting at data-at.
const count = (t) => {
  for (const el of document.querySelectorAll("[data-to]")) {
    const [from, to, at, span] = ["from", "to", "at", "for"].map((k) => Number(el.dataset[k]))
    el.textContent = Math.round(from + (to - from) * ease((t - at) / span)).toLocaleString("en")
  }
}
// A recorded demo: the shot taken at t, sped up, shown once it has decoded.
const shoot = async (t) => {
  if (frames === null) return
  const image = document.getElementById("frame")
  const shot = frames.shots.findLast((s) => s.at <= t * frames.speed) ?? frames.shots[0]
  if (shot === undefined || image.dataset.file === shot.file) return
  image.dataset.file = shot.file
  image.src = "file://" + shot.file
  await image.decode().catch(() => undefined)
  // A screenshot right after a swap can catch a half-composited frame: let it paint first.
  const painted = new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  await Promise.race([painted, new Promise((done) => setTimeout(done, 100))])
}
window.scene = {
  ready: Promise.all([
    document.fonts.ready,
    ...[...document.images].map((image) => image.decode().catch(() => undefined)),
  ]).then(() => true),
  async seek(t) {
    for (const animation of document.getAnimations()) {
      animation.pause()
      animation.currentTime = t * 1000
    }
    document.documentElement.style.setProperty("--punch", String(kick(t)))
    count(t)
    await shoot(t)
    return document.body.getBoundingClientRect().width > 0
  },
}`

const captionsOf = (shown: ReadonlyArray<Phrase>): string =>
  html`<div id="captions" aria-hidden="true">
    ${A.map(
      shown,
      (phrase) =>
        html`<p
          class="phrase"
          style="--from:${phrase.from.toFixed(2)}s;--to:${phrase.to.toFixed(2)}s"
        >
          ${A.map(phrase.words, (w) => html`<span class="w" style="${at(w.at)}">${w.text}</span> `)}
        </p>`,
    )}
  </div>`.value

const chromeOf = (chrome: Chrome): string =>
  html`<div id="chrome" aria-hidden="true">
    <i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i
    ><i class="corner br"></i>
    <p class="tag"><span class="mark"></span>${chrome.tag}</p>
    <p class="counter">${chrome.counter}</p>
  </div>`.value

export const render = (brand: Brand, page: Page): string => {
  const { colors } = brand
  const [bg, fg] = page.tone === "paper" ? [colors.paper, colors.ink] : [colors.night, colors.paper]
  return `<!doctype html>
<html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?${fonts(brand)}&display=block">
<style>
:root{--ink:${colors.ink};--paper:${colors.paper};--mark:${colors.mark};--muted:${colors.muted};--night:${colors.night};
--bg:${bg};--fg:${fg};--display:"${brand.fonts.display}",system-ui,sans-serif;--mono:"${brand.fonts.mono}",ui-monospace,monospace;
--length:${page.length.toFixed(3)}s}
${HOUSE}
${page.css ?? ""}
</style></head>
<body><main id="stage" class="in-${page.enter ?? "cut"}"><div id="scene" class="out-${page.exit ?? "cut"}">${page.body.value}</div></main>
${page.chrome === undefined ? "" : chromeOf(page.chrome)}
${page.captions === undefined ? "" : captionsOf(page.captions)}
<script>${harness(page)}</script></body></html>`
}

const HOUSE = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;background:var(--bg);color:var(--fg);
  font-family:var(--display);-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
#stage,#scene{position:absolute;inset:0}
#stage{scale:calc(1 + var(--punch, 0))}

/* Entrances, on the stage. A dip settles in from the page's ground; a designed one is an idea for one cut. */
#stage.in-dip{animation:in-dip .3s cubic-bezier(.2,.8,.2,1) both}
@keyframes in-dip{from{opacity:0;transform:scale(1.015)}}
#stage.in-whip{animation:in-whip .32s cubic-bezier(.16,1,.3,1) both}
@keyframes in-whip{from{transform:translateX(38%);filter:blur(22px);opacity:0}}
#stage.in-push{animation:in-push .42s cubic-bezier(.16,1,.3,1) both}
@keyframes in-push{from{transform:translateY(100%)}}
#stage.in-mask::before{content:"";position:absolute;inset:0;z-index:5;background:var(--mark);
  animation:in-mask .45s cubic-bezier(.7,0,.2,1) both}
@keyframes in-mask{from{clip-path:inset(0)}to{clip-path:inset(50%)}}

/* Exits, on the scene, ending exactly at the cut. */
#scene.out-dip{animation:out-dip .22s ease-in calc(var(--length) - .22s) forwards}
@keyframes out-dip{to{opacity:0}}
#scene.out-whip{animation:out-whip .22s cubic-bezier(.7,0,.84,0) calc(var(--length) - .22s) forwards}
@keyframes out-whip{to{transform:translateX(-38%);filter:blur(22px);opacity:0}}
#scene.out-push{animation:out-push .34s cubic-bezier(.7,0,.84,0) calc(var(--length) - .34s) forwards}
@keyframes out-push{to{transform:translateY(-100%)}}
#scene.out-mask::after{content:"";position:absolute;inset:0;z-index:5;background:var(--mark);clip-path:inset(50%);
  animation:out-mask .3s cubic-bezier(.7,0,.2,1) calc(var(--length) - .3s) forwards}
@keyframes out-mask{to{clip-path:inset(0)}}

#chrome{position:absolute;inset:0;z-index:20;pointer-events:none;color:var(--fg)}
#chrome .corner{position:absolute;width:26px;height:26px;border:2px solid var(--fg);opacity:.28}
#chrome .tl{top:36px;left:36px;border-right:0;border-bottom:0}
#chrome .tr{top:36px;right:36px;border-left:0;border-bottom:0}
#chrome .bl{bottom:36px;left:36px;border-right:0;border-top:0}
#chrome .br{bottom:36px;right:36px;border-left:0;border-top:0}
#chrome .tag{position:absolute;top:44px;right:84px;font:500 20px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;opacity:.7}
#chrome .counter{position:absolute;bottom:44px;right:84px;font:500 20px/1 var(--mono);opacity:.55}

#captions{position:absolute;left:0;right:0;bottom:104px;z-index:30;display:flex;justify-content:center;pointer-events:none}
#captions .phrase{position:absolute;bottom:0;max-width:1480px;padding:16px 28px;border-radius:14px;text-align:center;
  background:rgb(15 15 15/.86);color:var(--paper);font:700 34px/1.25 var(--display);letter-spacing:-.01em;
  opacity:0;animation:shown .01s var(--from) forwards,gone .12s ease-in var(--to) forwards}
@keyframes shown{to{opacity:1}}
@keyframes gone{from{opacity:1}to{opacity:0}}
#captions .w{display:inline-block;animation:said .2s cubic-bezier(.16,1,.3,1) var(--at) both}
@keyframes said{from{opacity:.25;transform:translateY(6px)}}

.feature.with-device{padding-right:880px}
.feature .device{position:absolute;right:140px;top:50%;width:660px;transform:translateY(-50%)}
.terminal{background:var(--night);color:var(--paper);border-radius:18px;padding:30px 34px;font:500 26px/1.6 var(--mono);
  box-shadow:0 24px 60px rgb(0 0 0/.22);animation:lift .6s cubic-bezier(.16,1,.3,1) .5s both}
.terminal .type{display:block}
.strike .before{font:600 44px/1.2 var(--display);color:var(--muted);position:relative;display:inline-block}
.strike .before::after{content:"";position:absolute;left:-6px;right:-6px;top:55%;height:6px;background:var(--mark);
  transform-origin:left;animation:grow .35s cubic-bezier(.7,0,.2,1) var(--strike) both}
.strike .after{display:block;margin-top:22px;font:800 54px/1.1 var(--display);overflow-wrap:anywhere}
.chat{display:flex;flex-direction:column;gap:16px}
.chat .bubble{max-width:560px;padding:20px 26px;border-radius:22px;font:600 32px/1.3 var(--display)}
.chat .you{align-self:flex-end;background:var(--ink);color:var(--paper);border-bottom-right-radius:6px}
.chat .agent{align-self:flex-start;background:var(--paper);border:3px solid var(--mark);border-bottom-left-radius:6px}
.counter .number{font:800 190px/1 var(--display);letter-spacing:-.05em;font-variant-numeric:tabular-nums}
.counter .unit{font:700 56px/1 var(--display);color:var(--mark);margin-left:14px}
.counter .label{font:500 30px/1.3 var(--mono);color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin-top:12px}
.stamp{display:inline-block;padding:18px 34px;border:8px solid var(--mark);color:var(--mark);border-radius:16px;
  font:800 96px/1 var(--display);text-transform:uppercase;letter-spacing:.02em;
  animation:slam .32s cubic-bezier(.2,1.4,.4,1) var(--at) both;transform:rotate(-8deg)}
@keyframes slam{from{opacity:0;transform:rotate(-8deg) scale(2.4)}}

.sheet{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
.sheet svg{width:1300px;height:auto}

/* Label, window and captions stacked: none covers another. */
.demo{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;padding-top:92px;gap:30px}
.demo .window{width:1200px;border-radius:20px;overflow:hidden;background:var(--night);
  box-shadow:0 34px 90px rgb(0 0 0/.3);animation:lift .6s cubic-bezier(.16,1,.3,1) both}
.demo .bar{display:flex;align-items:center;gap:12px;padding:18px 24px;font:500 22px/1 var(--mono);color:#9a9a9a}
.demo .bar i{width:13px;height:13px;border-radius:50%;background:#3a3a3a}
.demo .bar span{margin-left:14px}
.demo img{display:block;width:100%;aspect-ratio:16/9;object-fit:cover;background:#fff}
.demo .label{width:1200px;font:500 26px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--mark)}
.rise{animation:rise .55s cubic-bezier(.16,1,.3,1) var(--at) both}
@keyframes rise{from{opacity:0;transform:translateY(40px) scale(.97);filter:blur(6px)}}
.pop{animation:pop .5s cubic-bezier(.16,1,.3,1) var(--at) both}
@keyframes pop{from{opacity:0;transform:translateX(-36px) scale(.86);filter:blur(6px)}}
.word{display:inline-block;overflow:hidden;vertical-align:bottom;padding-bottom:.1em;margin-bottom:-.1em}
.word>span{display:inline-block;transform-origin:left bottom;animation:reveal .6s cubic-bezier(.16,1,.3,1) var(--at) both}
@keyframes reveal{from{transform:translateY(105%) rotate(5deg)}}
.mark{display:inline-block;width:.42em;height:.42em;background:var(--mark);margin-right:.55em;vertical-align:.08em}
.label{font:500 30px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--mark)}
.type{display:inline-block;overflow:hidden;white-space:nowrap;vertical-align:bottom;width:0;
  animation:type calc(var(--chars) * .035s) steps(var(--chars)) var(--at) forwards}
@keyframes type{to{width:calc(var(--chars) * 1ch)}}
.caret{display:inline-block;width:.55em;height:1.05em;background:var(--mark);vertical-align:-.15em;margin-left:.15em;
  animation:blink 1s steps(1) infinite}
@keyframes blink{50%{opacity:0}}


.poster{position:absolute;inset:0;padding:0 160px;display:flex;flex-direction:column;justify-content:center;gap:44px}
.poster .logo{position:absolute;top:96px;left:160px;width:320px}
.poster .logo svg{width:100%;height:auto;display:block}
.poster h1{font-size:150px;font-weight:800;letter-spacing:-.045em;line-height:.98;max-width:1500px;
  transform-origin:left center;animation:settle var(--length) cubic-bezier(.3,0,.2,1) both}
@keyframes settle{to{transform:scale(1.035)}}
.poster .lede{font:500 44px/1.3 var(--display);color:var(--muted);max-width:1300px;margin-top:-12px}
.poster .rule{width:240px;height:10px;background:var(--mark);transform-origin:left;animation:widen var(--length) ease-out both}
@keyframes widen{to{transform:scaleX(1.8)}}

.title{position:absolute;inset:0;padding:0 160px;display:flex;flex-direction:column;justify-content:center;gap:44px}
.title h1{font-size:150px;font-weight:800;letter-spacing:-.045em;line-height:.98;max-width:1500px}
.title .rule{width:240px;height:10px;background:var(--mark);transform-origin:left;animation:grow .7s cubic-bezier(.2,.8,.2,1) var(--at) both}
@keyframes grow{from{transform:scaleX(0)}}

.feature{position:absolute;inset:0;padding:0 160px;display:flex;flex-direction:column;justify-content:center;gap:40px}
.feature .count{position:absolute;top:96px;right:160px;font:500 30px/1 var(--mono);color:var(--muted)}
.feature .module{font:500 34px/1 var(--mono);color:var(--muted)}
.feature h2{font-size:104px;font-weight:800;letter-spacing:-.04em;line-height:1.02;max-width:1500px}
.feature ul{list-style:none;display:flex;flex-wrap:wrap;gap:16px;margin-top:12px}
.feature li{font:700 36px/1 var(--display);padding:22px 30px;border-radius:14px;background:var(--ink);color:var(--paper)}
.feature li:first-child{background:var(--mark)}

.code{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:36px;padding-bottom:150px}
.code .window{width:1560px;background:var(--night);border-radius:22px;overflow:hidden;
  box-shadow:0 30px 80px rgb(0 0 0/.28);animation:lift .7s cubic-bezier(.16,1,.3,1) .05s both}
@keyframes lift{from{opacity:0;transform:perspective(1800px) rotateX(14deg) translateY(90px) scale(.95)}}
.code .bar{display:flex;align-items:center;gap:12px;padding:22px 28px;border-bottom:1px solid #222;font:500 24px/1 var(--mono);color:#8a8a8a}
.code .bar i{width:14px;height:14px;border-radius:50%;background:#333}
.code .bar span{margin-left:14px}
.code pre{background:transparent!important;padding:30px 40px 36px;font:400 var(--code, 30px)/1.55 var(--mono)}
.code .line{display:inline-block;min-height:1.55em;animation:line .35s cubic-bezier(.16,1,.3,1) both;animation-delay:calc(.45s + var(--i) * var(--step))}
@keyframes line{from{opacity:0;transform:translateX(-20px);filter:blur(3px)}}
.code .caption{font-size:46px;font-weight:700;letter-spacing:-.02em}

.shot{position:absolute;inset:0;overflow:hidden;background:var(--night)}
.shot img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;animation:drift var(--length) linear both}
@keyframes drift{from{transform:scale(1.06) translate(-1%,.5%)}to{transform:scale(1.16) translate(1%,-1%)}}
.shot .shade{position:absolute;inset:0;background:linear-gradient(to top,rgb(0 0 0/.62),transparent 48%)}
.shot .caption{position:absolute;left:140px;top:110px;font-size:76px;font-weight:800;letter-spacing:-.03em;color:var(--paper)}

.motion{position:absolute;inset:0;overflow:hidden}

.outro{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:36px;text-align:center}
.outro .logo{width:760px;animation:pop .9s cubic-bezier(.2,.9,.25,1.15) var(--at) both}
.outro .logo svg{width:100%;height:auto;display:block}
@keyframes pop{from{opacity:0;transform:scale(.86)}}
.outro .made{font-size:54px;font-weight:700;letter-spacing:-.02em}
.outro .callout{font-size:44px;font-weight:800;letter-spacing:-.02em;color:var(--mark)}
.outro .install{font:500 40px/1 var(--mono);padding:26px 36px;border-radius:16px;background:var(--night);color:var(--paper)}
.outro .install .dollar{color:var(--mark);margin-right:.6em}
.outro .url{font:500 34px/1 var(--mono);color:var(--mark)}
.outro .stats{font:400 26px/1 var(--mono);color:var(--muted)}
`

// ---------------------------------------------------------------------------
// The scenes
// ---------------------------------------------------------------------------

export const title = (kicker: string, headline: string): Html => html` <section class="title">
  <p class="label rise" style="${at(0.15)}"><span class="mark"></span>${kicker}</p>
  <h1>${words(headline, 0.45)}</h1>
  <div class="rule" style="${at(1.1)}"></div>
</section>`

/** The opening card: whole at frame 0, so a paused video shows it; it only drifts. */
export const poster = (
  title: Pick<Title, "kicker" | "headline" | "lede">,
  logo: string,
): Html => html` <section class="poster">
  <div class="logo">${raw(logo)}</div>
  <p class="label"><span class="mark"></span>${title.kicker}</p>
  <h1>${title.headline}</h1>
  <p class="lede">${title.lede}</p>
  <div class="rule"></div>
</section>`

/** The explaining graphic beside a feature. It enters after the headline has landed. */
export const device = (shown: Device, from = 0.9): Html =>
  Match.value(shown).pipe(
    Match.tag(
      "Terminal",
      (d) => html`<div class="terminal">
        ${A.map(
          d.lines,
          (line, i) =>
            html`<span class="type" style="${at(from + 0.3 + i * 0.7)};--chars:${line.length}"
              >${line}</span
            >`,
        )}
      </div>`,
    ),
    Match.tag(
      "Strike",
      (d) => html`<div class="strike">
        <span class="before rise" style="${at(from)};--strike:${(from + 0.5).toFixed(2)}s"
          >${d.before}</span
        >
        <span class="after rise" style="${at(from + 1)}">${d.after}</span>
      </div>`,
    ),
    Match.tag(
      "Chat",
      (d) => html`<div class="chat">
        ${A.map(
          d.messages,
          (m, i) =>
            html`<p class="bubble pop ${m.from}" style="${at(from + i * 0.45)}">${m.text}</p>`,
        )}
      </div>`,
    ),
    Match.tag(
      "Counter",
      (d) => html`<div class="counter rise" style="${at(from)}">
        <span
          class="number"
          data-from="${d.from}"
          data-to="${d.to}"
          data-at="${from + 0.2}"
          data-for="1.4"
          >${d.from}</span
        ><span class="unit">${d.unit}</span>
        <p class="label">${d.label}</p>
      </div>`,
    ),
    Match.tag("Stamp", (d) => html`<span class="stamp" style="${at(from + 0.4)}">${d.text}</span>`),
    Match.exhaustive,
  )

export const feature = (scene: {
  readonly module: string
  readonly headline: string
  readonly points: ReadonlyArray<string>
  readonly device?: Device
}): Html => html` <section class="feature${scene.device === undefined ? "" : " with-device"}">
  ${scene.device === undefined ? "" : html`<div class="device">${device(scene.device)}</div>`}
  <p class="module">
    <span class="mark"></span
    ><span class="type" style="${at(0.15)};--chars:${scene.module.length}">${scene.module}</span>
  </p>
  <h2>${words(scene.headline, 0.35)}</h2>
  <ul>
    ${A.map(scene.points, (point, i) => html`<li class="pop" style="${at(0.95 + i * 0.12)}">${point}</li>`)}
  </ul>
</section>`

/** `code` is highlighted HTML whose `.line`s carry their index as `--i`. */
/** Room for code inside the window, and the widest a monospace glyph is relative to its size. */
const CODE_ROOM = 1480
const GLYPH = 0.6

/** `highlighted` is HTML whose `.line`s carry their index as `--i`; `columns` is its widest line. */
export const code = (
  scene: { readonly file: string; readonly from: number; readonly to: number },
  highlighted: string,
  columns: number,
  length: number,
): Html => {
  const lines = scene.to - scene.from + 1
  const step = Math.min(0.12, (length * 0.35) / lines)
  // As large as reads well, never so large that the widest line runs out of the window.
  const size = Math.min(32, Math.floor(CODE_ROOM / (GLYPH * Math.max(1, columns))))
  return html` <section class="code">
    <div class="window" style="--step:${step.toFixed(3)}s;--code:${size}px">
      <div class="bar">
        <i></i><i></i><i></i><span>${scene.file}:${scene.from}-${scene.to}</span>
      </div>
      ${raw(highlighted)}
    </div>
  </section>`
}

export const still = (image: string, caption: string): Html => html` <section class="shot">
  <img src="${image}" alt="" />
  <div class="shade"></div>
  <p class="caption rise" style="${at(0.5)}"><span class="mark"></span>${caption}</p>
</section>`

export const motion = (markup: string): Html =>
  html`<section class="motion">${raw(markup)}</section>`

/** A recorded demo, playing inside a browser window. The page's `frames` feed `#frame`. */
/** The logo alone, large and centred: a reference for an image model, never filmed. */
export const logoSheet = (logo: string): Html => html`<section class="sheet">${raw(logo)}</section>`

export const demo = (url: string, caption: string): Html => html` <section class="demo">
  <p class="label rise" style="${at(0.2)}"><span class="mark"></span>${caption}</p>
  <div class="window">
    <div class="bar"><i></i><i></i><i></i><span>${url}</span></div>
    <img id="frame" alt="" />
  </div>
</section>`

export const outro = (
  brand: Brand,
  logo: string,
  stats: string,
  callout: Option.Option<string>,
): Html => html` <section class="outro">
  <div class="logo" style="${at(0.15)}">${raw(logo)}</div>
  <p class="made rise" style="${at(0.8)}">This video was made with ${brand.name}.</p>
  ${Option.match(callout, {
    onNone: () => raw(""),
    onSome: (line) =>
      html`<p class="callout rise" style="${at(1.2)}"><span class="mark"></span>${line}</p>`,
  })}
  <p class="install rise" style="${at(1.6)}">
    <span class="dollar">$</span
    ><span class="type" style="${at(2)};--chars:${brand.install.length}">${brand.install}</span
    ><span class="caret"></span>
  </p>
  <p class="url rise" style="${at(2.7)}">${brand.url}</p>
  <p class="stats rise" style="${at(3.1)}">${stats}</p>
</section>`
