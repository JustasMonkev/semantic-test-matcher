# semantic-test-matcher

`semantic-test-matcher` is a TypeScript CLI for semantic test matching. It exposes the `rbt` command, which ranks likely test files for a changed source file, inspects resolved runtime configuration, and prints shell completion scripts.

The matching flow combines:

- document profiling from file paths, code structure, and diffs
- TypeSafe's [Jev](https://docs.typesafe.ai/) System One model, which judges whether each candidate test file should re-run for the change
- a local answer cache
- optional OpenAI Decisions ranking, selected with `--ranker decisions`
- score blending for model and structural signals

## Features

- `rbt match <file>` ranks candidate tests for a changed file
- `rbt benchmark` scores the matcher against a file of expected rankings
- `rbt status` shows the resolved runtime configuration
- `rbt completion [bash|zsh]` prints a shell completion script
- scores candidates together in provider requests, batching larger suites
- falls back to local structural heuristics when no API key is available
- caches provider answers separately in `.rbt/cache` by default
- accepts candidate file lists from CLI flags, config, or stdin

## Architecture

```mermaid
flowchart TD
    A["CLI entry<br/>src/cli.ts"] --> B["Commander program<br/>global options + subcommands"]
    B --> C["Command layer<br/>match / benchmark / status / completion"]

    C --> D["Config resolution<br/>src/config.ts"]
    D --> D1["Sources<br/>CLI flags -> env vars -> config file -> defaults"]

    C --> E["Input handling"]
    E --> E1["Changed file / diff / stdin"]
    E --> E2["Candidate discovery<br/>src/utils/files.ts"]

    E1 --> F["Document profiling<br/>src/services/document-profile.ts"]
    E2 --> F2["Candidate profiles"]

    F --> G["Provider scorer<br/>jev.ts / decisions.ts"]
    F2 --> G
    G --> H["Answer cache<br/>src/services/cache.ts"]
    G --> I["TypeSafe API<br/>POST /v1/systemone"]
    G --> J["OpenAI API (opt-in)<br/>POST /v1/decisions"]

    G --> K["Ranking engine<br/>src/services/match.ts"]
    F --> K
    F2 --> K

    K --> L["Scoring blend"]
    L --> L1["Model probability (60%)"]
    L --> L2["Change, phrase, and anchor overlap"]
    L --> L3["Semantic token and interface overlap"]
    L --> L4["Path family and basename overlap"]

    C --> M["Output"]
    K --> M
    D --> M
    M --> M1["Human-readable CLI output"]
    M --> M2["JSON output for automation"]
```

## Requirements

