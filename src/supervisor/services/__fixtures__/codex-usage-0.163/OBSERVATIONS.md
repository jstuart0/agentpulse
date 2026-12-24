# Codex 0.163 usage capture: not measured

Phase 0.2 of the usage plan (a real Codex 0.163 rollout and app-server frames) needs a person's Codex login
and spends real usage. The implementation run was forbidden live canaries that spend model usage, so
nothing here was captured. Every answer below is **not measured**; the synthetic fixture
(`../codex-usage/rollout-synthetic.jsonl`) stays the test basis.

1. Is the Codex total cumulative across a resume? Not measured. The accumulator assumes cumulative and
   treats a decrease as a new baseline that adds nothing (Decision 6), so a restart costs an undercount,
   never a double count.
2. `thread/tokenUsage/updated` field names: not measured. Managed Codex usage (managed plan, steps 3.3 and
   3.4) is therefore **deferred**; managed Claude (3.1, 3.2) ships.
3. Is `resets_at` epoch seconds on 0.163? Not measured. The accumulator accepts epoch seconds and
   `resets_in_seconds`, and nulls any reset outside [now - 1 d, now + 31 d].
4. The `token_usage_record` shape: not measured. Not used.

Manual follow-up: run the capture with a throwaway `CODEX_HOME` through `scripts/lib/codex-canary-spawn.ts`.
