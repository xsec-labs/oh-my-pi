# xsec fork

This repository is XSec's fork of [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi). XSec Desktop ships the single-file `omp` binary built from the `xsec` branch. The fork exists so the few changes Desktop needs live in source instead of being patched into an installed copy.

The repository is public. Never commit keys, account details or customer data: a commit pushed to a fork stays readable by its hash even after its branch is deleted.

## Branches and tags

| Ref                    | Content                                         | Rule                                                     |
| ---------------------- | ----------------------------------------------- | -------------------------------------------------------- |
| `main`                 | Mirror of upstream `main`                       | Fast-forwarded by the sync job only                      |
| `xsec` (default)       | An upstream release tag plus the fork's commits | Pull requests only; upstream is merged in, never rebased |
| `xsec-18`              | The old line, only while `xsec` changes upstream line | Pull requests only; urgent fixes (see Old line)    |
| `v<upstream>-xsec.<n>` | A fork release                                  | `<n>` counts fork releases on one upstream version       |

Open pull requests against `xsec` in this repository. GitHub preselects upstream as the base of a pull request from a fork, so name the base explicitly.

## Where fork code goes

Fork code lives under prefixes upstream does not use, so merging upstream never conflicts on it:

- `packages/coding-agent/src/xsec/` for implementation
- `packages/coding-agent/test/xsec/` for tests
  - Contract fixtures in `test/xsec/contract/fixtures/` import nothing from OMP's source, types included: in source mode (`XSEC_CONTRACT_OMP` unset), a type import from OMP's source made the child fail its next prompt with `Missing 'default' export` for the browser prelude. Each fixture declares the shapes it uses itself.
- `crates/pi-shell/src/xsec/` for the Rust code the fork adds to the shell crate (the raw bash spill)
- `scripts/xsec/` for CI scripts
- `.github/workflows/xsec-*.yml` for workflows

An upstream file may only gain the lines that call into `src/xsec/`. Each such file is listed in `upstream-allowlist.txt` with a line budget and the upstream test paths that cover it. `check-upstream-diff.ts` fails a pull request that changes any other upstream file, goes over a budget, or lists a test path that matches no `*.test.ts` file.

Do not change these, listed or not; `check-upstream-diff.ts` fails on each of them:

- package versions (the `version` field of a `package.json`). Upstream rewrites them on every release, and a compiled binary only embeds a native addon whose version stamp equals the package version.
- `CHANGELOG.md` files. Upstream rewrites them on every release. Describe fork changes in the pull request and the fork release notes.
- upstream's workflow files. They are disabled under Actions in the repository settings, because they need upstream's runners and publishing secrets. `check-workflows.ts` also fails when one is enabled.

Upstream's development rules in [AGENTS.md](../../AGENTS.md) apply to fork code too.

## CI

`.github/workflows/xsec-ci.yml` runs on pull requests to `xsec` and `xsec-18`, and on pushes to them, in two modes.

Every run:

- **Fork scope**: `check-upstream-diff.ts`, `check-workflows.ts` and the tests of `scripts/xsec`.
- **Lint, type check & web build**: upstream's `ci:check:full` and `collab:web:build`.
- **Fork and related tests**: every test under `packages/coding-agent/test/xsec/`, upstream's CLI smoke entry (`ci:test:smoke`), and the upstream test files that the test paths in `upstream-allowlist.txt` name (`scripts/xsec/list-test-paths.ts`). Each file runs from its package directory with one process and a 120 s ceiling per test, as upstream runs them.

Sync pull requests (head branch `sync/*`, the name the sync workflow gives its branches) and manual runs also run upstream's full pull-request suite, unless a manual run sets `full_suite` to false: the nine entries of its `test_*` jobs, with upstream's scripts, shards, concurrency (4, the native shards included) and timeouts. Each runner entry runs through `run-full-suite.ts`, which judges its result (below). The CLI smoke entry runs as it is. The matrix installs no addon of its own: its jobs wait for the everyday job, download the `pi-natives-linux-x64` artifact that the everyday job uploads (the addon it installed or built), and run the same raw-spill probe on it. A failing everyday job does not stop the matrix; a missing artifact fails the download step.

