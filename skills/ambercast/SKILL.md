---
name: ambercast
description: Write and run ambercast prompt-only E2E tests for a web app. Author <name>.test.md prompts, drive generate / run / check / heal through the ambercast CLI, read the --json report and process exit code, and choose the next safe action. Use when the user asks for an E2E or browser test, mentions ambercast or a .test.md file, or wants an end-to-end check of a web app change.
license: MIT
compatibility: Requires the ambercast CLI (npx --no-install ambercast), Node.js 22.14 or newer, a Chromium binary installed with playwright-core, and an authenticated claude or codex CLI for the AI calls.
---

# ambercast

This skill covers ambercast, a CLI that turns a plain-language Markdown prompt into a deterministic browser test. The prompt is the only thing a person writes. The CLI generates an execution plan once with AI, then replays it in Chromium with zero AI calls until the page changes.

The MCP server also exposes the same four generate/run/check/heal workflows plus `ambercast_job_status` and `ambercast_job_cancel` for jobs.

## When to use this skill

Use this skill when the task is to verify a web app end to end through a real browser: sign-in flows, forms, navigation, anything a user would click through. Do not use it for unit tests or API-only checks.

Confirm the prerequisites before running anything:

- Node.js 22.14 or newer.
- A Chromium binary. Install it once with `npx --no-install playwright-core install chromium`, so the browser matches the installed `playwright-core`. If that command cannot find `playwright-core` (common with pnpm or Yarn Plug'n'Play), ask the user to install the Chromium build for the `playwright-core` version that `ambercast` depends on; do not drop `--no-install`.
- An authenticated AI provider CLI: either `claude` (Claude Code) or `codex` (Codex CLI). By default the CLI probes both and uses the one that responds; `--ai` pins one for a single invocation.
- The app under test is running and reachable. The default base URL is `http://localhost:3000`.
- `ambercast.config.json` in the project root is optional. Without it, the defaults listed in the next section apply.
- `npx --no-install ambercast init --yes` scaffolds that config, a sample prompt, a `.gitignore` line, and an AGENTS.md section; it writes four files, so treat it like any other change: get the user's approval before running it, because `--yes` only skips the CLI prompt and is not that approval.

Install `ambercast` as a dev dependency. Before the first command, check that the project's `package.json` lists it and that `node_modules/.bin/ambercast` exists in the project or its workspace root. Run it from inside that project as `npx --no-install ambercast <command>`; `--no-install` makes npx stop instead of downloading a missing package, but it can still run a global or cached copy, so do not skip the check. If the check fails or npx stops, ask the user to install it; never retry without `--no-install`. With pnpm, use `pnpm exec ambercast`; with Yarn, use `yarn ambercast` (Yarn Plug'n'Play has no `node_modules`, so check `package.json` only).

## Project facts come from the project

Never assume paths or names from memory or from this skill. Read them from the project every time:

| Fact | Where to read it | Default |
| --- | --- | --- |
| Prompt directory (`testDir`) | `ambercast.config.json` | `tests/ambercast` |
| Prompt glob (`testMatch`) | `ambercast.config.json` | `**/*.test.md` |
| Run evidence directory (`runsDir`) | `ambercast.config.json` | `tests/ambercast/.runs` |
| Targets and their `baseUrl` | `targets.<name>.baseUrl` in `ambercast.config.json` (an object keyed by target name) | one target named `web-user` at `http://localhost:3000` |
| Default target | `defaultTarget` in `ambercast.config.json` | `web-user` |
| Saved browser state | Optional `targets.<name>.storageState`, for example `auth/admin.json` | none |
| Which prompts exist | `npx --no-install ambercast generate --list --json` | |

Rules:

- Use `generate --list` for discovery. It has no side effects. `run --list` writes a report under `runsDir`, so do not use it for discovery.
- Choosing a target: an explicit instruction from the user first, then `defaultTarget`, then the only target if exactly one exists. If several targets exist and none is selected, stop and ask the user which one to pass with `--target`.
- Secret names are AI-proposed candidates that become available only after interactive consent or approval through `secrets.allow`. The value of the environment variable `AMBERCAST_SECRET_<NAME>` supplies the secret at run time, and the variable must be set whenever the corresponding secret is used. Never derive a logical secret name from an environment variable name; the mapping is not reversible.
- When the config and this skill disagree, the config wins.

## Writing a prompt

A prompt is a Markdown file named `<name>.test.md` inside `testDir`. It is the source of truth: the plan is generated from it and regenerated only when its meaningful content changes.

Structure:

- One H1 naming the test case.
- Plain sentences describing what the user does and what must be observable afterwards. No DSL, no selectors, no code.
- One verification per sentence, and every action sentence ends in an observable result: a page, a message, a visible value.
- Quote the literal UI text naming each element you act on or check, using straight double quotes or your prompt's local quotation marks. This gives `generate` a concrete text anchor when it first finds the element.
- Put an exact display requirement in its own assert sentence, with the expected text quoted. Text quoted in an action sentence helps find the element to act on; it does not assert what the next screen displays.
- Quote text in a success criterion that appears only after the action; text already visible before it, such as the clicked link or button name, cannot confirm the screen changed.
- Read `generator-assumption` warnings in generate results to decide whether to edit the prompt.
- If `generate` warns `action-unconfirmed`, no assertion or agentic step confirms that action. A passing `run --resolve` still saves its element binding when grounding write-back is allowed. The warning concerns assertion quality, not replayability. When the UI offers something meaningful to check, add a verification sentence after the action.
- Write data preparation as user actions inside the prompt (create the record through the UI before checking it).
- One file per user story. Put unrelated flows in separate files.

Secrets:

- Describe the desired outcome and action naturally, in plain language, with no `{{secrets.name}}` marker and no grant line. Writing that marker or a grant line in a prompt is legacy syntax and fails `generate` with `SECRET_SYNTAX_REJECTED`; the plan's own `secretRef` is derived by `generate`, never authored by hand.
- During `generate`, Ambercast infers which field is a secret from the prompt and presents newly discovered secret names for consent. In an interactive terminal, review and accept only the names appropriate for the test.
- For CI or another non-interactive environment, add reviewed names to `secrets.allow` in `ambercast.config.json` before running `generate`. The `"*"` wildcard accepts any AI-proposed name without per-name review; use it only when you understand that risk.
- Once accepted, a secret's value comes from the environment variable `AMBERCAST_SECRET_<NAME>` at run time: dots become underscores and letters are uppercased, so the logical name `api.key` reads `AMBERCAST_SECRET_API_KEY`. This mapping is internal to the plan; it is never written in the prompt.
- If consent is declined or unavailable, `generate` fails closed with `SECRET_CONSENT_REQUIRED` and exit code 2. Add the reviewed names to `secrets.allow`, then rerun generation.

### Good example
```markdown
# Sign in with a saved password

When I open the sign-in page, enter the username "demo@example.com" and the saved password, and click "Sign in", I reach the dashboard. Assert that the heading displays exactly "Welcome back".
```

### Bad example
```markdown
# Login test

Go to the login page. Type demo@example.com and hunter2. Click the button.
```

The bad example puts a real password in the prompt (describe filling in "the saved password" and let consent authorize it) and never says what should be true afterwards, so nothing is verified.

## The loop

The everyday cycle is: implement the change, write or update the prompt, generate, run, read the report, fix, run again. Pass the prompt files you created or changed as positional arguments. Run the whole suite only when the user asks for a regression check or in CI.

```bash
npx --no-install ambercast generate tests/ambercast/sign-in.test.md
npx --no-install ambercast run --json tests/ambercast/sign-in.test.md
```

