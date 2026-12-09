/**
 * `provider:model` selection, one table per capability.
 *
 *   --model google:gemini-4-neon          director and animator
 *   --image-model google:gemini-3-pro-image
 *   --video-model fal:bytedance/seedance-2.5/image-to-video
 *   --music-model elevenlabs:music_v2
 *   --voice-model elevenlabs:eleven_v4
 *
 * A trimmed local copy of `recipes/_shared/model.ts`: this folder links its
 * providers one by one, so the tables list only what it links.
 */
import { Config, Data, Effect, Layer, type Redacted } from "effect"
import type { HttpClient } from "effect/http"
import type * as Socket from "effect/socket/Socket"
import { layer as anthropicLayer } from "@effect-uai/anthropic/Anthropic"
import { layer as elevenLabsMusicLayer } from "@effect-uai/elevenlabs/ElevenLabsMusicGenerator"
import { layer as elevenLabsSynthLayer } from "@effect-uai/elevenlabs/ElevenLabsSynthesizer"
import { layer as falImageLayer } from "@effect-uai/fal/FalImageGenerator"
import { layer as falVideoLayer } from "@effect-uai/fal/FalVideoGenerator"
import { layer as geminiLayer } from "@effect-uai/google/Gemini"
import { layer as geminiImageLayer } from "@effect-uai/google/GeminiImageGenerator"
import { layer as geminiOmniLayer } from "@effect-uai/google/GeminiOmniVideoGenerator"
import { layer as geminiSynthLayer } from "@effect-uai/google/GeminiSynthesizer"
import { layer as lyriaLayer } from "@effect-uai/google/LyriaGenerator"
import { layer as openaiImageLayer } from "@effect-uai/openai/OpenAIImageGenerator"
import { layer as responsesLayer } from "@effect-uai/responses/Responses"
import type { ImageGenerator } from "@effect-uai/core/ImageGenerator"
import type { LanguageModel } from "@effect-uai/core/LanguageModel"
import type { MusicGenerator } from "@effect-uai/core/MusicGenerator"
import type { SpeechSynthesizer } from "@effect-uai/core/SpeechSynthesizer"
import type { VideoGenerator } from "@effect-uai/core/VideoGenerator"

export class UnknownProvider extends Data.TaggedError("UnknownProvider")<{
  readonly capability: string
  readonly provider: string
  readonly expected: string
}> {
  override get message() {
    return `No ${this.capability} provider "${this.provider}". Expected ${this.expected}.`
  }
}

export type ModelSpec = { readonly provider: string; readonly model: string }

/** Split on the first colon only: fal endpoint ids carry slashes, gateway ids more colons. */
export const parseModelSpec = (spec: string): ModelSpec => {
  const at = spec.indexOf(":")
  return at === -1
    ? { provider: "", model: spec }
    : { provider: spec.slice(0, at), model: spec.slice(at + 1) }
}

/** What every provider may ask of the platform: HTTP, and a WebSocket for streaming speech. */
type Platform = HttpClient.HttpClient | Socket.WebSocketConstructor

type Entry<A> = {
  readonly key: string
  readonly layer: (apiKey: Redacted.Redacted) => Layer.Layer<A, never, Platform>
}

type Table<A> = Readonly<Record<string, Entry<A>>>

const GOOGLE = "GOOGLE_API_KEY"
const ELEVENLABS = "ELEVENLABS_API_KEY"
const FAL = "FAL_API_KEY"
const OPENAI = "OPENAI_API_KEY"

const languageModels: Table<LanguageModel> = {
  google: { key: GOOGLE, layer: (apiKey) => geminiLayer({ apiKey }) },
  anthropic: {
    key: "ANTHROPIC_API_KEY",
    layer: (apiKey) => anthropicLayer({ apiKey, defaultMaxTokens: 16384 }),
  },
  openai: { key: OPENAI, layer: (apiKey) => responsesLayer({ apiKey }) },
}

const imageGenerators: Table<ImageGenerator> = {
  google: { key: GOOGLE, layer: (apiKey) => geminiImageLayer({ apiKey }) },
  openai: { key: OPENAI, layer: (apiKey) => openaiImageLayer({ apiKey }) },
  fal: { key: FAL, layer: (apiKey) => falImageLayer({ apiKey }) },
}

const videoGenerators: Table<VideoGenerator> = {
  google: { key: GOOGLE, layer: (apiKey) => geminiOmniLayer({ apiKey }) },
  fal: { key: FAL, layer: (apiKey) => falVideoLayer({ apiKey }) },
}

const musicGenerators: Table<MusicGenerator> = {
  elevenlabs: { key: ELEVENLABS, layer: (apiKey) => elevenLabsMusicLayer({ apiKey }) },
  google: { key: GOOGLE, layer: (apiKey) => lyriaLayer({ apiKey }) },
}

const speechSynthesizers: Table<SpeechSynthesizer> = {
  elevenlabs: { key: ELEVENLABS, layer: (apiKey) => elevenLabsSynthLayer({ apiKey }) },
  google: { key: GOOGLE, layer: (apiKey) => geminiSynthLayer({ apiKey }) },
}

const pick =
  <A>(capability: string, table: Table<A>) =>
  (spec: ModelSpec): Layer.Layer<A, Config.ConfigError | UnknownProvider, Platform> =>
    Layer.unwrap(
      Effect.flatMap(
        Effect.fromNullishOr(table[spec.provider]).pipe(
          Effect.mapError(
            () =>
              new UnknownProvider({
                capability,
                provider: spec.provider,
                expected: Object.keys(table).join(" | "),
              }),
          ),
        ),
        (entry) => Effect.map(Config.Redacted(entry.key), entry.layer),
      ),
    )

export const languageModel = pick("language model", languageModels)
export const imageGenerator = pick("image", imageGenerators)
export const videoGenerator = pick("video", videoGenerators)
export const musicGenerator = pick("music", musicGenerators)
export const speechSynthesizer = pick("voice", speechSynthesizers)