**Known failures.** `upstream-known-failures.txt` lists upstream tests that fail on this fork's full-suite runs, one `<test file> :: <test name>` per line. It holds the entry for `test/tools/browser-relay-detach.test.ts`, "reports a cancel that lands during the re-adoption as a cancel", which fails intermittently in `Test coding-agent native 3/3` on GitHub-hosted runners. The file's comments give each entry's evidence. The tests still run; they are neither skipped nor quarantined.

`run-full-suite.ts` runs each runner entry unchanged and judges its output. The entry passes only when the script ran to completion (its summary accounts for every chunk of `bun run <script> --dry-run`, or a sequential run exited 0), every failing chunk exited 1 and names its failing tests, and every failing test is on the list. Anything else fails the job: an unlisted failure, a chunk that exits with another code (a crash, an OOM kill or a watchdog timeout), a failure that names no test, or a run that did not finish. The accepted failures are written to the job summary. When a listed test's file is in the plan and the test did not fail in the run (it passed or was skipped), the job warns, so a fixed test leaves the list.

The judge reads the runner's report, so one limit remains. Bun 1.4.4, the version checked here and the one the everyday job ran (the workflows accept 1.4.4 or later), reports an error that fires while a test runs, or between two tests, as a failure of that test or of the next one, and the report names it. A listed test is then accepted by its name, even when the error was not its own. The report also leaves out bun's per-file counts when every failing test is named, so the judge cannot check those counts against the names. A change to the list needs a fork pull request, a T-37 review, and evidence that the test fails on unmodified upstream code: three consecutive failing runs of the same job, or a reproduction on demand locally. A failed job is re-run once, and both attempts are recorded in the [run log](full-suite-runs.md). A test that passes on the re-run does not count toward the three. Everyday runs never read the list.

Not run here: the Rust license check (`cargo-deny`), upstream's bazel and native addon build jobs (the everyday job builds the host addon instead when a run changes Rust or the prebuilt addon has no raw spill, see below), the install method smoke tests (`ci:test:install-methods`), and the release jobs, which `xsec-release.yml` runs instead (see Releases). The rest need upstream's runners or publishing secrets.

The everyday job installs the prebuilt addon in a run that changes no Rust, then runs `check-raw-spill-addon.ts` on it. `fetch-natives.ts` installs every `.node` file of `@oh-my-pi/pi-natives-<tag>` at the version the checkout is based on, and checks the tarball against the registry's `sha512` integrity value. Upstream's own pull-request jobs take `@latest` instead; the fork pins the version so the addons match the checkout. The npm addon has no raw bash spill option, so the probe fails and the everyday job builds the host addon from its checkout, with the `ci` cargo profile and a cargo cache (step `Build pi-natives from this checkout`). A run that changes Rust (`crates/**`, `Cargo.*`, `.cargo/`, `rust-toolchain.toml`) builds it without the probe. Until upstream publishes an addon with raw spill, every everyday run builds. The raw bash spill tests load the built addon. A run that also runs the matrix (sync pull requests, and manual runs with `full_suite`) uploads that addon for the matrix, so the addon is built once per run.

Manual runs (`workflow_dispatch`) take two inputs. `compare_with` is a full commit SHA that the Rust-change check compares HEAD with; empty builds the addon, and the branch head checks the path of a run that changes no Rust. `full_suite` (default true) leaves the full suite out when false.

CI and releases use GitHub-hosted runners only. Never attach a self-hosted runner to this repository: a pull request could run its code on it.

## Releases