- `generate` calls the AI provider once per prompt that has no fresh plan and writes the plan and grounding files next to the prompt. It skips prompts whose plan is already fresh. Use `--force` only when the user explicitly asks for a regeneration.
- `run` replays the plan in Chromium with no AI calls as long as the cached grounding still matches the page. On a grounding miss it fails by default. Add `--resolve` to allow AI fallback for that step:

```bash
npx --no-install ambercast run --resolve --json tests/ambercast/sign-in.test.md
```

- Grounding changes found during a local run are persisted when `grounding.localWriteBack` is `auto` (the default). When it is `explicit`, pass `--update-cache`. In CI they are persisted only with `--update-cache` or with `ci.updateGroundingCache` set to true.
- `check` is a read-only freshness inspection. It calls no AI provider and no browser, and writes nothing. Use it as the first CI gate:

```bash
npx --no-install ambercast check --json
```

- `heal` repairs a plan whose grounding no longer matches the live UI. It rewrites plan and grounding files, so treat it as a destructive operation. Preview first:

```bash
npx --no-install ambercast heal --dry-run --json tests/ambercast/sign-in.test.md
```

A dry run changes nothing and needs no approval. Before running `heal` without `--dry-run`, show the user the dry-run result and get explicit approval for exactly that repair. If the prompt, the config, or the plan changes after the dry run, run the dry run again and ask again. `--yes` only skips the CLI confirmation prompt; it is never a substitute for the user's approval.

For MCP heal, show the preview to the user and get explicit approval for that exact repair before calling `ambercast_heal` with `dryRun: false` and `applyToken`; the token is not approval, even when the client has no confirmation form.

## Reading results

- Add saved-state files to `.gitignore`; treat them as credentials and never paste their contents into prompts, reports, or chat.
- Use least-privilege test accounts, not real personal or administrator accounts. For an administrator role, use a dedicated test account.
- For identity-dependent tests, define one target per role (for example `admin`, `member`, `guest`) with the same `baseUrl` and different state files. In authorization tests, explicitly assert that the page shows the expected user or role: stale or wrong state can cause a pass or failure for the wrong reason.
- Keep at least one target without `storageState` for sign-in-flow tests, since saved state skips sign-in.
- When state expires, recreate it with the user's own tool and rerun `run` before `heal`. Treat `storage-state-unverified` on a failing case as a hint to check sign-in; never use `heal` to hide expired sign-in.

`run` and `heal` can start from the saved browser state configured by `targets.<name>.storageState`. Relative paths resolve from the config directory. Dot segments and duplicate separators are rejected; tilde and environment variables are not expanded. Export cookies and localStorage only. Keep state files private and never paste their contents into prompts, reports, or chat.

For `STORAGE_STATE_INVALID` (case-scoped usage error, exit 2), read `details.target` and `details.reason`, then recreate or fix that target's state file. Reasons are `missing`, `unreadable`, `invalid-json`, `invalid-shape`, `unsupported-content`, and `apply-failed`. Heal does not repair these failures.

The run warning `storage-state-unverified` means saved state was applied to an acquired target session but the case finished failed or error. Authentication was not verified. If sign-in is required, recreate the file and rerun. The warning does not change the case outcome or exit code.

Take the exit code from the process exit status. It is not inside the JSON envelope. Then read the envelope: `summary` for counts, `results[]` for per-case status and steps, `errors[].code` for machine-readable failure reasons.