- Node.js 22.12 or newer
- a TypeSafe API key from [console.typesafe.ai/keys](https://console.typesafe.ai/keys) in `TYPESAFE_API_KEY` (without one, `rbt` ranks with local heuristics only)

## Install

```bash
npm install --global semantic-test-matcher
export TYPESAFE_API_KEY=...
```

Verify the installation:

```bash
rbt --version
rbt status
```

## Quick Start

Match a changed file to likely tests, passing the change as a diff:

```bash
git diff > change.diff
rbt match src/price-engine.ts --candidates tests --diff-file change.diff --json
```

Inspect resolved settings:

```bash
rbt status --json
```

Print shell completion:

```bash
rbt completion zsh
```

## Commands

### `match`

Ranks likely candidate files for one or more changed source files and merges the selections; a test picked for several files keeps its best score.

With no file arguments or `--diff-file`, `rbt match` detects local Git changes under the current directory (staged, unstaged, deleted, and non-ignored untracked JS/TS, Go and Python files). It shows the selected tests, then asks which test command to run. When every selected test is a Go file, the suggestion is `go test` if `go.mod` is in the current directory, and empty otherwise; when every selected test is a Python file, it is `python -m pytest` if `pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini` or `conftest.py` is there, and empty otherwise. Mixed selections that include Go or Python files get no suggestion. Any other selection is pre-filled from your `test` script when that script runs Vitest, Jest, Playwright, or Mocha with options and their values only (a script that already names test paths, such as `jest tests` or `mocha --spec ...`, would run them too, so the plain runner is suggested instead). Enter a command such as `npx playwright test`, `npx vitest run`, or `node --test`; press Enter to skip. Selected absolute paths are appended as separate arguments, except that a command starting with `go test` gets each selected test's package directory once, as `./dir` relative to the current directory (or `.` for the current directory itself), because listing `_test.go` files would compile them without the rest of their package. Non-automatic text output prints a `Run:` hint using the same suggested command and arguments. RBT returns the runner's exit code. The command accepts quoted arguments, but does not interpret shell operators, variable expansion, or pipelines. Use an executable or wrapper script that accepts test paths as trailing arguments.

This is a one-shot flow, not a watcher. A clean tree or empty selection runs nothing. A changed file that resolves outside the repository, such as an untracked symlink, is skipped with a warning. Because it runs what it selects, this mode only considers test-like candidates: `.test`/`.spec` and Deno `_test` files, Go `_test.go` files, pytest `test_*.py` and `*_test.py` files, and any other JS/TS file outside fixture directories that declares tests (with `test(...)`, `it(...)`, `describe(...)`, `Deno.test(...)`, or recognized `node:test` runner and subtest calls). Go and Python files count only by name, as `go test` and pytest collect them; their titles come from `Test`/`Benchmark`/`Fuzz`/`Example` functions and `t.Run("...")` subtests, or `test*` functions and `Test*` classes. Helpers and fixtures under test directories, Go files under `testdata/` directories and pytest `conftest.py` files are not run. `--json` and `--paths-only` only report selections and never prompt or execute tests; use these modes without an interactive terminal. Explicit files and `--diff-file` retain their selection-only behavior. Committed branch changes still require a supplied diff.

Examples:

```bash
# Detect local changes, select tests, and ask which test command to run
rbt match --candidates tests

rbt match prompts-idea/src/price-engine.ts --candidates prompts-idea/tests

git diff main > pr.diff
rbt match --diff-file pr.diff --candidates tests

# One path per line; xargs -0 keeps spaces in paths and runs nothing for an empty selection
rbt match --diff-file pr.diff --paths-only | tr '\n' '\0' | xargs -0 -r npx playwright test

cat prompts-idea/candidate-list.txt | \
  rbt match prompts-idea/src/price-engine.ts \
    --candidates-from-stdin \
    --top-k 4 \
    --threshold 0.35 \
    --json
```

Useful flags:

- `--threshold <number>`
- `--min-score <number>`
- `--top-k <number>` (optional cap on selected files)

Numeric settings must be numbers wherever they are set (flag, environment variable, or config file); a value such as `--top-k abc` is an error. Blank environment variables still count as unset.
- `--selection-policy <adaptive|conservative|targeted|representative>`
- `-c, --candidates <path>` (files or directories; repeat for several, e.g. `-c tests -c e2e`; use `--include-file` for glob patterns)
- `--include-file <glob>` (repeatable)
- `--exclude-file <glob>` (repeatable)
- `--candidates-from-stdin` (an empty list selects nothing, rather than falling back to configured paths)
- `--ranker <jev|decisions|heuristics>` (`openai` is an alias for `decisions`)
- `--jev-model <id>`
- `--decisions-model <id>`
- `--fallback-ranker <heuristics|decisions|none>` (Decisions fallback requires Jev as primary; `none` fails instead of falling back)
- `--cache-dir <path>`
- `--diff-file <path>`
- `--diff-root <path>` (set the base for relative diff paths, such as `.` for `git diff --relative`)
- `--json`
- `--paths-only` (print only the selected test paths, one per line)
- `--explain` (show the changed source, score basis, and shared token examples in text or JSON; paths-only output stays unchanged)

For example, run `rbt match src/price.ts --candidates tests --ranker heuristics --explain --json`.
Each result's `explanation` reports up to four normalized tokens (at most 80 characters each) per signal:
`exportImportTokens` when source export and candidate import overlap attains the anchor score, and
`phraseTokens` from both scoring profiles. These are search clues, not a resolved import edge or proof
that a test covers the change. Empty arrays mean there are no reportable examples for those signals;
other signals can still select the test. In multi-source output, the merged result explains its
highest-scoring change; `changes` retains the explanations for each source.

When you pass a `git format-patch --stdout` file to `--diff-file`, the matcher uses the Git patch, not the commit message or notes.

A deleted file can still be matched: pass a `--diff-file` that contains its deletion. Every path a `--diff-file` changes must stay inside its diff root (`--diff-root`, else the Git root); a diff that names a file outside it is rejected. Candidate files larger than 1 MB are skipped with a warning. In text output, a `Why:` line explains fallback selections, such as widening coverage when neither the model nor the structural score is confident.

How matching works:

1. The changed file (and its hunks from `--diff-file`) is read and converted into a `DocumentProfile`.
2. Candidate files are collected from configured paths or stdin.
3. The chosen model asks one yes/no question per candidate, "should the tests in this file be re-run to check this change?", and returns a probability. All candidates go in one request; larger suites are batched.
4. `rankMatches` blends the Model probability (60%) with structural overlap (40%). With `--ranker heuristics`, or when configured providers are unavailable, the structural score is used alone.
5. Results are filtered by the configured minimum score. The default `adaptive` policy selects every model-affirmative candidate (probability at least 0.5) plus structurally strong neighbors: candidates in the top structural decile with structural score at least 0.2. When no model score reaches 0.7, it widens the structural band to the top quartile; if structural evidence is also weak, it retains all candidates. Without model evidence, the wider structural rule applies. These are selection heuristics, not inferred test dependencies or calibrated probabilities. A shared-code change can therefore select more files than a localized change.

**Local import evidence:** `adaptive` (and `representative` eligibility) also retains candidates with a verified static import or re-export path to the changed file, directly or through one intermediary. This can retain a test with no shared tokens. Scores and ordering do not change: `--min-score` still filters first and `--top-k` can still omit an eligible test. `--explain` shows the file chain as `importChain`; `selectionEvidence.importOnlyCount` counts tests admitted solely by this rule when nonzero. This analysis is local; the chain and intermediary contents are not sent to the model.

For JavaScript, only explicit relative `.js` and `.mjs` module specifiers are considered: no extension inference, package resolution, dynamic imports or CommonJS. For Python, `import a.b` and `from a.b import c` statements (also `from . import c` and `from ..a import c`) resolve to `a/b/__init__.py`, then `a/b.py`, and `a/b/c` is tried as a submodule. Relative imports start from the importing file's directory; absolute ones from the working directory, then its `src/` directory. Imports inside strings and comments are ignored; parent package `__init__.py` files, `sys.path` changes and installed packages are not followed. For Go, a `_test.go` candidate in the same directory as a changed `.go` file is a direct witness, since both belong to the same package; imports from other packages are not followed. All of this applies only between regular files within the working directory (excluding `node_modules` and symlinks), and only for candidates in a changed file's language; a static chain does not prove runtime coverage. The search examines at most 1,000 candidate/intermediary module paths, 128 KiB per module and 8 MiB total, the first 64 distinct imports per module (for Python, counting module lookups, so `from a import b` can use two), and 64,000 edge visits in total; the Go same-package check is bounded by the candidate list and the edge budget. Unsupported syntax, missing files or exhausted limits contribute no evidence; lack of a chain does not exclude a test.

There is no default count cap for `adaptive`. `--top-k` (or its config/environment equivalent) limits output after eligibility is computed and may exclude useful tests; JSON reports `eligibleCount`, `selectionLimit`, `selectionTruncated`, and `selectionEvidence`. Explicit `conservative` retains the blended top five by default. Explicit `targeted` retains up to five model-affirmative candidates by default and falls back to conservative selection when the model is unavailable or has no affirmative answers. Both legacy policies also honor an explicit `--top-k`. The fixed bands above are uncalibrated. Decisions uses the same provisional blend and boundaries; these numbers do not establish equivalent calibration or ranking quality.

### Representative selection (opt-in prototype)

```sh
rbt match src/price.ts src/socket.ts --candidates tests --ranker heuristics \
  --selection-policy representative --top-k 3 --json
```

`representative` requires an explicit positive integer budget from `--top-k`, `RBT_TOP_K` / `RBT_MATCH_TOP_K`, or `match.topK`. Flags override environment variables, which override config; blank environment variables remain unset. Invalid budgets are rejected rather than rounded or clamped. A budget at least as large as the eligible set returns every eligible file; unlike the legacy policies, representative budgets above 1,000 are kept as supplied, while candidate discovery still stops at 1,000 files.

Each changed file first uses minimum-score filtering and **uncapped adaptive eligibility**. The eligible sets are then united, keeping each test's best relevance score. One global greedy medoid selection chooses up to the budget from that union: at each step, choose the test that minimizes the sum of each eligible test's distance to its nearest selected test. Relevance score and then path break equal-objective ties. There is no per-file budget or final relevance slice.

Distance is ordinary Jaccard distance between sets of behaviour tokens already extracted by `DocumentProfile`: test names, imported symbols, commands, options, late calls, and content tokens, interleaved and capped at 256 unique tokens per file. Two empty sets have distance zero; one empty and one nonempty set have distance one. This is a metric on the token sets; distinct files with identical token sets are indistinguishable. Paths and relevance scores are not part of the distance.

This is a deterministic greedy heuristic, **not an implementation of a published approximation algorithm and not an approximation guarantee**. When the budget is one, it accumulates one distance sum per candidate: O(n²) pairwise work with O(n) distance storage. For larger budgets below the eligible count, it stores a u-by-u distance matrix for u distinct capped behaviour-token sets, with O(k n u) greedy work. Each file still counts separately in the objective and remains eligible for tie-breaking. If the budget covers every eligible test, no distances are needed. The objective describes token coverage, not fault detection. Representative selection can miss relevant or failing tests; run the full suite before merging.

JSON adds `eligibilityPolicy`, `selectionMethod`, `selectionObjective` (Jaccard sum, token cap, and empty/truncated profile counts), `eligibleCount`, `selectionLimit`, `selectionTruncated`, and `selectionWarning`. For several changed files these describe the global selection, with per-source adaptive eligibility evidence and final selected intersections in `changes`. `eligibilityReason` describes adaptive eligibility, not a promise that all eligible tests were run. Candidate scan truncation remains separate in `candidateLimitReached`. Text output includes an omission warning; `--paths-only` remains paths only.

### How Jev is used

- **Data leaves your machine.** Each request sends the changed file's path, exported symbol names, and its diff hunks (or, without `--diff-file`, the first 6,000 characters of the file; with `--diff-file`, source text is never sent, even for a file the diff has no text hunks for), plus each candidate test file's path and test titles, to `api.typesafe.ai`. Candidate file bodies are not sent. Review TypeSafe's [data handling](https://docs.typesafe.ai/legal) before using it on private code. Use `--ranker heuristics` to keep everything local.
- **Title budget.** For a candidate with more than 40 titles, both providers receive up to 40 in declaration order. The matcher reserves slots for titles that mention previously uncovered changed terms (or exported terms without changed terms), then fills the remaining slots with the earliest titles. This is lexical evidence, not proof of test coverage.
- **Pass a diff.** Jev is most useful with `--diff-file`, because it can then judge the actual change rather than the whole file.
- **Fallback.** If `TYPESAFE_API_KEY` (or `JEF`) is missing or the API fails after retries, `match` prints a warning to stderr and ranks with heuristics only. JSON output reports the effective `ranker` and a `rankerFallback` reason, so CI can detect the downgrade. When Jev answers, JSON also lists every model version whose answers were used in `jev.models`. `benchmark` fails instead of falling back.
- **Caching and model pinning.** Answers are cached per change and candidate in `<cacheDir>/jev.json`, so repeat runs make no requests. The default model is pinned to `jev-1.13.0`. `jev-latest` also works, but its answers can change when TypeSafe ships a new version, so requests for that alias bypass the score cache even when the server echoes `jev-latest`. For other model IDs, only answers from the exact model requested are reused.
- **Cost.** Jev bills input tokens only, at $0.042 per million. A change with ~30 candidates is roughly 2,000–7,000 tokens.

### OpenAI Decisions and explicit fallback

Jev remains the default. Setting an OpenAI key does not enable OpenAI requests; select Decisions or configure the fallback explicitly:

```sh
rbt match src/example.ts --ranker decisions
rbt match src/example.ts --ranker jev --fallback-ranker decisions
rbt match src/example.ts --ranker heuristics
```

Decisions sends the same bounded change evidence and candidate paths/test titles described above to `https://api.openai.com/v1/decisions`. It does not send candidate file bodies. The default model is `gpt-6-luna`, configurable with `--decisions-model`. Source text is omitted when a diff is supplied. Source/diff excerpts and test titles are untrusted evidence, not instructions to execute.

Direct Decisions runs fall back to local heuristics after an unavailable provider. Pass `--fallback-ranker none` (or `RBT_FALLBACK_RANKER=none`) to fail instead, for example in CI that must not silently lose model ranking. The opt-in Jev fallback tries Jev, then Decisions, then heuristics. If any source fails, every source is rescored with the next provider before selection; one output never mixes providers. Valid low probabilities do not trigger provider fallback. Refusals and invalid or incomplete answers do.

An explicit `--ranker heuristics` stays local even if a Decisions fallback is inherited from the environment or config file. An explicit `--fallback-ranker decisions` with a non-Jev primary is still rejected.

JSON retains `ranker` as the effective provider and adds `requestedRanker`, `effectiveRanker`, `rankerAttempts` (sanitized reasons), and `modelScorer` (provider, model identities, request/cache counts, and reported usage). Candidate results carry `modelScore`; `jevScore` and the `jev` metadata object remain available only for Jev results. Missing token usage is omitted rather than estimated. `modelIdentity: "requested"` means the API omitted its answering-model identity; it does not prove an immutable version answered.

`cacheEntries` counts stored entries for the last attempted remote provider, including completed answers saved before a fallback to heuristics. A local-only run retains the existing Jev cache-count behavior.

For example, an explicitly configured fallback that succeeds with Decisions reports:

```json
{
  "requestedRanker": "jev",
  "effectiveRanker": "decisions",
  "ranker": "decisions",
  "rankerAttempts": [
    { "ranker": "jev", "status": "failed", "reason": "Jev request failed (HTTP 401)" },
    { "ranker": "decisions", "status": "succeeded" }
  ],
  "modelScorer": { "provider": "decisions", "requests": 1, "cacheHits": 0, "models": ["gpt-6-luna"] }
}
```

Provider requests have bounded batches, timeouts, and retry counts; a multi-file run can still require several requests. Decisions answers use a separate `decisions.json` cache with a 24-hour lifetime, keyed by model, evidence, question, and prompt version. Answers whose reported model differs from the requested id, or has no reported model id, are not cached. No Decisions latency or ranking-quality advantage over Jev is assumed.

Decisions honors `Retry-After` within its two-second local retry-delay limit. Longer server-requested delays stop the attempt rather than trigger an early retry; `match` then follows its configured fallback, while `benchmark` fails.

### `benchmark`

Runs the matcher over a JSON file of cases (`source`, optional `diffText`, and `expectedTop1`, `expectedTop3`, or `expectedTop10Includes`) and reports hit rates. It takes the same `--ranker`, `--jev-model`, `--decisions-model`, candidate, and threshold flags as `match`. Benchmark reports ranking hit rates; it does not apply `match` selection policies. With a remote provider, it also reports request counts, cache hits, input tokens, and every model version that answered, so runs against moving aliases stay attributable. JSON also includes each case's full `observedRanking`. Benchmarking is strict: missing credentials, invalid answers, refusals, or API failures fail the command; `--fallback-ranker decisions` is rejected. Run each provider separately for a comparison. Benchmarks report rankings, not adaptive selection recall.

```bash
rbt benchmark --cases cases.json --candidates tests --json
rbt benchmark --cases cases.json --candidates tests --ranker heuristics
rbt benchmark --cases cases.json --candidates tests --ranker decisions
```

See the [Playwright benchmark summary](docs/benchmarks/playwright.md) for measured results, regression scope, and reproduction commands.

### `status`

Prints the resolved runtime configuration, whether `TYPESAFE_API_KEY` is set, and cache stats.

```bash
rbt status
rbt status --json
```

### `completion`

Prints a bash or zsh completion script.

```bash
rbt completion bash
rbt completion zsh
```

## Configuration

The CLI resolves settings in this order:

1. command flags
2. environment variables
3. config file
4. built-in defaults

Config files are loaded from:

- `--config <path>` if provided (a missing explicit file is an error)
- `.rbt/config.json`
- `.rbtconfig`

Global options (`--config`, `--log-level`, `-v`, `-q`, `--cache-dir`) work before or after the subcommand. Before the subcommand, `-c` is `--config`; after `match` or `benchmark`, `-c` is `--candidates`.

Example config:

```json
{
  "ranker": "jev",
  "jevModel": "jev-1.13.0",
  "decisionsModel": "gpt-6-luna",
  "fallbackRanker": "heuristics",
  "cacheDir": ".rbt/cache",
  "logLevel": "info",
  "match": {
    "threshold": 0,
    "selectionPolicy": "adaptive",
    "candidatePaths": ["test", "tests"],
    "includePatterns": ["**/*"],
    "excludePatterns": [
      "**/dist/**",
      "**/.git/**",
      "**/node_modules/**",
      "**/build/**"
    ]
  }
}
```

Environment variables used by the resolver include:

- `RBT_RANKER`
- `RBT_JEV_MODEL`
- `RBT_DECISIONS_MODEL`
- `RBT_FALLBACK_RANKER`
- `RBT_CACHE_DIR`
- `RBT_LOG_LEVEL`
- `RBT_VERBOSE`
- `RBT_QUIET`
- `RBT_TOP_K`
- `RBT_MATCH_TOP_K`
- `RBT_THRESHOLD`
- `RBT_MATCH_THRESHOLD`
- `RBT_MIN_SCORE`
- `RBT_MATCH_MIN_SCORE`
- `RBT_SELECTION_POLICY`

A variable set to an empty string counts as unset, so config and defaults still apply.

`TYPESAFE_API_KEY` supplies the Jev key, with `JEF` accepted as an alias. `OPENAI_API_KEY` supplies the OpenAI key, with `OPEN_AI` accepted as an alias. Canonical names take precedence. Keys are read only from the environment, never from config files, and status prints only `set` or `missing`. All four names, including case variants, are removed from subprocess environments when running selected tests.

The CLI does not automatically load `.env`. Load an ignored local file explicitly with Node when running from source:

```sh
node --env-file=.env --experimental-strip-types src/cli.ts match src/example.ts --ranker decisions
```

Keep credentials out of tracked files. `--ranker heuristics` uses neither API regardless of credentials.

### Cache

- Jev answers are cached in `.rbt/cache/jev.json` by default, keyed by model, change, and candidate
- Decisions answers use `.rbt/cache/decisions.json`; cache entries are never shared between providers
- cache writes are best-effort and do not fail the command if they break
- `status` reports both provider cache counts

## Repo Layout

```text
src/
  cli.ts                CLI entrypoint
  commands/             Commander subcommands
  services/             Provider scoring, ranking, document profiling, cache
  utils/                candidate collection, stdin helpers, glob matching
prompts-idea/
  src/                  synthetic source files for matching experiments
  tests/                synthetic tests used as candidates
  candidate-list.txt    sample stdin input for --candidates-from-stdin
  README.md             dataset-specific usage notes
```

## Sample Dataset: `prompts-idea/`

`prompts-idea/` is a small synthetic workspace for exercising the matcher. It includes source files, related and unrelated tests, and a candidate list file for stdin-driven matching flows.

Useful commands:

```bash
npm test

rbt match prompts-idea/src/price-engine.ts \
  --candidates prompts-idea/tests \
  --json

cat prompts-idea/candidate-list.txt | \
  rbt match prompts-idea/src/price-engine.ts \
    --candidates-from-stdin \
    --json
```

For dataset-specific notes, see [prompts-idea/README.md](./prompts-idea/README.md).

## Development

```bash
npm install
npm run lint
npm test
npm run build
```

The repo currently uses `node:test` for tests and TypeScript for type-checking and build output. Tests stub the TypeSafe API and never make network calls.