`.github/workflows/xsec-release.yml` builds the binaries XSec Desktop ships. Pushing a tag `v<upstream>-xsec.<n>` publishes a GitHub Release in this repository, once `tag_guard` has checked the tagged commit. Push a release tag only on a commit of `xsec` (or `xsec-18`) that has its own `xsec CI` push run, and only when that run is green. The merge commit that lands a pull request has such a run; a commit inside the pull request does not, so `tag_guard` refuses a tag on it. If the tag was pushed before that run finished, `tag_guard` refuses it too. Once the run is green, re-run the tag's workflow run from the Actions page; pushing the tag again is not needed. The release workflow does not run the tests again, and `tag_guard` checks the CI run, not the tests themselves.

**Tag ruleset.** The repository has a tag ruleset, `xsec-release-tags`, for `v*-xsec.*`. It restricts creating, updating and deleting matching tags and blocks force pushes. Its bypass list holds the two accounts listed in the ruleset (the owner and the org account); see the ruleset in the repository settings. A ruleset cannot check a tag's branch or its CI run, so `tag_guard` does. Both run from the tagged commit, so a tag on a commit that changes the workflow or the script could skip the guard. A tag on a commit older than this workflow has no `tag_guard` job at all, so for such a tag the ruleset is the only check. The ruleset is what keeps anyone else from pushing such a tag. A manual run can create one only through `create_release_tag`, described under Manual release below.

A manual run (`workflow_dispatch`) on any branch builds, smokes and checksums the same assets and publishes nothing. Its `omp-release-assets` artifact can be downloaded to check them. `tag_guard` runs on a manual run too, against the commit the run started on, so a run from a branch other than `xsec` or `xsec-18` shows that job as failed, as a tag there would. A manual run creates a tag only when `create_tag` is set, as described under Manual release.

**Manual release.** A manual run with `create_tag` set creates the release tag itself. Give `commit` the full SHA of `xsec`'s head and `version` the tag, for example `v18.20.2-xsec.1`. `create_release_tag` runs only after `release_assets` and `tag_guard` pass, and it accepts only the commit the run started on: it fails unless `commit` is that SHA and `version` has the tag form. It then creates the tag with `RELEASE_TAG_TOKEN`, and the tag run publishes the release as described above.

`RELEASE_TAG_TOKEN` is a secret of the `xsec-release` environment, which deploys from `xsec` only. Its token belongs to a bypass account of the tag ruleset, so only `create_release_tag` reads it, and that job checks out no code. A repository admin sets it up once:

1. Under Settings → Environments, create `xsec-release` with the deployment branch rule *Selected branches*: `xsec` only. The rule is required: without it, a workflow on another branch could use the token.
2. Optionally, add a required reviewer, so each release waits for one approval. Without one, anyone who can run this workflow on `xsec` can create a release tag for a commit that passed.
3. Add the environment secret `RELEASE_TAG_TOKEN`: a fine-grained personal access token of the bypass account, with resource owner `xsec-labs`, the repository `oh-my-pi` only, and *Contents: Read and write*. Let it expire within 90 days, and renew it before then. Do not store it as a repository secret, which every workflow run on every branch can read.

- `tag_guard`: runs `scripts/xsec/check-release-tag.ts` on the commit. It fetches `xsec` and, where it exists, `xsec-18`, requires the commit to be reachable from one of them, and requires the newest `xsec CI` push run on the commit, among those of the branches that contain it, to be completed and successful. The job reads only: its token needs `actions: read` to list the runs. `publish` waits for it.
- `release_binary`: one job per target. Installs the target's prebuilt natives with `fetch-natives.ts`, builds with `bun run ci:release:build-binaries` (`RELEASE_TARGETS=<target>`), and signs the macOS binaries ad hoc with `scripts/ci-macos-sign.sh`.
- `release_smoke`: runs each binary on its own platform with `--version` and `--smoke-test`. On macOS it also checks the code signature.
- `release_assets`: writes `SHA256SUMS` and checks it against the binaries.
- `publish` (tag pushes only): starts after `release_assets` and `tag_guard` pass. It creates the release as a draft with the five assets, then publishes it. It uses the workflow's own token, with `contents: write` on this job only, and no secrets. If a release already exists for the tag, the job stops; delete that release before publishing the tag again.

