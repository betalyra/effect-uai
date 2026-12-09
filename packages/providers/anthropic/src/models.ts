/**
 * Known Anthropic model identifiers usable via the Messages API (as of
 * December 2026). The `(string & {})` tail keeps autocomplete on the literals
 * while still accepting any string, so newly-released models work without
 * an SDK update.
 *
 * Reference: https://platform.claude.com/docs/en/docs/about-claude/models
 *
 * Latest tier:
 * - `claude-fable-5-2` - most capable; long-horizon reasoning and agentic work.
 * - `claude-opus-5-5` - the current Opus; most work at a lower price.
 * - `claude-sonnet-5-5` - speed and capability for everyday work.
 * - `claude-haiku-5-5` - fastest and cheapest.
 *
 * On the 5.x and Fable models thinking is adaptive and on by default; they
 * reject a `budget_tokens` thinking config, so leave `thinking` unset there.
 *
 * Deprecated, retiring 2027-01-22: `claude-opus-4-5`.
 */
export type AnthropicModel =
  | "claude-fable-5-2"
  | "claude-fable-5-1"
  | "claude-fable-5"
  | "claude-opus-5-5"
  | "claude-opus-5"
  | "claude-opus-4-8"
  | "claude-opus-4-7"
  | "claude-opus-4-6"
  | "claude-sonnet-5-5"
  | "claude-sonnet-5"
  | "claude-sonnet-4-6"
  | "claude-haiku-5-5"
  | "claude-haiku-4-5"
  | "claude-haiku-4-5-20251001"
  | "claude-opus-4-5"
  | "claude-opus-4-5-20251101"
  // eslint-disable-next-line @typescript-eslint/ban-types
  | (string & {})
