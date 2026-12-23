# Synthetic Codex rollout (usage)

`rollout-synthetic.jsonl` is built by hand from the documented shape of Codex's rollout lines. It is
**synthetic**: it was not recorded from a real Codex run. It holds `session_meta`, two `turn_context` lines
with different models, four `token_count` lines with cumulative `info.total_token_usage` (the fourth,
at minute 7, is the **decreasing** one), a `token_count` with `info: null`, `rate_limits` in both
`resets_at` and `resets_in_seconds` forms, and a prompt sentinel string (`AP_SENTINEL_PROMPT_7f3a`) inside
a `response_item` that no usage output may ever contain.

Expected accumulation (openai accounting, per model): `gpt-5.5` input 1000, cached 400, output 200,
reasoning 50; `gpt-5.5-codex` input 2000 (3000 - 1000) + 400 (900 - 500 after the rebaseline) = 2400,
cached 1100 + 200 = 1300, output 500 + 100 = 600, reasoning 100 + 20 = 120.

`../codex-rollout-0.145/rollout-sanitized.jsonl` is the "flattened, unrecognised" case: its `token_count`
payload has `input_tokens` and `output_tokens` at the top level, not `info.total_token_usage`.
