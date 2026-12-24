#!/usr/bin/env bash
# Mutation check for the analysis executor's AI gate (AGEN-165, D14).
# For each `await isAiActive()` site in executor.ts, removes that one `await` and runs executor.test.ts. A mutant is
# killed when at least one kill-switch case fails (each site guards one of the two moments: before the first call,
# and before the repair); every case must be failed by some mutant. Restores the file on exit. Touches no process.
set -u
cd "$(dirname "$0")/.."
F=src/server/services/ai/analysis/executor.ts
T=src/server/services/ai/analysis/executor.test.ts
CASES=("kill switch on before claim: no model call" "kill switch flipped during the first call: no repair call")

[ -f "$F" ] || { echo "mutate-analysis-await: $F is absent" >&2; exit 1; }
git diff --quiet -- "$F" || { echo "mutate-analysis-await: $F has uncommitted changes" >&2; exit 1; }
SITES=$(grep -c 'await isAiActive()' "$F")
[ "$SITES" -ge 2 ] || { echo "mutate-analysis-await: expected at least 2 sites, found $SITES" >&2; exit 1; }
trap 'git checkout -- "$F"' EXIT

mutants=0
killed=0
failedCases=()
for n in $(seq 1 "$SITES"); do
	git checkout -- "$F"
	python3 - "$F" "$n" <<'PY'
import sys
path, n = sys.argv[1], int(sys.argv[2])
text = open(path).read()
needle = "await isAiActive()"
idx = -1
for _ in range(n):
	idx = text.index(needle, idx + 1)
open(path, "w").write(text[:idx] + "isAiActive()" + text[idx + len(needle):])
PY
	mutants=$((mutants + 1))
	X=$(mktemp -t mutate-await.XXXXXX.xml)
	bun test "$T" --reporter=junit --reporter-outfile="$X" >/dev/null 2>&1
	hit=0
	for c in "${CASES[@]}"; do
		if bun scripts/check-junit-cases.ts --expect-fail "$X" "$c" >/dev/null 2>&1; then
			hit=1
			failedCases+=("$c")
		fi
	done
	if [ "$hit" -eq 1 ]; then
		killed=$((killed + 1))
		echo "site $n: killed"
	else
		echo "site $n: SURVIVED" >&2
	fi
	rm -f "$X"
done
echo "mutants=$mutants killed=$killed sites=$SITES"
[ "$mutants" -eq "$SITES" ] && [ "$killed" -eq "$mutants" ] || exit 1
for c in "${CASES[@]}"; do
	printf '%s\n' "${failedCases[@]}" | grep -qxF "$c" || { echo "case never failed: $c" >&2; exit 1; }
done