| Exit | Meaning | What to do next |
| --- | --- | --- |
| 0 | Success | Continue. |
| 1 | The command's own outcome is negative: a replayed expectation did not hold (run), or a repair stayed unresolved, was only partially healed, or was declined (heal) | Apply the triage rules below. |
| 2 | Usage or configuration error: bad flags, invalid config, an unresolved secret or target; also an ambiguous prompt reported as `PROMPT_AMBIGUOUS` (generate, heal) | If stdout has no JSON, the flags were rejected before parsing; read the usage text on stderr and fix the command. If there is JSON, follow `errors[].code` and fix the config or the environment variables. |
| 3 | Environment error: browser launch failed, AI provider unavailable, file I/O failure, interrupted; with exactly one target, a provider response with non-empty `ambiguities` yields `AI_RESPONSE_INVALID` (generate retries it) | Start the app, install Chromium, or authenticate the provider CLI, then retry. |
| 4 | The plan or grounding cannot be trusted: missing, stale, or no longer matching the prompt | Inspect `errors[].code`: for `MISSING_PLAN`, `STALE_PLAN`, or `INTEGRITY_VIOLATION`, run `npx --no-install ambercast generate <name>.test.md` for that prompt. For `GROUNDING_UNRESOLVED`, run `npx --no-install ambercast run --resolve <name>.test.md` to allow AI resolution for grounding misses. Running the test again does not help. |
| 5 | The selection matched zero prompts | Check the path, `testDir`, `testMatch`, and `testIgnore`. Exclusions win over inclusions. |

When a batch mixes outcomes, the process exit code is the highest-priority one in this fixed order: `2 > 3 > 4 > 1 > 5 > 0`. Individual outcomes are always preserved in `results[]` and `errors[]`.

Triage for exit 1 from `run`, based on the failing step in `results[]`:

- The step could not find the element it expected, or found it changed while the intent is the same: the UI changed. Propose `heal --dry-run` and show the user the preview.
- The element was found and operated, but the expected result did not appear: if the user's recent change caused it, fix the app; if the expectation is vague or wrong, fix the prompt.
- If you cannot tell which case applies, stop and ask the user instead of guessing.

Never confuse exit 1 with 2, 3, or 4. For `run`, exit 1 means the app was exercised and at least one expectation was not met; in a mixed batch read `results[]`, because the aggregate exit follows the priority order above.

## What to commit

| File | Commit? |
| --- | --- |
| `<name>.test.md` | Yes. It is the source of truth. |
| `<name>.ambercast.plan.json` | Yes. Review its diff like a lockfile. |
| `<name>.ambercast.grounding.json` | Yes when `grounding.repositoryPolicy` is `committed` (the default). When it is `uncommitted`, ignore the file in git instead. |
| Everything under `runsDir` (default `tests/ambercast/.runs`) | No. Add the resolved `runsDir` to the repository root `.gitignore` as a project-root-relative POSIX path. If `runsDir` points outside the repository, do nothing. |

Never edit plan or grounding files by hand. Change the prompt and regenerate, or heal.

## Never do this

- Never put a literal secret value in a prompt, a plan, a command line, a report, or a chat message. Describe the field naturally in the prompt, let consent authorize the secret name `generate` proposes, and provide the value only through the environment.
- Never run `heal` in CI. The CLI refuses with exit code 2 unless `ci.heal` is true, and even then an agent must not start it there.
- Never edit `.ambercast.plan.json` or `.ambercast.grounding.json` by hand.
- Never hide a failure: do not add `--resolve` to make a CI run pass, and do not use `--force` to regenerate a plan just to get past a red result.
- Never use `--yes` as a substitute for the user's approval of a repair.

## Learn more

- Getting started: https://kotarotsubaki.github.io/ambercast/tutorials/quick-start/
- Writing prompts: https://kotarotsubaki.github.io/ambercast/how-to/write-effective-prompts/
- Commands: https://kotarotsubaki.github.io/ambercast/reference/cli/overview/
- Exit codes: https://kotarotsubaki.github.io/ambercast/reference/exit-codes/
- Artifacts: https://kotarotsubaki.github.io/ambercast/reference/file-layout/
- Secrets: https://kotarotsubaki.github.io/ambercast/how-to/manage-secrets/
- CI usage: https://kotarotsubaki.github.io/ambercast/tutorials/github-actions/
- Configuration reference: https://kotarotsubaki.github.io/ambercast/reference/configuration/
