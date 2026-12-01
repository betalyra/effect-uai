import { BrowserHost } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Chat } from "./Chat.ts"
import "./styles.css"

const Main = BrowserHost.mount(Chat, {}, document.getElementById("root")!).pipe(
  Layer.provide(FetchHttpClient.layer),
)

Layer.launch(Main).pipe(Effect.runFork)
