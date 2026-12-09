/**
 * Runner for the release-trailer recipe. From the repo root:
 *
 *   GOOGLE_API_KEY=... ELEVENLABS_API_KEY=... \
 *     ./recipes-extras/release-trailer/node_modules/.bin/tsx \
 *     recipes-extras/release-trailer/run.ts --release 0.21
 *
 * Reads the pending changesets, directs a script, and writes
 * `output/release-trailer/<timestamp>/trailer.mp4` beside its `script.json`.
 */
import { runRecipe } from "@effect-uai/recipe-kit/runtime"
import { main } from "./app.js"

runRecipe(main)