**Publishing without the darwin-arm64 smoke job.** When a release run built all four binaries and only the darwin-arm64 smoke job did not run (GitHub assigned no macOS arm64 runner), `.github/workflows/xsec-release-publish.yml` publishes the tag. First run that binary by hand on a macOS arm64 machine: `codesign --verify --strict`, `--version`, `--smoke-test`, and `bun test --parallel=1 test/xsec/contract` with `XSEC_CONTRACT_OMP` naming it (keep `HOME` and `TMPDIR` in the system temporary directory, not under your home folder, or contract tests fail). Then run the workflow on `xsec` with the tag, the run id and the binary's SHA-256. It requires the tag to pass `tag_guard`'s check, the run to be finished, every other build and smoke job to have passed, and the darwin-arm64 smoke job never to have started. Run artifacts expire after two days; after that, run the release workflow again. Do not attach a self-hosted runner to this public repository to avoid this step.

**Old line (`xsec-18`).** While `xsec` moves to a new upstream line, `xsec-18` keeps the previous one, so an urgent fix can still be released on it. The branch does not exist until it is needed.

- Create it from a head of `xsec` that already accepts `xsec-18` in `check-release-tag.ts` and in the triggers of `xsec-ci.yml`: a tag run uses the workflow and the script of the tagged commit. The push that creates it starts an `xsec CI` run on that commit, and a tag on that commit waits for the run.
- Change it by pull request only, and merge every fix into `xsec` too.
- Release as on `xsec`, with the next `<n>` of its upstream version, by having a bypass account of the tag ruleset push the tag. `create_release_tag` cannot tag it: the `xsec-release` environment deploys from `xsec` only, and letting `xsec-18` deploy would give that branch the tag token. `xsec-release-publish.yml` still runs on `xsec` for a tag of either line.
- The sync job never touches it.

Release assets:

| File | Binary |
| --- | --- |
| `omp-linux-x64` | Linux x64, `bun-linux-x64-baseline` |
| `omp-darwin-arm64` | macOS arm64 |
| `omp-darwin-x64` | macOS x64 |
| `omp-windows-x64.exe` | Windows x64, `bun-windows-x64-baseline` |
| `SHA256SUMS` | SHA-256 of the four binaries above |

`SHA256SUMS` has one line per binary, sorted by file name: the 64 lowercase hex digits of the SHA-256, two spaces, the file name, and a newline. Check it with `sha256sum -c SHA256SUMS` on Linux, or `shasum -a 256 -c SHA256SUMS` on macOS. The file names carry no version; the release tag gives the fork version. Upstream's releases name their checksum file `SHA256SUMS.txt`; the fork's file has no extension.

For XSec Desktop:

- The tag is the fork version, for example `v18.20.0-xsec.1`. `omp --version` still prints the upstream version (`18.20.0`): the build takes no fork identifier, and adding one would change an upstream file. Desktop identifies a build by its tag and SHA-256, not by `--version`.
- The release notes name the tag, the commit it was built from and the upstream version.
- macOS binaries are signed ad hoc with the release entitlements. They are not Developer ID signed and not notarized. The Windows binary is not signed.
- Each binary embeds the upstream native addon of its target, `@oh-my-pi/pi-natives-<target>` at the upstream version.
- A release holds only the five files above: no npm packages, no browser relay archive, no `LICENSE`, and no musl or arm64 Linux or Windows binaries.

## Sync with upstream

`.github/workflows/xsec-sync.yml` runs `scripts/xsec/sync.ts` every day at 04:17 UTC and on `workflow_dispatch`. Its `dry_run` input plans and reports without pushing, opening or merging anything. Each run does these steps in order:

1. Fast-forwards `main` to upstream's `main`. If `main` has commits upstream does not have, the run fails.
2. Takes the newest upstream release tag `v<x.y.z>` that is newer than the version on `xsec`. Pre-release and fork tags are ignored, and versions compare by number, so 18.10.0 is newer than 18.9.0. At most one sync pull request is open: while `sync/v<version>` is open, a newer release waits until it merges.
3. Opens `sync/v<version>` with one merge commit of that release into `xsec`, and a pull request against `xsec`. On a conflict nothing is pushed: the run fails, and its summary lists each conflicting file with the upstream commits that touched it. Adapt the fork's change on `xsec` so the release merges cleanly, then run the workflow again.
4. Merges the pull request on a later run, with a merge commit, once all of these hold:
   - it merges cleanly into the current `xsec`, and its head is exactly that merge: no commit of the fork's own, and no edit to the merged tree;
   - it changes no file under `scripts/xsec/`, `packages/coding-agent/src/xsec/`, `packages/coding-agent/test/xsec/` or `.github/workflows/xsec-*.yml`, and under `.github/workflows/` it only edits or deletes files: an added file would start running in the fork as a new workflow, so it stays for review (upstream's workflows stay disabled, and `check-workflows.ts` fails a run where one is enabled);
   - no workflow outside `.github/workflows/xsec-*` is enabled in the repository: the run lists them with its own token just before the merge, and keeps the pull request open if it cannot read the list;
   - it has at least one check, every check on its head is completed and green (`success` or `skipped`), and the commit status is not pending or failed.

   Anything else stays open for review. No check needs to be required in the repository settings: the run reads the check results itself. Auto-merge happens on a scheduled or manual run, so the merge can wait up to a day after the checks finish. A skipped check counts as green, so a job that its own `if:` skips on a sync pull request cannot hold it up. Any new `if:` on a job in `xsec-ci.yml` needs a T-37 review for that reason. A head with no check run at all also stays open, so a workflow that fails before any job starts holds the merge back.

    The policy does not cover `.github/actions/**`: upstream can already change what the checks do through `package.json` scripts and the tests themselves, and the fork ships upstream's code. xsec-ci runs with a read-only token and no secrets.

5. When `xsec` moves on while a sync pull request is open, the run rebuilds its branch on the new head, so the checks run on the merged result. It rebuilds only a branch that still holds the workflow's own merge. Any other content on a sync branch is left for a person.

A sync pull request closed without merging is not reopened. Delete its branch to let a later run open a new one.

**Token.** `OMP_SYNC_TOKEN` is a fine-grained personal access token for this repository only. It needs read and write access to **Contents** (pushes to `main` and the sync branches), **Pull requests** (opening, updating and merging the sync pull request) and **Workflows** (pushes that change a file under `.github/workflows/`). Metadata read comes with them. The run uses it for writes only: pushes, opening and updating the sync pull request, and merging. The workflow's own token cannot push a change to a workflow file, and a push or pull request made with it does not start CI, so it is never used for writes. The run reads with the workflow's own token, which the job grants read access to contents, pull requests, checks, commit statuses and Actions (the workflow list is read just before each merge). When GitHub refuses a write for lack of a permission, the run fails and its error names the permission to add. A merge that GitHub refuses with 405 or 409 is not a failure: the pull request stays open for a later run. Only the two steps that use the token see it, the presence check and the sync itself. The checkout and the setup actions never do. It reaches git and the API per command and is never stored in `.git/config`. Never print it or commit it.

**Runners.** GitHub-hosted only. The merge uses `git merge-tree --write-tree`, which needs git 2.38 or newer; `ubuntu-24.04` ships a newer git.

**Masking goldens.** `packages/coding-agent/test/xsec/masking-golden.json` holds the digests of the seeded corpus that `masking-golden.test.ts` checks. They regenerate only in a sync pull request that names the upstream change (`bun packages/coding-agent/test/xsec/masking-golden.ts --write`). A digest that differs in any other pull request means the masking output changed, so the change is fixed, not the digest. The corpus has 300 cases, and all 300 digests were taken at 24b99c63. Cases 0 to 239 are the plain corpus. Cases 240 to 299 also mix in placeholder-shaped tokens that no obfuscator generated, so the scan rejects candidates in them: 2,977 rejections over those 60 cases at 24b99c63, and none in the first 240.

## Known gaps in model discovery

`models.discovery: configured` limits the discovery that `ModelRegistry` starts. Three paths sit outside that limit. Each one lists the condition under which it sends a request. The package 7 probe on the built binary decides whether one of them needs a fix before package 2.

A registry built without settings follows the process's global settings. With none loaded, `all` applies, and that fallback is logged once.

- **LiteLLM usage.** The usage provider for `litellm`, and for every `discovery.type: litellm` provider, is registered whatever `models.discovery` says. It requests `<base URL>/v2/user/info`, and `<base URL>/key/info` for keys that start with `sk-`, only when usage is read for a LiteLLM API key. The base URL is the provider's configured one, or the built-in default for `litellm`. This is usage reporting, not model discovery. The phase 0 probe saw no LiteLLM host at session start.
- **Extension dynamic managers.** A provider that an extension registers with `fetchDynamicModels` runs its own function on every discovery pass, session start included. The limit does not filter these managers, and the guard does not see the function's requests. Desktop's extensions register no such provider today.
- **Cursor.** In `configured` mode, Cursor discovery runs only when `cursor` is listed in `models.yml`. It then calls the configured base URL, or `CURSOR_DEFAULT_BASE_URL`, with the global `fetch`, and with an HTTP/2 client when that fails. Neither goes through the guard.

## Masking limits

- Tool and function names (`tools[].name`, and the names the model writes in tool calls) are not masked: providers take function names made of `[a-zA-Z0-9_-]` only, the factory-droid provider here sanitizes tool names to that set (`packages/ai/src/providers/factory-droid/tool-names.ts`), and every placeholder starts with `$$`, which is outside that set.
- Schema strings other than `description` (`enum`, `default`, `examples`) are not masked: the agent loop (`packages/agent/src/agent-loop.ts`) validates a call's arguments against the schema before it restores the placeholders, so a masked enum would reject valid calls.
- **Derived forms of a masked value** (`src/xsec/secret-derived-forms.ts`). A tool that receives a restored value can print something computed from it, and the obfuscator does not know that a digest belongs to a value: a five-character password is recovered from its SHA-256 by brute force. Each provider request therefore also masks, in user, developer and tool result messages, these forms of every value the registry holds: base64 (standard and URL-safe, padded or not, wrapped over several lines as `base64` and `openssl` do, and the part of it a value fixes when it sits inside a longer base64 text, as in a Basic authorization header), hex, percent-encoding, and MD5, SHA-1, SHA-256 and SHA-512 (also of the value plus a newline) as hex (whole, or a prefix or suffix of at least six characters) and as base64. The match is replaced by `[masked derived value]`, and the system prompt of a masking session gets one more line asking the model not to derive output from a placeholder (`DERIVED_VALUE_NOTICE`). Not covered: the value reversed, spelt out character by character, hex with spaces between the bytes (`xxd`, `od`), the digest of the value plus `\r\n`, a digest cut in the middle, XOR or encryption, and any model that sets out to leak. The notice asks, it does not enforce.  A value found by a regex is minted while the request is masked, so its forms are masked in the same request.
- **Round trip at a seam.** A placeholder-shaped token in the input that `obfuscate` does not generate can join a placeholder where a secret was replaced: `$$WB2ORD` followed by a new placeholder reads as the rejected candidate `$$WB2ORD$$`. `deobfuscate` replaces with a global regex, which does not resume inside a rejected candidate, so the placeholder after it stays in place. Reproduced at 24b99c63 too. A fix changes deobfuscated output, which the golden digests cover, so it needs its own change. `masking-rejected-candidates.test.ts` leaves `$` out of its round-trip texts for this reason.

The three ACP entries below are cases where the ACP client does not get the restored text, and why. Masking must not be switched on, off or re-keyed during a session. Desktop sets `secrets.enabled` once, when it starts OMP, so the first two of them do not arise there.

- **Masking turned on mid-block.** A placeholder that starts before the obfuscator is set reaches the client as written. The text sent before the switch was passed through unchanged, and only the text after it is restored.
- **Masking turned off, or the obfuscator replaced, mid-block.** The restorer keeps the block's held text and its sent count from the old obfuscator, so the client can get text out of order, lose some of it, or get a fragment of a placeholder. Not fixed in this change.
- **Sub-agent progress snapshots.** A sub-agent's progress carries the tail of its output. A placeholder that a snapshot's truncation cuts short cannot be restored, so the client can show that partial text. Nothing is held back for it. The sub-agent's final output is restored whole.

## Known gaps in masking cost

`SecretObfuscator.obfuscate` (`packages/coding-agent/src/secrets/obfuscator.ts`) grows faster than linearly with the number of matches in some shapes. `bun scripts/xsec/masking-scaling.ts` measures it on synthetic text, and a child that runs past its budget is reported as stopped. The times below are single runs on a shared 4-vCPU container, and each one names its checkout. Repeated runs of the same code differed by about 12 percent there, so read them as orders of magnitude. The line numbers are for the obfuscator at this branch's head.

Package 14b batches the obfuscate-mode regex edits into one pass per regex entry (`writeMatch` and `applyTextEdits` in `src/xsec/text-edits.ts`) and keeps the next occurrence of each plain secret in an occurrence cursor (`src/xsec/occurrence-cursor.ts`), which answers any order of queries rather than only the left-to-right order `emitChunk` uses. Obfuscate-mode output is unchanged: the golden digests were taken before the change (see Masking goldens under Sync with upstream). Three items remain.

- **Replace mode.** The per-match copy with `replaceRange` still runs in replace mode, at `obfuscator.ts` lines 921 to 922, 928 to 929, 1237 to 1238 and 1503 to 1504. Desktop's secrets file also has replace-mode entries (an alias word, or a rule with a replacement), so this path is in use. In replace mode a match reads text that an earlier edit already changed (`replaceEnd`, line 886), so batching those edits needs an equality test of its own. The script runs obfuscate mode only, so replace mode has no measurements yet.
- **Matches over existing placeholders.** Each match is checked against every placeholder range already in the string (`obfuscator.ts` lines 1809 and 1890 to 1954; `placeholder-scan.ts` lines 113 and 241), so the time grows with matches times placeholders. Package 11b (PR #25) adds one source of these matches: `maskOutboundContext` (`src/xsec/outbound-context.ts`) masks the system prompt and the tool descriptions of each provider request, so a request repeats the matches over text that earlier requests already masked, placeholders included.
- **One pass per plain secret.** Each plain secret makes its own full pass over the text (`#replaceOutsidePlaceholdersTracked`, `obfuscator.ts` lines 1646 to 1686). Package 14b removed the repeated searches inside a pass, so one pass costs one scan of the text. The passes still multiply with the number of secrets, which is why the `plain-distinct` rows below stay quadratic.

Measured at checkout 24b99c63 (before package 14b) and at b9edf52f (after, the code change with its early return). `exponent` is log(time ratio) over log(size ratio) from the previous size: about 1 is linear, 2 quadratic, 3 cubic.

| Shape | Matches | Before | After |
|---|---:|---:|---:|
| `plain-same` | 1,000 | 4.4 ms | 4.8 ms |
| `plain-same` | 4,000 | 6.3 ms | 5.5 ms |
| `plain-same` | 16,000 | 8.8 ms | 14.3 ms |
| `plain-distinct` | 1,000 | 1,385.2 ms | 373.5 ms |
| `plain-distinct` | 4,000 | 89,232.1 ms (exponent 3.00) | 5,972.6 ms (2.00) |
| `plain-distinct` | 16,000 | stopped at the 120 s budget | 108,861.2 ms (2.09) |
| `regex` | 1,000 | 101.2 ms | 21.0 ms |
| `regex` | 4,000 | 814.4 ms (1.50) | 60.1 ms (0.76) |
| `regex` | 16,000 | 11,040.8 ms (1.88) | 178.7 ms (0.79) |
| `regex-after-placeholders` | 1,000 | 225.8 ms | 160.2 ms |
| `regex-after-placeholders` | 4,000 | 2,949.3 ms (1.85) | 1,350.2 ms (1.54) |
| `regex-after-placeholders` | 16,000 | 53,159.3 ms (2.09) | 29,637.5 ms (2.23) |

The `slice chars` column of the script counts the receiver length of each `slice`. Since package 14b the regex path slices the flat input, which V8 does not copy, so that column no longer measures copy work on the regex path. Compare times there.

So masking is not linear in matches: matches over existing placeholders (the `regex-after-placeholders` rows) and passes per secret (the `plain-distinct` rows) stay quadratic, and replace mode has no measurement yet.

The occurrence cursor commit (f82a3280) came after b9edf52f. The same script on its working tree gave `plain-distinct` 5,589.1 ms at 4,000 matches (exponent 2.00) and 99,865.5 ms at 16,000 matches (2.08), against 5,972.6 and 108,861.2 ms in the table. The `regex` rows do not use the cursor, and their 16,000-match time moved by 21 percent (216.7 ms, against 178.7 ms), so these differences are noise. The table keeps the b9edf52f column.

## Late MCP notes

After `session/new` returns, MCP state can still change: a server that was connecting when the startup window closed, its later connect or failure, and a tool name collision that a refresh finds. `packages/coding-agent/src/xsec/mcp-late-status.ts` reports each one as an `agent_message_chunk`. Each note keeps its text, for clients that only show text, and carries a marker at `content._meta.xsec.mcpNotice`, for clients that act on it:

- `kind: "server_connecting"` and `server`: the server did not connect within the startup window, so its tools are not listed yet.
- `kind: "server_connected"` and `server`: a server from that set connected. The refresh that adds its tools may land just after this note.
- `kind: "server_failed"` and `server`: a server from that set failed. Its tools stay unlisted until the client restarts the session, or, for http and sse servers, until it is reauthorized.
- `kind: "tool_collision"`, with `tool`, `winner`, `loser` and `enforced`: a refresh found two servers minting one tool name. `winner` and `loser` are `server:tool` origins. `enforced` is true when `mcp.toolNameCollision` is `error`, so the tool list was not updated. Otherwise the winner is kept and the loser is not added.

A client should read the marker rather than the text. The notes can arrive in the middle of a prompt turn, so they are not model output. "Connected" can come before the tool refresh that lists the tools, so a client that needs the tool list should wait for it. With `OMP_MCP_STARTUP_TIMEOUT_MS=0`, `session/new` waits for every server, so a session gets no `server_*` notes and only `tool_collision` can occur.

Known gap: a server that fails after the startup window has closed, but before the reporter follows the manager, is not reported. Its tools are simply absent. The variable is read from OMP 18.20 on, and a build without this reporter sends none of these notes. So a client on an older build gets no late notes at all, and a client on this build that sets the variable to 0 gets only `tool_collision`.

## Working locally

```sh
bun install --frozen-lockfile
bun scripts/xsec/fetch-natives.ts linux-x64   # or darwin-arm64, darwin-x64, win32-x64
bun run check:ts
bun test scripts/xsec
bun scripts/xsec/check-upstream-diff.ts
```
