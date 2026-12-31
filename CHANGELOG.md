# Changelog

## [0.13.0](https://github.com/kotarotsubaki/ambercast/compare/v0.12.0...v0.13.0) (2026-12-31)


### ⚠ BREAKING CHANGES

* **generate:** ask for a warning when a plan leaves out a required browser state ([#791](https://github.com/kotarotsubaki/ambercast/issues/791))
* **generate:** reject plans that misspell a reference to a captured value ([#772](https://github.com/kotarotsubaki/ambercast/issues/772))

### Features

* **generate:** ask for a warning when a plan leaves out a required browser state ([#791](https://github.com/kotarotsubaki/ambercast/issues/791)) ([c8531cc](https://github.com/kotarotsubaki/ambercast/commit/c8531ccbc1d6c027ced6d0e1983c975980281329))
* **heal:** report a structured repair proposal (report 3.16) ([#797](https://github.com/kotarotsubaki/ambercast/issues/797)) ([c113c2f](https://github.com/kotarotsubaki/ambercast/commit/c113c2f196044ea5abf30ce009dbb5811ce369c0))
* **report:** add a hint to AI_RESPONSE_INVALID errors ([#779](https://github.com/kotarotsubaki/ambercast/issues/779)) ([26eb6a8](https://github.com/kotarotsubaki/ambercast/commit/26eb6a8a680aa32603efb47910b2a1d5cad3b121))
* **report:** choose the grounding hint from the failure evidence ([#794](https://github.com/kotarotsubaki/ambercast/issues/794)) ([e66056f](https://github.com/kotarotsubaki/ambercast/commit/e66056fe2571e71797111965b3fa899746b49978))
* **website:** match the search dialog to the site design ([#792](https://github.com/kotarotsubaki/ambercast/issues/792)) ([26904bc](https://github.com/kotarotsubaki/ambercast/commit/26904bc52087872a61efbff3ddadc2ec15e2139a))


### Bug Fixes

* **ci:** run pr-label on pull_request and skip bot assignment ([#778](https://github.com/kotarotsubaki/ambercast/issues/778)) ([1132689](https://github.com/kotarotsubaki/ambercast/commit/11326898b31ed33340c797bd4c1e20b02b205c5f))
* **generate:** reject plans that misspell a reference to a captured value ([#772](https://github.com/kotarotsubaki/ambercast/issues/772)) ([6c77914](https://github.com/kotarotsubaki/ambercast/commit/6c77914e8da72b2108f5fb3791927a63e2e5f736))
* **run:** reject captured-value references that run cannot replace ([#774](https://github.com/kotarotsubaki/ambercast/issues/774)) ([e616d9f](https://github.com/kotarotsubaki/ambercast/commit/e616d9f0c5996898b63bbcaed6b5554a03df6494))
* **website:** strip MDX syntax from llms-full output ([#780](https://github.com/kotarotsubaki/ambercast/issues/780)) ([421f1e8](https://github.com/kotarotsubaki/ambercast/commit/421f1e87f85cacb21ce8c1e06c8f90b5b928c127))

## [0.12.0](https://github.com/kotarotsubaki/ambercast/compare/v0.11.1...v0.12.0) (2026-12-22)


### Features

* **run:** start run and heal from a saved signed-in browser state ([#765](https://github.com/kotarotsubaki/ambercast/issues/765)) ([121d2af](https://github.com/kotarotsubaki/ambercast/commit/121d2af8df4d526c5c04e474e87d0d213f8bc1e6))


### Bug Fixes

* **ai:** approve ambercast's own MCP tools one by one for Codex live ai steps ([#762](https://github.com/kotarotsubaki/ambercast/issues/762)) ([d90023a](https://github.com/kotarotsubaki/ambercast/commit/d90023afdad12497e496147751c4e32a61329ca4))
* **ai:** withhold Codex's built-in local-file-reading tools from the provider process ([#764](https://github.com/kotarotsubaki/ambercast/issues/764)) ([f8845c6](https://github.com/kotarotsubaki/ambercast/commit/f8845c6cf5bc8f28955648dd96efe8c51c9b9c6c))

## [0.11.1](https://github.com/kotarotsubaki/ambercast/compare/v0.11.0...v0.11.1) (2026-12-20)


### Bug Fixes

* **generate:** show the retry which prompt text the rejected coordinates covered ([#759](https://github.com/kotarotsubaki/ambercast/issues/759)) ([4fd438c](https://github.com/kotarotsubaki/ambercast/commit/4fd438cb27433b82d4ab1e1ff39c9dd972b64c41))

## [0.11.0](https://github.com/kotarotsubaki/ambercast/compare/v0.10.0...v0.11.0) (2026-12-14)


### Features

* **report:** report whether a case is ready for zero-AI replay in run and check ([#714](https://github.com/kotarotsubaki/ambercast/issues/714)) ([2eabcfe](https://github.com/kotarotsubaki/ambercast/commit/2eabcfeaa4bfa373e94a3c5fd552461fe6e0d15a))
* **report:** tell users when neighbor text stops being compared and why a replay stopped ([#725](https://github.com/kotarotsubaki/ambercast/issues/725)) ([84600f4](https://github.com/kotarotsubaki/ambercast/commit/84600f4b8664cae10d82c1613aedab1df3a8eacf))
* **run:** record why first-binding resolution failed in GROUNDING_UNRESOLVED details ([#716](https://github.com/kotarotsubaki/ambercast/issues/716)) ([c508ac3](https://github.com/kotarotsubaki/ambercast/commit/c508ac33f75f5f29bae5b46914727adf8abd364f))
* **run:** warn when an assertion already held before the preceding actions ran ([#715](https://github.com/kotarotsubaki/ambercast/issues/715)) ([e5c6bb2](https://github.com/kotarotsubaki/ambercast/commit/e5c6bb22214a62a5d557f36eed4fcacb07761b31))


### Bug Fixes

* **generate:** send codex a strict-mode response schema ([#747](https://github.com/kotarotsubaki/ambercast/issues/747)) ([5cd3769](https://github.com/kotarotsubaki/ambercast/commit/5cd3769a92380b45b75f5d6562c6d60aacbef529))
* **grounding:** split the element fingerprint into components and add grounding v5 ([#723](https://github.com/kotarotsubaki/ambercast/issues/723)) ([5c61302](https://github.com/kotarotsubaki/ambercast/commit/5c613021fb5bda821a4d66c92d2f24023535c777))
* **grounding:** stop comparing neighbor text that was observed to change between runs ([#724](https://github.com/kotarotsubaki/ambercast/issues/724)) ([e5e0738](https://github.com/kotarotsubaki/ambercast/commit/e5e073839282195382c4b0ddfea0eb2d2e022920))
* **heal:** keep the plan's target set when stage 3 regenerates the plan ([#737](https://github.com/kotarotsubaki/ambercast/issues/737)) ([053c7cb](https://github.com/kotarotsubaki/ambercast/commit/053c7cbbbfa3438d536289de89fa50ed6922e26a))
* **heal:** tell the binding proposal that a label may have been renamed during repair replays ([#739](https://github.com/kotarotsubaki/ambercast/issues/739)) ([a2918f1](https://github.com/kotarotsubaki/ambercast/commit/a2918f161e8a9f58680e02b2f281d5070597a412))
* **run:** repeat the stored-entry verification until it matches or the step deadline passes ([#731](https://github.com/kotarotsubaki/ambercast/issues/731)) ([93e796b](https://github.com/kotarotsubaki/ambercast/commit/93e796bd17193b095efb5fb39d8a899288288525))
* **run:** save every acted element binding when a case completes ([#713](https://github.com/kotarotsubaki/ambercast/issues/713)) ([f4df785](https://github.com/kotarotsubaki/ambercast/commit/f4df7856044678a8403f9fc9c9fdf7f07fa9eed9))
* **runtime:** keep reading stdin during the individual secret-consent edit ([#748](https://github.com/kotarotsubaki/ambercast/issues/748)) ([7a0e0f6](https://github.com/kotarotsubaki/ambercast/commit/7a0e0f688023946a075d39b98ce849241f6e03b2))

## [0.10.0](https://github.com/kotarotsubaki/ambercast/compare/v0.9.0...v0.10.0) (2026-11-07)


### ⚠ BREAKING CHANGES

* **generate:** warn on generator assumptions instead of failing, and remove --strict ([#601](https://github.com/kotarotsubaki/ambercast/issues/601))
* **generate:** confirm inputs whose effects the verified state evidences ([#599](https://github.com/kotarotsubaki/ambercast/issues/599))
* **run:** ground unnamed elements unique by role and retire grounding v2/v3 for v4 ([#597](https://github.com/kotarotsubaki/ambercast/issues/597))

### Bug Fixes

* **ci:** pin agent-hooks to ubuntu-24.04 for the Python 3.9 leg ([#692](https://github.com/kotarotsubaki/ambercast/issues/692)) ([779893d](https://github.com/kotarotsubaki/ambercast/commit/779893d9c27d0f733d4257ecf48c396c4ac2f655))
* **generate:** confirm inputs whose effects the verified state evidences ([#599](https://github.com/kotarotsubaki/ambercast/issues/599)) ([2c0454d](https://github.com/kotarotsubaki/ambercast/commit/2c0454d4ae379db2b0b7de8822fd5892023f46ad))
* **generate:** warn on generator assumptions instead of failing, and remove --strict ([#601](https://github.com/kotarotsubaki/ambercast/issues/601)) ([4a6a230](https://github.com/kotarotsubaki/ambercast/commit/4a6a230aed4a15a77c140897fba8f86e7f76e094))
* **run:** ground unnamed elements unique by role and retire grounding v2/v3 for v4 ([#597](https://github.com/kotarotsubaki/ambercast/issues/597)) ([ef883d5](https://github.com/kotarotsubaki/ambercast/commit/ef883d56eca88ebfbbe32b10eed06c5ea3f2aee5))
* **run:** wrap element-binding response in an object root both providers accept ([#586](https://github.com/kotarotsubaki/ambercast/issues/586)) ([fa78bb3](https://github.com/kotarotsubaki/ambercast/commit/fa78bb3d378ad1925173b005fcd98cf3a89005a6))
* **verification:** finish fixture publication before handling signals and fail runs with unconfirmed process-group termination ([#605](https://github.com/kotarotsubaki/ambercast/issues/605)) ([d1383f3](https://github.com/kotarotsubaki/ambercast/commit/d1383f383f6dfd3f4171d7bade1568a109f1d114))

## [0.9.0](https://github.com/kotarotsubaki/ambercast/compare/v0.8.0...v0.9.0) (2026-10-08)


### ⚠ BREAKING CHANGES

* **report:** The report schema moves to 3.10 and adds the case-scoped error codes CASE_ABORTED (with reason and stepId) and PROMPT_AMBIGUOUS (with ambiguities). A generate or heal failure caused by an ambiguous prompt now exits 2 with PROMPT_AMBIGUOUS instead of exiting 3 with a run-scoped UNEXPECTED_CRASH. Run rows that used to end without an error code now carry CASE_ABORTED, AGENTIC_STEP_FAILED or a case-scoped UNEXPECTED_CRASH. heal reports Stage 3 and final-replay failures as case errors, so those rows count as errored in the summary (exit codes are unchanged). `ambercast view` now shows error hints and details.

### Features

* **report:** enforce that every failure path yields a coded, diagnosable error ([c4c268e](https://github.com/kotarotsubaki/ambercast/commit/c4c268ea5d7d8b9ccd83bd28ee67e8786de6b17d))


### Bug Fixes

* **scripts:** pack-install failure reasons, pm detection without which, and stronger test oracles ([#565](https://github.com/kotarotsubaki/ambercast/issues/565)) ([c451c41](https://github.com/kotarotsubaki/ambercast/commit/c451c412187a00e6866b84204a3a01d2035208b3))
* **test:** align report-assertion and corpus messages and secret validation with the [#547](https://github.com/kotarotsubaki/ambercast/issues/547) spec ([#566](https://github.com/kotarotsubaki/ambercast/issues/566)) ([59a1af5](https://github.com/kotarotsubaki/ambercast/commit/59a1af579b499dfee4531e91e3fd987903b36992))
* **website:** fix diagram CLI fail-open, preview-blocks daemon tracking, and legacy redirects ([#577](https://github.com/kotarotsubaki/ambercast/issues/577)) ([f6340d3](https://github.com/kotarotsubaki/ambercast/commit/f6340d35f50982f8c3a4ba5c7311a060c17bd741))

## [0.8.0](https://github.com/kotarotsubaki/ambercast/compare/v0.7.0...v0.8.0) (2026-10-06)


### Features

* **docs:** refresh code themes, add Mermaid diagrams and Steps headings ([#528](https://github.com/kotarotsubaki/ambercast/issues/528)) ([af67a41](https://github.com/kotarotsubaki/ambercast/commit/af67a412ba5992510cadcdee03f6b7229d61831b))
* **website:** add opt-in prose lint for docs rewrite ([#509](https://github.com/kotarotsubaki/ambercast/issues/509)) ([e1b8875](https://github.com/kotarotsubaki/ambercast/commit/e1b8875117e707cbaf445993a97bf47e941610d4))


### Bug Fixes

* **generate:** check provider step IDs for secret literals before building diagnostics ([#520](https://github.com/kotarotsubaki/ambercast/issues/520)) ([5bc0dbd](https://github.com/kotarotsubaki/ambercast/commit/5bc0dbd215bc0037033fa0c0173b67f55e2923aa))
* **generate:** drop navigate confirms references and report violations by code ([#523](https://github.com/kotarotsubaki/ambercast/issues/523)) ([9e7be29](https://github.com/kotarotsubaki/ambercast/commit/9e7be29aa9755a95a8b00bc986e3bf4d51521013))
* **run:** always report confirmed: true for a binding from a confirmed grounding entry ([#522](https://github.com/kotarotsubaki/ambercast/issues/522)) ([2b28262](https://github.com/kotarotsubaki/ambercast/commit/2b28262c4cedcc3647896aa9117167f7c704133f))
* **runner:** classify agentic step failures and poll AI-directed asserts to deadline ([#533](https://github.com/kotarotsubaki/ambercast/issues/533)) ([9a5e589](https://github.com/kotarotsubaki/ambercast/commit/9a5e5890458f43e7c90fc1ba89fb222cc9100734))

## [0.7.0](https://github.com/kotarotsubaki/ambercast/compare/v0.6.0...v0.7.0) (2026-10-02)


### ⚠ BREAKING CHANGES

* **ir:** plan v5 element intents with observed grounding v3 ([#478](https://github.com/kotarotsubaki/ambercast/issues/478))
* **executor:** unify UI executor kind vocabulary and classify element grounding misses

### Features

* **cli:** add ambercast init to scaffold config, sample prompt, .gitignore, and AGENTS.md ([#398](https://github.com/kotarotsubaki/ambercast/issues/398)) ([7f4b0a8](https://github.com/kotarotsubaki/ambercast/commit/7f4b0a83f5af799ffa9e8453f94dd6611d98312a))
* **cli:** add ambercast view, a read-only local results viewer for .runs reports ([#403](https://github.com/kotarotsubaki/ambercast/issues/403)) ([#414](https://github.com/kotarotsubaki/ambercast/issues/414)) ([28f62bd](https://github.com/kotarotsubaki/ambercast/commit/28f62bda5ee0ecf57c1ef6f52f86c4aebce3a965))
* **config:** add targets.&lt;name&gt;.locale for browser contexts ([#476](https://github.com/kotarotsubaki/ambercast/issues/476)) ([cae80cf](https://github.com/kotarotsubaki/ambercast/commit/cae80cfabf565ebbc886589e02e150a9be4c01f4))
* **docs:** add docs-drift checks and fix stale links ([#401](https://github.com/kotarotsubaki/ambercast/issues/401)) ([0b9ec94](https://github.com/kotarotsubaki/ambercast/commit/0b9ec945f54dfafa05a7c4fb8eeaeb170154e924))
* **executor:** add UI Executor abstraction and capability preflight ([#438](https://github.com/kotarotsubaki/ambercast/issues/438)) ([cb9ebce](https://github.com/kotarotsubaki/ambercast/commit/cb9ebce812a96d97f345e9aacdf1af7e3e093954)), closes [#422](https://github.com/kotarotsubaki/ambercast/issues/422)
* **heal:** rebind element intents in stage 1 through confirms ([#479](https://github.com/kotarotsubaki/ambercast/issues/479)) ([72c2a86](https://github.com/kotarotsubaki/ambercast/commit/72c2a863276ef5912ec7ff2bd2b8e754a5eea1b3))
* **ir:** add element intent, quote matching and intent digest primitives ([#477](https://github.com/kotarotsubaki/ambercast/issues/477)) ([4897684](https://github.com/kotarotsubaki/ambercast/commit/48976848a3364e440bbfbd61cfe2334ca2a5cb31))
* **ir:** migrate Plan IR to v4 with per-step Target and session-per-Target execution ([#415](https://github.com/kotarotsubaki/ambercast/issues/415)) ([1e5a534](https://github.com/kotarotsubaki/ambercast/commit/1e5a534ad9fc8c9c27357b0ceca1e3984d38d74a))
* **ir:** plan v5 element intents with observed grounding v3 ([#478](https://github.com/kotarotsubaki/ambercast/issues/478)) ([9c41a92](https://github.com/kotarotsubaki/ambercast/commit/9c41a92b6105186d8ba002e5cf34e1d0e2f65f7c))
* **mcp:** add the job model with job_status and job_cancel ([#425](https://github.com/kotarotsubaki/ambercast/issues/425)) ([781b850](https://github.com/kotarotsubaki/ambercast/commit/781b85072393c72b0c8e98f2c1abf96707cede55))
* **mcp:** add the MCP stdio server with four synchronous tools ([#424](https://github.com/kotarotsubaki/ambercast/issues/424)) ([ebbb313](https://github.com/kotarotsubaki/ambercast/commit/ebbb31370ee5bcee693abf849668fdc16a90c49b))
* **mcp:** add two-step heal apply with token issuance and elicitation ([#426](https://github.com/kotarotsubaki/ambercast/issues/426)) ([6839c5e](https://github.com/kotarotsubaki/ambercast/commit/6839c5e679f78a101c624247c0bbe4ca63794e47))
* **runtime:** add MCP-oriented event fan-out and two-phase heal preparation ([#423](https://github.com/kotarotsubaki/ambercast/issues/423)) ([c2600ef](https://github.com/kotarotsubaki/ambercast/commit/c2600ef6a740b10ce5291af82c9ab5b6f5c06280))


### Bug Fixes

* **ci:** install and sync website deps before the build-test job's npm test ([#442](https://github.com/kotarotsubaki/ambercast/issues/442)) ([1c0825d](https://github.com/kotarotsubaki/ambercast/commit/1c0825dcd13a83b47b4860da7f33b1b878e31bb8))
* **e2e:** derive llms-planned.txt expected count from capability-pages.json ([#445](https://github.com/kotarotsubaki/ambercast/issues/445)) ([b993d4a](https://github.com/kotarotsubaki/ambercast/commit/b993d4a6c7dde90acf1ddfaf7f67d9e73389b41e))
* **executor:** unify UI executor kind vocabulary and classify element grounding misses ([ea784bb](https://github.com/kotarotsubaki/ambercast/commit/ea784bb12d97626faa817d81b919ce1489dba458))
* **hooks:** evaluate an explicit `git -C <registered-worktree>` against that worktree ([#391](https://github.com/kotarotsubaki/ambercast/issues/391)) ([225224a](https://github.com/kotarotsubaki/ambercast/commit/225224a7bb955261537dd4d1d1784105794ef808))
* **init:** add browser to scaffolded config, BOM-safe planning, pre-apply aborts, and stale docs ([#418](https://github.com/kotarotsubaki/ambercast/issues/418)) ([7db0635](https://github.com/kotarotsubaki/ambercast/commit/7db0635a2595c54c046d5d6d60f9dd2f60c3b60d))
* **mcp:** emit AMBERCAST_DEBUG diagnostics for failed jobs and heal apply crashes ([#461](https://github.com/kotarotsubaki/ambercast/issues/461)) ([ada847e](https://github.com/kotarotsubaki/ambercast/commit/ada847e6436b2044b41d43be8354962310c64f4d))
* **mcp:** wait for heal apply confirmation and in-flight tool responses during shutdown ([#459](https://github.com/kotarotsubaki/ambercast/issues/459)) ([538f554](https://github.com/kotarotsubaki/ambercast/commit/538f554c5f9b79a0dfa092e6c8be942854cd8bc6))
* **mcp:** write a stderr line when a progress notification send fails ([#460](https://github.com/kotarotsubaki/ambercast/issues/460)) ([9e6e87b](https://github.com/kotarotsubaki/ambercast/commit/9e6e87b7647ba79255a879c5c1806f15cc29022a))
* **report:** keep generation issue details in AI response invalid reports ([#488](https://github.com/kotarotsubaki/ambercast/issues/488)) ([16bf5df](https://github.com/kotarotsubaki/ambercast/commit/16bf5df159592f30dbe7df4aeca28bd63aeeda10))
* **run:** recover agentic target-resolution failures with diagnostics ([#394](https://github.com/kotarotsubaki/ambercast/issues/394)) ([b1f179c](https://github.com/kotarotsubaki/ambercast/commit/b1f179c46d9bc86570ef496d12552122a2e0bb41))
* **run:** take the final poll sample at the deadline for assertions and binding ([#489](https://github.com/kotarotsubaki/ambercast/issues/489)) ([09b7cf7](https://github.com/kotarotsubaki/ambercast/commit/09b7cf76076c9c583e585f17dce071feade66f64))
* **view:** apply design-system dark tokens, status badges in step table, zero-omitted totals, VIEW_COPY.cli reuse ([#429](https://github.com/kotarotsubaki/ambercast/issues/429)) ([2d4cb43](https://github.com/kotarotsubaki/ambercast/commit/2d4cb43eb7a83394004c319f1d9c1bd0412f2c53))
* **view:** constrain screenshot and long text so the step table never overflows ([#449](https://github.com/kotarotsubaki/ambercast/issues/449)) ([33344c7](https://github.com/kotarotsubaki/ambercast/commit/33344c7cb81cef86c20781083444adb7b571010c))
* **view:** read run reports from every 3.x schema version leniently ([#439](https://github.com/kotarotsubaki/ambercast/issues/439)) ([41884dd](https://github.com/kotarotsubaki/ambercast/commit/41884dd828ee02af54059ea54dcf3a55bf0466bd))
* **view:** reject default-port and non-authority Host headers, escape runId in attributes ([#420](https://github.com/kotarotsubaki/ambercast/issues/420)) ([3bf9c7d](https://github.com/kotarotsubaki/ambercast/commit/3bf9c7d8297c23cac40c19f5a86426d05ce34891))
* **website:** derive the machine-readable-resources schema hrefs from published files ([#464](https://github.com/kotarotsubaki/ambercast/issues/464)) ([5e77705](https://github.com/kotarotsubaki/ambercast/commit/5e77705e946272c23b7a5896b1069d48a8e22358))
* **website:** tighten docs-drift checker edge cases (inline-code anchors, unmapped malformed frontmatter, mapping value types) ([#433](https://github.com/kotarotsubaki/ambercast/issues/433)) ([c532ec7](https://github.com/kotarotsubaki/ambercast/commit/c532ec7da52f0cd794d1848b2bc8dafee30e7302))

## [0.6.0](https://github.com/kotarotsubaki/ambercast/compare/v0.5.0...v0.6.0) (2026-09-18)


### ⚠ BREAKING CHANGES

* **mcp:** Agentic MCP tool calls that fail schema validation no longer latch `INTEGRITY_VIOLATION` on the first mismatch: up to 3 consecutive rejections per case return a structured result with the remaining budget, and the 4th settles `AiResponseInvalidError`. The terminal error is reclassified from exit code 4 (integrity) to exit code 3 (environment): `report.kind` changes from `usage` to `environment` and `code` from `INTEGRITY_VIOLATION` to `AI_RESPONSE_INVALID`. `REPORT_SCHEMA_VERSION` is unchanged by this change ([#384](https://github.com/kotarotsubaki/ambercast/issues/384))

### Features

* **heal:** expose repairTrace diagnostics and pin dry-run/apply invariance ([#387](https://github.com/kotarotsubaki/ambercast/issues/387)) ([d59d0aa](https://github.com/kotarotsubaki/ambercast/commit/d59d0aa3ed42035a83310bee8a39b57f77cb1d25))
* **mcp:** add schema-mismatch feedback and rejection counter to agentic MCP tools ([#384](https://github.com/kotarotsubaki/ambercast/issues/384)) ([894cbc6](https://github.com/kotarotsubaki/ambercast/commit/894cbc61b07bc5a5fa434b026dca2192d4a38e10))
* **run:** wait for element presence before resolution ([#386](https://github.com/kotarotsubaki/ambercast/issues/386)) ([670b1c9](https://github.com/kotarotsubaki/ambercast/commit/670b1c92540b5332ea823357fb486f33a2081f65))

## [0.5.0](https://github.com/kotarotsubaki/ambercast/compare/v0.4.0...v0.5.0) (2026-09-15)


### ⚠ BREAKING CHANGES

* **generate:** Existing plans become stale and must be regenerated with `ambercast generate --force`. The generator prompt template and generated-response schema change (instruction-coverage criteria now carry `startAnchor`/`startColumn`/`endAnchor`/`endColumn`, and `citation` is a checksum instead of a join key), and the `instructionCoveragePolicy` producer-bundle revision advances from 2 to 3 ([#378](https://github.com/kotarotsubaki/ambercast/issues/378))
* **secrets:** `generate` stops at a consent gate for every newly detected secret name: an interactive terminal asks `y / N / i`, a non-interactive run exits 2 and lists the unallowed names, and consenting appends the names to `secrets.allow` in `ambercast.config.json` ([#375](https://github.com/kotarotsubaki/ambercast/issues/375))
* **secrets:** Plan IR schemaVersion 3 (was 2): committed v2 plans fail `run`/`heal` with `IntegrityViolationError` until regenerated with `ambercast generate`. Report schema 3.5 (was 3.4). The legacy `@ambercast-secret` grant line and `{{secrets.*}}` prompt syntax are rejected with exit 2, with no migration window ([#372](https://github.com/kotarotsubaki/ambercast/issues/372))
* **run:** `run` no longer resolves grounding misses with AI unless `--resolve` is given, and `--cache-only` is removed (unknown option, exit 2). A new `grounding-unresolved` error kind maps to exit code 4 and report code `GROUNDING_UNRESOLVED` ([#371](https://github.com/kotarotsubaki/ambercast/issues/371))

### Features

* **generate:** replace instruction-coverage citation matching with anchor IDs ([#378](https://github.com/kotarotsubaki/ambercast/issues/378)) ([c1cf45a](https://github.com/kotarotsubaki/ambercast/commit/c1cf45af423cfac7b793f0e358c4c44aa8f5fad4))
* **run:** agentic executor over an in-process MCP server; invert run's default to fail-closed with --resolve ([#371](https://github.com/kotarotsubaki/ambercast/issues/371)) ([c391a59](https://github.com/kotarotsubaki/ambercast/commit/c391a59604a81da0e294f265ce5f47fba7344a02))
* **secrets:** add deterministic secret naming, allowlist verification, and legacy-syntax rejection (Plan IR v3, report 3.5) ([#372](https://github.com/kotarotsubaki/ambercast/issues/372)) ([6ee4e84](https://github.com/kotarotsubaki/ambercast/commit/6ee4e8465e98c9e2a13e7a797f135a31883715d1))
* **secrets:** generate two-stage consent gate, allowlist write-back with exclusive config update (SPEC-C2) ([#375](https://github.com/kotarotsubaki/ambercast/issues/375)) ([7b41e4b](https://github.com/kotarotsubaki/ambercast/commit/7b41e4b9cd2fe43d977ea88fe63e190d4ff60d15))
* **secrets:** heal Stage 2/3 under the allowlist model — secret-set invariance (SPEC-C3) ([#376](https://github.com/kotarotsubaki/ambercast/issues/376)) ([2f4f5b0](https://github.com/kotarotsubaki/ambercast/commit/2f4f5b0ceb4aa2b9687aa77833dbbb8e4a986dc1))


### Bug Fixes

* **generate:** retry provider responses rejected for an embedded secret reference, and document grant line placement ([#356](https://github.com/kotarotsubaki/ambercast/issues/356)) ([33cb998](https://github.com/kotarotsubaki/ambercast/commit/33cb998dd543587bad4a412e2345e6fcaf710af5))
* **report:** classify BROWSER_LAUNCH_FAILED and add hint/details (report schema 3.4) ([#361](https://github.com/kotarotsubaki/ambercast/issues/361)) ([c257ad9](https://github.com/kotarotsubaki/ambercast/commit/c257ad962f2cc692da4215cf44b4ced7d6a43d5c))
* **website:** redesign the how-it-works cycle figure as a connected loop ([#352](https://github.com/kotarotsubaki/ambercast/issues/352)) ([#363](https://github.com/kotarotsubaki/ambercast/issues/363)) ([d5d5ce0](https://github.com/kotarotsubaki/ambercast/commit/d5d5ce038199a3f32dc29247bbc39e80246a8a57))

## [0.4.0](https://github.com/kotarotsubaki/ambercast/compare/v0.3.1...v0.4.0) (2026-09-09)


### ⚠ BREAKING CHANGES

* **secrets:** Existing plans become stale and must be regenerated with `ambercast generate`. The `generatorSecretPolicy` producer-bundle revision advances from 2 to 3 ([#315](https://github.com/kotarotsubaki/ambercast/issues/315))
* **secrets:** Existing plans become stale and must be regenerated with `ambercast generate`. The `generatorSecretPolicy` producer-bundle revision advances from 3 to 4 ([#319](https://github.com/kotarotsubaki/ambercast/issues/319))
* **generate:** Existing plans become stale and must be regenerated with `ambercast generate`. The `instructionCoveragePolicy` producer-bundle revision advances from 1 to 2 ([#318](https://github.com/kotarotsubaki/ambercast/issues/318))

### Features

* **cli:** CLI manifest as the single source for --help/parsers, report JSON Schema, schema metadata, capabilities.json and site publication (SPEC-D) ([#314](https://github.com/kotarotsubaki/ambercast/issues/314)) ([51006d4](https://github.com/kotarotsubaki/ambercast/commit/51006d485344e0063e5e145a62a8015808dd125f))
* **skills:** bundle the official agent skill ([#293](https://github.com/kotarotsubaki/ambercast/issues/293)) ([97cb4c7](https://github.com/kotarotsubaki/ambercast/commit/97cb4c7ff03d686f0370b4ad751aed9110da60ff))
* **website:** Introduction page figures as Astro components (cycle / files / AI-call ledger) with per-locale data (SPEC-B) ([#320](https://github.com/kotarotsubaki/ambercast/issues/320)) ([0c00468](https://github.com/kotarotsubaki/ambercast/commit/0c004689b41fb045ae9004b2c2cf8cb73248aacb))
* **website:** llms.txt family, machine-readable resources page facts, website CI job (SPEC-E) ([#338](https://github.com/kotarotsubaki/ambercast/issues/338)) ([2d02257](https://github.com/kotarotsubaki/ambercast/commit/2d022570ef1e9eafbcfffe994d7f0930cb7ddedb))
* **website:** rebuild docs site content, sidebar, and PLAN SPECIFICATION sync (SPEC-A + SPEC-C) ([#311](https://github.com/kotarotsubaki/ambercast/issues/311)) ([39ba090](https://github.com/kotarotsubaki/ambercast/commit/39ba090fa76dc498fce22e45c97316154f270807))


### Bug Fixes

* **ai:** isolate claude/codex child processes from project agent config ([#313](https://github.com/kotarotsubaki/ambercast/issues/313)) ([d98c944](https://github.com/kotarotsubaki/ambercast/commit/d98c944e52a720b1773bcbc22257356821d0a6cb))
* **cli:** expose structured error diagnostics in human and --json report output ([#316](https://github.com/kotarotsubaki/ambercast/issues/316)) ([6351ad7](https://github.com/kotarotsubaki/ambercast/commit/6351ad7851ac53b328a8f6f22aad16deda1aab09))
* **cli:** raise the AI timeout default and add stderr dispatch progress ([#327](https://github.com/kotarotsubaki/ambercast/issues/327)) ([9d80dcd](https://github.com/kotarotsubaki/ambercast/commit/9d80dcd9c625649f51084bd35bd7e4216600bb8d))
* **cli:** reject ineligible prompt paths and testMatch patterns with usage errors ([#317](https://github.com/kotarotsubaki/ambercast/issues/317)) ([a15d7f0](https://github.com/kotarotsubaki/ambercast/commit/a15d7f07def7b0eab47649f325350d7343e426bc))
* **cli:** render PROMPT_PATH_INVALID details and drop empty details lines ([#335](https://github.com/kotarotsubaki/ambercast/issues/335)) ([45b23c3](https://github.com/kotarotsubaki/ambercast/commit/45b23c307c4269bd2c71d150f5f284adfc13284c))
* **generate:** retry rejected provider responses with corrective feedback ([#318](https://github.com/kotarotsubaki/ambercast/issues/318)) ([b4fd03f](https://github.com/kotarotsubaki/ambercast/commit/b4fd03f1a1233923dc0d6d8f7a1de24f4006deac))
* **secrets:** attribute repeated grant lines by document order ([#319](https://github.com/kotarotsubaki/ambercast/issues/319)) ([e91b8e7](https://github.com/kotarotsubaki/ambercast/commit/e91b8e71ba434b537f1c6c3fbe4150649b5a10d2))
* **secrets:** gate the high-entropy literal detector on token shape ([#315](https://github.com/kotarotsubaki/ambercast/issues/315)) ([e07bcb6](https://github.com/kotarotsubaki/ambercast/commit/e07bcb67a83c2efa787623972551447384dcf749))
* **skills:** apply SPEC-8 CodeRabbit wording fixes and un-skip SPEC-12 configuration check ([#307](https://github.com/kotarotsubaki/ambercast/issues/307)) ([87c6cc1](https://github.com/kotarotsubaki/ambercast/commit/87c6cc18a2614d04bffc0105a7a7a5e2f1b3a680))
* **test:** decouple publication-metadata and CLI-manifest pins from the released version ([#339](https://github.com/kotarotsubaki/ambercast/issues/339)) ([90f1c5a](https://github.com/kotarotsubaki/ambercast/commit/90f1c5aa44eafffe3d0cdacc95846a91c07e8c27))
* **website:** correct assertIssue295DocumentationContracts's TOC-permalinks check ([#334](https://github.com/kotarotsubaki/ambercast/issues/334)) ([#336](https://github.com/kotarotsubaki/ambercast/issues/336)) ([a588847](https://github.com/kotarotsubaki/ambercast/commit/a588847b0f354be7b54b0c640cf9a57d4c948c4c))
* **website:** decouple the llms-full.txt fixture from the released version ([#347](https://github.com/kotarotsubaki/ambercast/issues/347)) ([454a2c6](https://github.com/kotarotsubaki/ambercast/commit/454a2c626d18ce9b12f6473dc4064991e2e8e869))
* **website:** make LandingPage's primary CTA locale-aware ([#331](https://github.com/kotarotsubaki/ambercast/issues/331)) ([#333](https://github.com/kotarotsubaki/ambercast/issues/333)) ([ae74e4d](https://github.com/kotarotsubaki/ambercast/commit/ae74e4dd43862c568e37b8d5dfb0ef6e765ec430))
* **website:** pause the fake clock in e2e suite ([#348](https://github.com/kotarotsubaki/ambercast/issues/348)) ([ef72954](https://github.com/kotarotsubaki/ambercast/commit/ef72954bf58c6e8abe3e2191157d2d9f873faa8f))
* **website:** scope assertIssue295DocumentationContracts's badge checks to each page's own sidebar link ([#328](https://github.com/kotarotsubaki/ambercast/issues/328)) ([#330](https://github.com/kotarotsubaki/ambercast/issues/330)) ([cd430a1](https://github.com/kotarotsubaki/ambercast/commit/cd430a1c592b72452971973f430e10f5617df819))
* **website:** split assertCodeTokenPalette into three independent page checks ([#325](https://github.com/kotarotsubaki/ambercast/issues/325)) ([536f45f](https://github.com/kotarotsubaki/ambercast/commit/536f45f5cd1926df9d3d507857c9b958ae819059))
* **website:** synthesize all three missing code-frame variants in assertCodeFrameVariants ([#326](https://github.com/kotarotsubaki/ambercast/issues/326)) ([6f3fb89](https://github.com/kotarotsubaki/ambercast/commit/6f3fb89adb14910cd2e8eddeba860ba8ca84d7fa))

## [0.3.1](https://github.com/kotarotsubaki/ambercast/compare/v0.3.0...v0.3.1) (2026-09-07)


### Bug Fixes

* **readme:** rename translated READMEs so npm serves README.md ([#290](https://github.com/kotarotsubaki/ambercast/issues/290)) ([6e6e669](https://github.com/kotarotsubaki/ambercast/commit/6e6e669533cdfa43b65045c9f04a3aa39d1738a9))

## [0.3.0](https://github.com/kotarotsubaki/ambercast/compare/v0.2.0...v0.3.0) (2026-09-06)


### Features

* **website:** align the docs pages with the design handoff ([#285](https://github.com/kotarotsubaki/ambercast/issues/285)) ([a9e1d65](https://github.com/kotarotsubaki/ambercast/commit/a9e1d65bf1bf6bcd762b7ddfc2c73a366771e2ac))
* **website:** apply the ambercast brand and design system to the Starlight docs site ([#273](https://github.com/kotarotsubaki/ambercast/issues/273)) ([66d72f1](https://github.com/kotarotsubaki/ambercast/commit/66d72f13315027d33b148b3e5aff89e33c80ca74))
* **website:** apply the museum-lighting landing design and header fixes ([#280](https://github.com/kotarotsubaki/ambercast/issues/280)) ([8b2c8dc](https://github.com/kotarotsubaki/ambercast/commit/8b2c8dc0745a4df5418c81fd645e12457672c01d))


### Bug Fixes

* **architecture:** isolate the yield branch of an IteratorResult union for issue 276 round 3 ([#282](https://github.com/kotarotsubaki/ambercast/issues/282)) ([ef8c2d4](https://github.com/kotarotsubaki/ambercast/commit/ef8c2d4ffe816d2c9cdfa791786098a1bde25624))
* **architecture:** resolve remaining assignment-form for-of gaps for issue 276 (round 2) ([#281](https://github.com/kotarotsubaki/ambercast/issues/281)) ([89d8995](https://github.com/kotarotsubaki/ambercast/commit/89d8995f5b01b602147f36a9c3ccc63b8510cff5))
* **architecture:** track nested-array assignment destructuring whose element target is not a bare identifier ([#272](https://github.com/kotarotsubaki/ambercast/issues/272)) ([8dc4bae](https://github.com/kotarotsubaki/ambercast/commit/8dc4bae3a975189f9e257a34daec28087da7722e))
* **architecture:** unwrap transparent wrappers and track for-of assignment heads in nested-array assignment destructuring ([#279](https://github.com/kotarotsubaki/ambercast/issues/279)) ([bca6bf2](https://github.com/kotarotsubaki/ambercast/commit/bca6bf2711325d9a91c93363d696b013eb58f03c))

## [0.2.0](https://github.com/Tsubaki01/ambercast/compare/v0.1.0...v0.2.0) (2026-09-04)


### ⚠ BREAKING CHANGES

* **generate:** the AI provider request schema (`GENERATED_PLAN_RESPONSE_SCHEMA` / `generatedPlanResponseSchema`) changed, which changes `producerBundleFingerprint` and therefore `inputsDigest` for every prompt. A plan generated under 0.1.0 must be regenerated: `ambercast check` will report existing committed plans as stale (exit 4), and `ambercast generate` (or `--force`) must be re-run to produce a fresh plan under the new fingerprint. This is an owner-approved, intentional user impact (spec: SPEC-J4 J4-4, フェーズ2検収follow-up小粒バッチ実装仕様書.md).

### Bug Fixes

* **architecture:** close union-receiver, for-of/catch and nested-array destructuring bypasses and document SA-2 limits (SPEC-I1/I2/SA-2) ([#264](https://github.com/Tsubaki01/ambercast/issues/264)) ([b1bd7ef](https://github.com/Tsubaki01/ambercast/commit/b1bd7ef8a1633f4ccc17c97d9a6a49c8b5b1f235))
* **generate:** admit empty verificationIntent in the AI provider request schema ([#266](https://github.com/Tsubaki01/ambercast/issues/266)) ([b5672dc](https://github.com/Tsubaki01/ambercast/commit/b5672dca71d5e94b412b48b18c30e8802a54512d))
* **generate:** lazy-resolve AI provider for --list ([#191](https://github.com/Tsubaki01/ambercast/issues/191)) ([#263](https://github.com/Tsubaki01/ambercast/issues/263)) ([ac0d1ce](https://github.com/Tsubaki01/ambercast/commit/ac0d1cebc014995c2b59f3fad5cde92561f8ec49))
* **report:** sanitize control sequences in human renderer output ([#192](https://github.com/Tsubaki01/ambercast/issues/192)) ([#262](https://github.com/Tsubaki01/ambercast/issues/262)) ([3b13ede](https://github.com/Tsubaki01/ambercast/commit/3b13edeecd077ed5a1626aae0c14c801e947100e))

## [0.1.0](https://github.com/Tsubaki01/ambercast/compare/v0.0.1...v0.1.0) (2026-09-03)


### ⚠ BREAKING CHANGES

* **core/ir:** the `a11y-neighborhood-v1` fingerprint hash preimage changed (parent and both immediate adjacent siblings are now included with normalized names, where the prior implementation hashed all siblings by role only with no normalization). The algorithm tag itself is intentionally unchanged, since `a11y-neighborhood-v1` names this project's already-frozen IR-format spec and this PR is a bugfix bringing the implementation into conformance with it, not a new format version. Any grounding entry produced by the prior (incorrect) implementation will no longer match on replay: an ordinary replay reports `fingerprint-mismatch` and self-heals through one AI-fallback re-resolution per affected step; a `cacheOnly`/CI replay instead reports a clean grounding miss and aborts, per existing `cacheOnly` semantics. No data migration is needed for this repository itself, as it ships no committed real grounding artifact yet (0.0.1 placeholder, pre-implementation).
* bootstrap TypeScript build toolchain (tsdown, Node >=22.14) ([#11](https://github.com/Tsubaki01/ambercast/issues/11))

### Features

* **adapters/browser:** single-capture AccessibilityCapture + 3-channel OR secret detection ([#133](https://github.com/Tsubaki01/ambercast/issues/133)) ([37a574e](https://github.com/Tsubaki01/ambercast/commit/37a574e297836b3489d441c6096810de8ad0cbba))
* **adapters:** implement real storage and system adapters ([#34](https://github.com/Tsubaki01/ambercast/issues/34)) ([bac50e3](https://github.com/Tsubaki01/ambercast/commit/bac50e34a65a8d23a4fbb257cd9ec12cb4f3e994))
* **ai:** wire AI adapter-driven generate (claude-code-cli/codex-cli) ([#78](https://github.com/Tsubaki01/ambercast/issues/78)) ([8617ee1](https://github.com/Tsubaki01/ambercast/commit/8617ee11d8dc32a3cc5b758f64816f17836312f6))
* **architecture:** default-deny digest and schema-version tripwire scanners (SPEC-E2) ([#237](https://github.com/Tsubaki01/ambercast/issues/237)) ([16ea86f](https://github.com/Tsubaki01/ambercast/commit/16ea86f8e4b0a524d2b374111ce17124f98c8c19))
* **architecture:** property-selection type evidence and aggregate-escape hardening for reference scanners (SPEC-H1+H3) ([#253](https://github.com/Tsubaki01/ambercast/issues/253)) ([b30e0d5](https://github.com/Tsubaki01/ambercast/commit/b30e0d580c59b04f6f5435945128930aa1d94957))
* **architecture:** symbol-identity static reference resolution for tripwire scanners (SPEC-G2) ([#248](https://github.com/Tsubaki01/ambercast/issues/248)) ([d4aeb95](https://github.com/Tsubaki01/ambercast/commit/d4aeb95d4947301971c8aa70816f88b2da279b2a))
* **config:** implement config loading and JSON Schema packaging ([#33](https://github.com/Tsubaki01/ambercast/issues/33)) ([74e53ba](https://github.com/Tsubaki01/ambercast/commit/74e53ba7a7aba1db42941decefd471d67a381159))
* **core/ir:** canonical JSON serialization and digest computation ([#23](https://github.com/Tsubaki01/ambercast/issues/23)) ([5ded4fb](https://github.com/Tsubaki01/ambercast/commit/5ded4fbeaee03213ee491d750eb16601f3fdb5d5))
* **core/ir:** make grounding the sole trace authority ([#63](https://github.com/Tsubaki01/ambercast/issues/63)) ([72c0590](https://github.com/Tsubaki01/ambercast/commit/72c0590e408f6e568f36b1562cce7629b8afe9b3))
* **core/ir:** Plan/Grounding zod schema and JSON Schema generation ([#22](https://github.com/Tsubaki01/ambercast/issues/22)) ([d86adca](https://github.com/Tsubaki01/ambercast/commit/d86adca1745280dd589a871657dd6966228b0152))
* **core/ir:** reshape AI grounding trace into events/verification record ([#82](https://github.com/Tsubaki01/ambercast/issues/82)) ([819f597](https://github.com/Tsubaki01/ambercast/commit/819f597b61d3f8fd6d4a68a894a21f07b5d7632c))
* **core:** add layout resolver and shared config vocabulary ([#32](https://github.com/Tsubaki01/ambercast/issues/32)) ([5090f6a](https://github.com/Tsubaki01/ambercast/commit/5090f6a17258c35b8c7527fef77f8ef7dda16969))
* define ports + contract-tested fakes ([#30](https://github.com/Tsubaki01/ambercast/issues/30)) ([c897eb5](https://github.com/Tsubaki01/ambercast/commit/c897eb59af38d21ed60ba16735628d81f4862f43))
* **generate:** plan producer bundle fingerprint in inputsDigest ([#213](https://github.com/Tsubaki01/ambercast/issues/213)) ([2502651](https://github.com/Tsubaki01/ambercast/commit/25026518a534e4b2ca4c5c07f5e38c47c2453c6a))
* **generator:** explicit grant lines + verbatim citation verification for secret refs ([#138](https://github.com/Tsubaki01/ambercast/issues/138)) ([04ad37f](https://github.com/Tsubaki01/ambercast/commit/04ad37f435347c9ae25368086da9b15322103460))
* **grounding:** unify repository/write-back posture with missing-grounding detection (A3+D1) ([#184](https://github.com/Tsubaki01/ambercast/issues/184)) ([84a25da](https://github.com/Tsubaki01/ambercast/commit/84a25da67f9330ef06a7feac8c32aa3e24eef60f))
* **heal:** commit preimage integrity + runsDir write containment (SPEC-5) ([#209](https://github.com/Tsubaki01/ambercast/issues/209)) ([c1856de](https://github.com/Tsubaki01/ambercast/commit/c1856de6c781199a4c1ad0160f388d6290ea82bd))
* **heal:** frontier single-step Stage 2 iteration (SPEC-4) ([#208](https://github.com/Tsubaki01/ambercast/issues/208)) ([881c306](https://github.com/Tsubaki01/ambercast/commit/881c306de93076040ab1a4c1325fcb3921d56141))
* **heal:** implement 3-stage self-healing core state machine ([#196](https://github.com/Tsubaki01/ambercast/issues/196)) ([c5f231d](https://github.com/Tsubaki01/ambercast/commit/c5f231dde4c645b4c42a17da447e3224723a6257))
* **heal:** implement heal-cli confirmation and CLI wiring (layer 3 of 3) ([#198](https://github.com/Tsubaki01/ambercast/issues/198)) ([fa6f71d](https://github.com/Tsubaki01/ambercast/commit/fa6f71d374c31e548a9589b7b3c7ae56f8df8800))
* **heal:** meter real AI dispatches with a case-scoped admission budget (SPEC-F5) ([#226](https://github.com/Tsubaki01/ambercast/issues/226)) ([8a5e823](https://github.com/Tsubaki01/ambercast/commit/8a5e823dd23205adc9a5f0ff1132b3a5608451c3))
* **heal:** read-once validated snapshot preimage capability (SPEC-F3) ([#223](https://github.com/Tsubaki01/ambercast/issues/223)) ([0c30e26](https://github.com/Tsubaki01/ambercast/commit/0c30e26ef825cbe466f837ae61f85fb44b019f03))
* **heal:** share grounding recovery table between run and heal ([#207](https://github.com/Tsubaki01/ambercast/issues/207)) ([4e25629](https://github.com/Tsubaki01/ambercast/commit/4e25629758e3658012e2f875274699657ce99ae7))
* **heal:** structured Stage 2 provider context with current plan (SPEC-F2) ([#225](https://github.com/Tsubaki01/ambercast/issues/225)) ([cc903a2](https://github.com/Tsubaki01/ambercast/commit/cc903a291eb7c4203b0c7a5b802469e7d22c1bc6))
* **ir:** require instruction coverage in plan schema v2 ([#173](https://github.com/Tsubaki01/ambercast/issues/173)) ([e058e1e](https://github.com/Tsubaki01/ambercast/commit/e058e1e75c24f0f8ea3ed8fd92ee7d7c908c0250))
* **ports/storage:** atomic-write contract ([#62](https://github.com/Tsubaki01/ambercast/issues/62)) ([e74dfe3](https://github.com/Tsubaki01/ambercast/commit/e74dfe3e3e9c63f6d47150306ae817f20f38c2de))
* **ports:** add secretSinkOrigins config and dedicated fillSecret port ([#141](https://github.com/Tsubaki01/ambercast/issues/141)) ([d5e95d4](https://github.com/Tsubaki01/ambercast/commit/d5e95d4ebb7f6a92c4daeecfa4e4650f70af113a))
* **ports:** redesign resolveGrounded around a BoundElement live handle, drop .first() ([#131](https://github.com/Tsubaki01/ambercast/issues/131)) ([3487b98](https://github.com/Tsubaki01/ambercast/commit/3487b98dc705fc85c416c903eef8ef6dfdb450ed))
* **report:** add schemaVersion 2.0 with batch interruption and normalization ([#182](https://github.com/Tsubaki01/ambercast/issues/182)) ([d4c2f20](https://github.com/Tsubaki01/ambercast/commit/d4c2f205780304d6ab2b7d12d38fa271a2af59f3))
* **report:** complete heal report schema (listed branch, dryRun field) ([#195](https://github.com/Tsubaki01/ambercast/issues/195)) ([35fdee1](https://github.com/Tsubaki01/ambercast/commit/35fdee1049f1002249b3ef645a6e67ec316be408))
* **report:** promote envelope finalization to a single typed boundary ([#205](https://github.com/Tsubaki01/ambercast/issues/205)) ([bbb3787](https://github.com/Tsubaki01/ambercast/commit/bbb3787f59602b2fa4504481589978e6afa673d7))
* **report:** schema 3.0 — heal repairOutcome x application axes, decline exit 1 ([#206](https://github.com/Tsubaki01/ambercast/issues/206)) ([e0f51f7](https://github.com/Tsubaki01/ambercast/commit/e0f51f72693951acf0630c6e292b15a98569d058))
* **run:** Chromium path A replay (grounding-hit execution, zero AI calls) ([#81](https://github.com/Tsubaki01/ambercast/issues/81)) ([0f588ee](https://github.com/Tsubaki01/ambercast/commit/0f588ee4dc20b6d51f4ec63ed26f546a015e187f))
* **run:** grounding miss recovery and trace replay (paths B/C) ([#83](https://github.com/Tsubaki01/ambercast/issues/83)) ([8bcde8a](https://github.com/Tsubaki01/ambercast/commit/8bcde8a29ffada22dc37a73a9fa5f851f32753d0))
* **run:** implement --allow-empty/--list, document --stale=regenerate as intentionally unsupported ([#117](https://github.com/Tsubaki01/ambercast/issues/117)) ([a1fa914](https://github.com/Tsubaki01/ambercast/commit/a1fa914a56352e9e54594694a9a8cd6273501431))
* **run:** persist failure evidence and RunReport to .runs/ ([#112](https://github.com/Tsubaki01/ambercast/issues/112)) ([1f5db46](https://github.com/Tsubaki01/ambercast/commit/1f5db461006efc5d95e60e4b4cbf8517ea7af7a1))
* **scripts:** lock worktrees at creation and serialize removal behind a guarded single entrance ([#236](https://github.com/Tsubaki01/ambercast/issues/236)) ([1e6daed](https://github.com/Tsubaki01/ambercast/commit/1e6daeddd49137a92c239b816f6a4c744260b6aa))
* unify target selection across commands ([#171](https://github.com/Tsubaki01/ambercast/issues/171)) ([de4d6b2](https://github.com/Tsubaki01/ambercast/commit/de4d6b2dca07f6b4124ce307aaf365de53b8e01c))
* **usecases:** implement check — read-only plan/grounding freshness gate ([#160](https://github.com/Tsubaki01/ambercast/issues/160)) ([29d4f39](https://github.com/Tsubaki01/ambercast/commit/29d4f395a576c01cf062564bc8fbe800f16c517b))


### Bug Fixes

* **adapters/ai:** retain codex-cli stderr excerpt on non-completion ([#89](https://github.com/Tsubaki01/ambercast/issues/89)) ([fb685ea](https://github.com/Tsubaki01/ambercast/commit/fb685ea8d23cffe9335c9b9b5c934b0fa8a1722d))
* **adapters/browser:** re-verify secret-sink origin immediately before .fill() (F2) ([#150](https://github.com/Tsubaki01/ambercast/issues/150)) ([814113b](https://github.com/Tsubaki01/ambercast/commit/814113be119160253d508012a36927cd9081993c))
* **browser:** pin fillSecret to one ElementHandle ([#169](https://github.com/Tsubaki01/ambercast/issues/169)) ([b26bc80](https://github.com/Tsubaki01/ambercast/commit/b26bc804830cb97ca5a308de992ff9b88d810c8b))
* **check:** apply inverse-then-judge artifact scanning and unify discovery-only --list ([#186](https://github.com/Tsubaki01/ambercast/issues/186)) ([80b6182](https://github.com/Tsubaki01/ambercast/commit/80b6182a46c2ca0d1ebcba826fa2cc6471c0633d))
* **check:** share canonical grounding verification with run (H1) ([#190](https://github.com/Tsubaki01/ambercast/issues/190)) ([172ce91](https://github.com/Tsubaki01/ambercast/commit/172ce912def5653a76c656d660925de63f6d2c4d))
* **contract:** await the real close event before teardown confirmation on spawn failure (SPEC-G4) ([#244](https://github.com/Tsubaki01/ambercast/issues/244)) ([5f2709b](https://github.com/Tsubaki01/ambercast/commit/5f2709ba10c7fec933379353bbce2f40a3d092b8))
* **core/ir:** correct a11y-neighborhood-v1 fingerprint algorithm and verify AI-supplied fingerprints in path B ([#109](https://github.com/Tsubaki01/ambercast/issues/109)) ([de90917](https://github.com/Tsubaki01/ambercast/commit/de90917e2eb499097fc885bba170b4f4ee3fb32d))
* **core/ir:** harden schema regex — dotAll flag loss + baseUrl secrets gap ([#38](https://github.com/Tsubaki01/ambercast/issues/38)) ([0d44fef](https://github.com/Tsubaki01/ambercast/commit/0d44fef539ae008e81893bbcc20b5af03146e94b))
* **core/ir:** rewrite fingerprint parser to fail-closed scanning, bump algorithm to a11y-neighborhood-v2 ([#129](https://github.com/Tsubaki01/ambercast/issues/129)) ([8975cec](https://github.com/Tsubaki01/ambercast/commit/8975cec4325a78d3cf644af4e4a7da9c0be3d50d))
* **heal:** confine repairable-navigation allowlist to RunCaseOutcome errors (SPEC-E4) ([#238](https://github.com/Tsubaki01/ambercast/issues/238)) ([9d37714](https://github.com/Tsubaki01/ambercast/commit/9d3771422268a0e637974a7f6f7697854a920135))
* **heal:** fail-closed arbitration for thrown integrity in the dispatch budget (SPEC-G1/G5) ([#245](https://github.com/Tsubaki01/ambercast/issues/245)) ([2defb28](https://github.com/Tsubaki01/ambercast/commit/2defb28015f5431a9d7fde727d84ac6ab279757a))
* **heal:** fail-closed integrity-violation propagation with a repairable navigation exception (SPEC-F4) ([#227](https://github.com/Tsubaki01/ambercast/issues/227)) ([45c0d20](https://github.com/Tsubaki01/ambercast/commit/45c0d203e3621c1c78996f1c736954ee813b33ff))
* **heal:** latch dispatch protocol violations on the phase token and de-vacuous acceptance tests ([#252](https://github.com/Tsubaki01/ambercast/issues/252)) ([b3932ca](https://github.com/Tsubaki01/ambercast/commit/b3932ca20e12967d1c99eea3c9dc5683144aea70))
* **heal:** Stage 2 retained-grant seed and typed rejection (SPEC-F1) ([#224](https://github.com/Tsubaki01/ambercast/issues/224)) ([0ddb11c](https://github.com/Tsubaki01/ambercast/commit/0ddb11c806013b5267cfeecea09bc3b01156d11c))
* **heal:** supervise real-CLI contract child-process teardown with fail-closed cleanup (SPEC-E3) ([#233](https://github.com/Tsubaki01/ambercast/issues/233)) ([76c7623](https://github.com/Tsubaki01/ambercast/commit/76c76239e6c1e02cbf4a55210b927ff9d15cf1c9))
* **heal:** synchronize ai-call emission with budget admission (SPEC-E1) ([#234](https://github.com/Tsubaki01/ambercast/issues/234)) ([46e190d](https://github.com/Tsubaki01/ambercast/commit/46e190d21ec8e6a92df51f857a172c41e65d18df))
* **hooks:** resolve guard_git/guard_phase/guard_stop against the correct linked worktree ([#60](https://github.com/Tsubaki01/ambercast/issues/60)) ([0acc017](https://github.com/Tsubaki01/ambercast/commit/0acc0177000c6abe47d439c6e7dda125bf31d4f3))
* **hooks:** stop counting delegation transcripts as flow progress ([#211](https://github.com/Tsubaki01/ambercast/issues/211)) ([aa13a4a](https://github.com/Tsubaki01/ambercast/commit/aa13a4a537b09b165784c7fa86729a1b82c2ec1f))
* **lint:** give ESLint boundaries a TS-aware resolver so it fires on real src ([#40](https://github.com/Tsubaki01/ambercast/issues/40)) ([5250e7a](https://github.com/Tsubaki01/ambercast/commit/5250e7a2c676c9d088fa66491dae66cd0c038ee2))
* **ports/storage:** harden atomic-write contract coverage and documentation gaps ([#72](https://github.com/Tsubaki01/ambercast/issues/72)) ([e183411](https://github.com/Tsubaki01/ambercast/commit/e1834115fdefe53dafe779b39ee759f776dec4f1))
* **report:** relativize run report identity fields (id/file/planFile/caseId) against projectRoot ([#146](https://github.com/Tsubaki01/ambercast/issues/146)) ([d3d4228](https://github.com/Tsubaki01/ambercast/commit/d3d4228d5a80fb45addbec63a821d9c584d419d3))
* **run:** apply credential-heuristic literal detection symmetrically to fill.value at both run-time choke points ([#143](https://github.com/Tsubaki01/ambercast/issues/143)) ([79840a0](https://github.com/Tsubaki01/ambercast/commit/79840a043695cd7cf711aa3bda6855cab2a2d27a))
* **run:** close blob: scheme bypass in the navigate origin guard ([#110](https://github.com/Tsubaki01/ambercast/issues/110)) ([5e5a626](https://github.com/Tsubaki01/ambercast/commit/5e5a626f619272f9de033e0663e26ab6a1722c7e))
* **run:** compose and classify AI-call timeouts for path B/C ([#113](https://github.com/Tsubaki01/ambercast/issues/113)) ([b7f6b5b](https://github.com/Tsubaki01/ambercast/commit/b7f6b5b4828e90835cef4bd541454b82b9895384))
* **run:** compose fresh AbortSignal timeout into resolveAiProvider's isAvailable probe ([#128](https://github.com/Tsubaki01/ambercast/issues/128)) ([32f357a](https://github.com/Tsubaki01/ambercast/commit/32f357a3515e9bf1c0ace580b275fbb7f078c0dd))
* **run:** projectRoot-relative screenshot paths + 3-state RunReport persistence ([#136](https://github.com/Tsubaki01/ambercast/issues/136)) ([53ae31e](https://github.com/Tsubaki01/ambercast/commit/53ae31e5621ca1d05fbf18f2e236ae52b4c53b9f))
* **run:** redact accessibility-tree snapshots and drop screenshots at the AI boundary ([#96](https://github.com/Tsubaki01/ambercast/issues/96)) ([1a858ff](https://github.com/Tsubaki01/ambercast/commit/1a858ff9814bcfe7154542f1585385a8a6676e26))
* **run:** redact secret/run values at the report boundary for path A ([#95](https://github.com/Tsubaki01/ambercast/issues/95)) ([63d00e3](https://github.com/Tsubaki01/ambercast/commit/63d00e305147f8a485a7d7e79c427f5e75378cca))
* **run:** reject cross-origin navigate destinations at replay time ([#106](https://github.com/Tsubaki01/ambercast/issues/106)) ([c25b72c](https://github.com/Tsubaki01/ambercast/commit/c25b72c385913633853a4f6af4f1d38dc95fde8b))
* **run:** reject substring-embedded secrets and re-verify before persisting grounding ([#97](https://github.com/Tsubaki01/ambercast/issues/97)) ([18f85ea](https://github.com/Tsubaki01/ambercast/commit/18f85eafbf21313672d79ed51a0459c81b963415))
* **run:** rewrite jsonContainsResolvedSecret to iterative fail-closed scan, close trace closed-vocabulary gap (F1+F4) ([#152](https://github.com/Tsubaki01/ambercast/issues/152)) ([28acfb8](https://github.com/Tsubaki01/ambercast/commit/28acfb88f154cae1a3bf4ec01d96d3c4d7683de8))
* **scripts:** ensure-locked terminal states for worktree removal (SPEC-G3) ([#246](https://github.com/Tsubaki01/ambercast/issues/246)) ([d6c9d87](https://github.com/Tsubaki01/ambercast/commit/d6c9d877fda384aefb194a229a98a5f735d6e181))
* **secrets:** enforce strict 1:1 grant consumption on the run side, regenerate on attribution-unsound fresh plans (F5) ([#154](https://github.com/Tsubaki01/ambercast/issues/154)) ([0b402ed](https://github.com/Tsubaki01/ambercast/commit/0b402ed68854e1f6b6ef1798594dcfc3f10040ea))
* **security:** deny AI CLI child env and reap unresponsive processes on abort ([#93](https://github.com/Tsubaki01/ambercast/issues/93)) ([01274bb](https://github.com/Tsubaki01/ambercast/commit/01274bb4ad55c9708eb97c22feacf881a7aeb2b0))
* **security:** reject generated/replayed secret refs absent from test.md ([#94](https://github.com/Tsubaki01/ambercast/issues/94)) ([29ca2c1](https://github.com/Tsubaki01/ambercast/commit/29ca2c198c72d02d418be346d00b3a3174bf6c64))
* **usecases:** unify exit-code aggregation priority to 2&gt;3&gt;4&gt;1&gt;5&gt;0 ([#91](https://github.com/Tsubaki01/ambercast/issues/91)) ([7aa41c6](https://github.com/Tsubaki01/ambercast/commit/7aa41c669cf828988f66c6a2fd3b3a62fdebccd4))
* wire EventSink into generate, strip $schema from claude-code-cli, and fix run.ts step-start timing ([#111](https://github.com/Tsubaki01/ambercast/issues/111)) ([ff44a2a](https://github.com/Tsubaki01/ambercast/commit/ff44a2a33cb2448c2899e9907999c38fcda627df))
* **workflow:** let sessions with live background work pass the Stop guard ([#19](https://github.com/Tsubaki01/ambercast/issues/19)) ([1f559cb](https://github.com/Tsubaki01/ambercast/commit/1f559cb60a81b940192bf481877c91086c012008))


### Miscellaneous Chores

* bootstrap TypeScript build toolchain (tsdown, Node &gt;=22.14) ([#11](https://github.com/Tsubaki01/ambercast/issues/11)) ([82524ed](https://github.com/Tsubaki01/ambercast/commit/82524edc8e8fd9ffb4a4df3e0e1f3bf55740919f))
