# Claude Code transcript usage fixture

**Not measured.** No live Claude Code capture was possible when this was written (no login, and the
implementation was told to spend no model usage), so `usage.jsonl` is a synthetic file written to the shape
documented in the relay plan and consistent with the `result.modelUsage` fixtures under
`src/supervisor/providers/__fixtures__/claude-2.1.319/`.

Declared shape (what `src/shared/agent-usage-claude.ts` reads, and nothing else):

- one JSON object per line; `type`, `sessionId` (the same on every line), `cwd`, `timestamp`;
- an `assistant` line carries `requestId`, `message.model` and `message.usage`
  (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`,
  `cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`);
- the chunks of one request repeat its `requestId` with growing `output_tokens` (assumed, not observed:
  the manual check in the relay plan confirms it on a real transcript);
- two models: `claude-haiku-5-5` and `claude-opus-5[1m]` (the bracket suffix is a context-size tag the
  accumulator removes);
- all text is the sentinel `AP_SENTINEL_PROMPT_7f3a`.

Expected totals: haiku input 10, cache read 1200, 5m write 1500, output 100 (60 for req_a1 plus 40 for
req_a2); opus input 10, 5m write 2000, 1h write 500, output 90.
