---
title: "规范变更日志"
description: "产物版本的接受必须 (MUST) 遵循 Ambercast 执行计划规范，而非凭借发布版本号的直觉。"
---

## 版本历史 {#version-history}

| 变更 | 证据 | 迁移义务 |
| --- | --- | --- |
| report 3.13 → 3.14: `STORAGE_STATE_INVALID`, `storage-state-unverified`, `targets.<name>.storageState` | `repo:src/report/schema.ts`, `repo:src/core/config/schema.ts` | 路径或内容变更无需重新生成执行计划或定位缓存。 |
| 带截止时间的轮询也适用于已保存元素条目的比对。出现未命中后，ambercast 最多等待 100ms 后重新比对，直到条目匹配或步骤截止时间已过；比对本身另需时间。截止时间的最终观测匹配则回放继续，不匹配则停止或重新解析。定位缓存、执行计划、报告和配置的格式不变。 | `repo:src/usecases/run.ts` | 无需迁移。依赖已保存条目未命中后立即停止的测试，需要预留最长 `resolveTimeoutMs` 的等待。 |
| report 3.12 → 3.13 新增步骤 `binding.ignoredNames`、`neighbor-name-ignored` 警告，以及 recoverable-miss 的 `verification`、`difference` 和 `changedNames`。 | `repo:src/report/schema.ts`, `repo:src/usecases/run.ts` | 已保存的 3.12 及更早报告仍可读取，不补充新字段。新输出和公开 Schema 只接受 3.13。 |
| 定位缓存 v4 → v5 为元素记录项添加可选的 `components` 和 `ignoredNames`。跨次回放可使用已保存的邻近名称忽略槽位；同次回放的操作仍由完整指纹保护。 | `src/core/ir/schema.ts`、`src/core/ir/fingerprint.ts` | v4 仍可读取，无须重新生成。新写入的文档使用 v5；没有改动的运行保持文件不变。v5 Schema 仅接受 v5，v4 Schema 保持冻结。旧版 ambercast 无法读取 v5；回退时通过 `ambercast run --resolve --update-cache` 重新生成定位缓存。 |
| report 3.11 → 3.12 新增可选的 `replayReadiness`。 | `repo:src/report/schema.ts:59` | 没有此字段的旧版报告仍可读取。执行计划 5 和定位缓存 4 不变，无需重新生成。 |
| 用例的所有步骤都通过后，click、press、fill、fill-secret 和 capture 的定位缓存条目也会在允许回写时保存。定位缓存格式不变。 | `repo:src/usecases/run.ts:3744-3778`, `repo:src/usecases/run.ts:4731-4737` | 无需迁移。 |
| provider 响应新增可选 `assumptions`；`ambiguities` 仅表示目标分配未确定。producer 指纹改变，已有执行计划过期。 | `repo:src/core/ir/schema.ts`, `repo:src/core/ai/plan-producer-bundle.ts` | 按[生成器变更后重新定位](/ambercast/zh-cn/how-to/upgrade/#reground-after-producer-change) 重新生成执行计划并重建定位缓存。 |
| report 3.10 → 3.11 新增 `generator-assumption` 警告。Stage 3 接受的假设仅出现在 `healed` 行的可选 `warnings` 中。假设不会阻止 generate 或 heal。单目标响应的歧义变为可重试的 `AI_RESPONSE_INVALID`，退出码为 3。多目标分配未确定时仍为 `PROMPT_AMBIGUOUS`，退出码为 2。 | `repo:src/report/schema.ts`, `repo:src/usecases/generate.ts`, `repo:src/usecases/heal.ts` | 验证封闭 union 的使用者必须 (MUST) 使用 3.11 Schema。参见[升级步骤](/ambercast/zh-cn/how-to/upgrade/#reground-after-producer-change)。 |
| 移除 CLI 的 `--strict` 及 MCP generate 输入 `strict`。 | `repo:src/core/cli/manifest.ts`, `repo:src/adapters/mcp/tool-schemas.ts` | 从调用中删除两者。`generate --strict` 因未知选项以退出码 2 结束，MCP 拒绝 `strict`。参见[升级步骤](/ambercast/zh-cn/how-to/upgrade/#reground-after-producer-change)。 |
| 生成器的 confirms 指令不再让提供方排除前面的动作。它会列出那些其预期效果有已验证状态作为证据的前置 click、press、fill、fill-secret 或 capture 步骤，因此位于提交之前的 fill 也可以被确认并保存。producer bundle 指纹会变化。执行计划 5、定位缓存 4 和 report 3.10 保持不变。 | `repo:src/core/ai/prompt-envelope.ts` | 早期版本生成的所有执行计划都已过期。先运行 `ambercast generate`，再运行 `ambercast run --resolve --update-cache`。重新生成会把定位缓存替换为空缓存，因此每个元素步骤都会重新绑定。没有逐字引用的步骤会调用一次 AI。然后确认普通的 `ambercast run` 以零次 AI 调用通过。执行计划始终提交；只有 `grounding.repositoryPolicy` 为 `committed` 时才将定位缓存与执行计划一起提交，为 `uncommitted` 时保留在本地。 |
| 定位缓存 v3 → v4 允许按 role 唯一的无名称元素的定位器携带空 accessible name。v2 和 v3 已废弃：check 报告 stale-grounding，不带 --resolve 的 run 以 GROUNDING_UNRESOLVED 失败，heal 在定位缓存重新生成前失败。 | `repo:src/core/ir/schema.ts` | 运行 ambercast run --resolve --update-cache 重新生成定位缓存；AI 步骤会重新执行。generate 将未改变执行计划的 v2 或 v3 定位缓存替换为空的 v4。旧版 ambercast 无法读取 v4，其 generate 会将 v4 替换为空的 v3。 回退后需要使用旧版本重新生成定位缓存。旧版本拒绝空名称，因此无法恢复无名称元素的绑定。不得用不同 ambercast 版本处理同一定位缓存。 |
| report 3.9 → 3.10：新增 `CASE_ABORTED`（environment、case 作用域、退出码 3、`{reason, stepId}` details）和 `PROMPT_AMBIGUOUS`（usage、case 作用域、退出码 2、`{ambiguities}` details）。每个 `run` CaseAbort、agentic 目标拒绝和未分类异常结果行现在都携带对应的 case 错误，而不是没有错误；`heal` 将 Stage 3 和最终回放的失败作为 case 错误报告，涵盖所有 kind，而非仅限 agentic。generate 或 heal 的 Stage 3 因提示词歧义而失败时，会产生 `PROMPT_AMBIGUOUS`（退出码 2），而不是无错误代码的崩溃（退出码 3）。 | `repo:src/report/schema.ts`, `repo:src/usecases/run.ts`, `repo:src/usecases/heal-report.ts`, `repo:src/usecases/generate.ts` | Report 消费者必须 (MUST) 接受当前的 `3.10` 契约，包括携带 case 作用域 details 的 `CASE_ABORTED` 和 `PROMPT_AMBIGUOUS`。此 report 变更仅为新增内容，无需重新生成 执行计划 或 定位缓存。`heal` 报告中每个 case 的 `errors` 会增多，`summary` 中标记为 `errored` 的结果行也会增多；断言这些结果行的 `errors` 为空的测试必须考虑新的 case 错误。依赖提示词歧义时旧有无错误代码的退出码 3 崩溃的测试，必须改为期待退出码 2 和一条结果行 (`repo:src/report/schema.ts`)。 |
| report 3.8 → 3.9：为 `AiResponseIssueCode` 新增四个确认引用 issue code，并为 case 范围的 environment 错误新增 `AGENTIC_STEP_FAILED`。同一版本中，AI 引导的断言工具和追踪回放的合格/不合格判定采用了带截止时间的轮询。 | `repo:src/report/schema.ts:99,170-175`, `repo:src/usecases/run.ts` | Report 消费者必须 (MUST) 接受当前的 `3.9` 契约，包括 `AiResponseIssueCode` 中的 `confirms-unknown-step`、`confirms-not-earlier`、`confirms-not-action` 和 `confirms-duplicate`，以及携带 case 范围 details 的 `AGENTIC_STEP_FAILED`。此 report 变更仅为新增内容，无需重新生成 执行计划 或 定位缓存。依赖 AI 引导的断言工具或追踪回放单次不合格观测的测试，需要考虑截止时间前的轮询 (`repo:src/report/schema.ts:99,170-175`)。 |
| 带截止时间的轮询（`run.ts` 中的八个站点：首次绑定阶段 1、四个 执行计划 assert 循环（包括 `text-visible` / `url-matches` 的浏览器检查路径）、AI 引导的断言工具，以及追踪回放的两个合格/不合格判定（事件与验证））在到达截止时间的等待之后，总会再进行一次观测，并将该次观测判定为最终结果（即使真实计时器在截止时间之后才触发）。元素 assert 的 `expected` 文字在没有 `roleHint` 时不包含角色部分。 | `repo:src/usecases/run.ts` | 无需重新生成 执行计划、定位缓存 或 report。依赖截止前陈旧样本（或无 roleHint 时含双空格的 `expected` 文字）的测试需要更新期望值。 |
| 执行计划 v4 → v5 为涉及元素的步骤新增有来源依据的 `intent`／`confirms` 字段及限定于 Target 的 `locale`；定位缓存 v2 → v3 将单独的指纹证据替换为 `{locator, fingerprint, intentDigest, provenance}`；report 3.7 → 3.8 新增 heal Stage 1 的 `binding` 诊断和原因词汇。 | `repo:src/core/ir/schema.ts`, `repo:src/report/schema.ts` | 重新生成 v4 执行计划；v5 是接受的 执行计划 格式。v2 定位缓存 伴生文档也已废弃，必须随对应 执行计划 一起重新生成。 |
| TP3：通过完整的 registry 统一 executor 的 kind 词汇，并删除 TP2 引入但不可达的 `executor-unregistered` 原因。未启用 `--resolve` 时，element step 的 grounding 未命中统一报告 `GROUNDING_UNRESOLVED`：退出码由 3 变为 4，且从无错误代码变为有代码。Plan v4、grounding v2 和 config schema 保持不变；report 3.7 仅缩小 browser launch 的 reason 枚举。 | `repo:src/core/executor/kinds.ts`, `repo:src/adapters/browser/registry.ts`, `repo:src/usecases/run.ts`, `repo:src/report/schema.ts` | 报告使用方应移除 `executor-unregistered`，并接受 element step 的 `GROUNDING_UNRESOLVED`。无需重新生成执行计划或定位缓存。 |
| TP2：目标配置由 `targets.<name>.browser` 改为 `targets.<name>.executor`，删除 `RunCaseOutcome.engine`，在报告契约中新增 `sessions[name].executor`；新增 `EXECUTOR_UNSUPPORTED` 错误代码，并将 `BROWSER_LAUNCH_FAILED` 原因的旧 `engine` 前缀改为 `executor` (`executor-unregistered`)；执行计划 schema 不变 | `repo:src/core/config/schema.ts`, `repo:src/report/schema.ts`, `repo:src/report/error-mapping.ts` | 若无需显式指定 executor，应删除旧 browser 键；否则迁移至 `executor: { kind: "playwright", browser: "chromium" }` (`executor.browser`)。loader 会以 `ConfigInvalidError` 拒绝旧键。报告使用方须处理已删除的 `RunCaseOutcome.engine`、新增的 `sessions[name].executor`、新的 `EXECUTOR_UNSUPPORTED` 代码及更名后的原因；此次 schema 变更无需重新生成 执行计划。 |
| 执行计划 v3 → v4 为步骤新增必填的目标名称，重命名元素引用，并移除执行计划中的浏览器选择。 | `repo:src/core/ir/schema.ts` | 重新生成 v3 的执行计划；v4 是被接受的执行计划格式。 |
| 定位缓存 v1 → v2 把追踪定位器的字段改名为 `element`。 | `repo:src/core/ir/schema.ts` | 与执行计划 v4 一起重新生成定位缓存。 |
| report 3.6 → 3.7 新增步骤的目标名称和每个目标的会话。 | `repo:src/report/schema.ts` | 使用方必须 (MUST) 接受 report `3.7` 的字段。 |
| 执行计划 v1 → v2 增加指令覆盖率 | `repo:src/core/ir/schema.ts:46-62`,, `repo:src/core/ir/schema.ts:906` | 生成者与消费者必须 (MUST) 拒绝 v1 并重新生成或报告其过时；不得 (MUST NOT) 对其进行就地迁移 (`repo:src/core/ir/schema.ts:1654`)。 |
| fingerprint v1 → v2 | `repo:CHANGELOG.md:297` | v2 是唯一被接受的标签。带有覆盖声明的当前出处文档在随后的严格/规范验证失败时，完整性必须 (MUST) 判定为失败；未带有该声明的伴随文档在 `run` 中可能发生缓存未命中，而 `check` 定位缓存 检查将模式无效的内容归类为 `invalid`（公开状态依据 [新鲜度与摘要](/ambercast/zh-cn/spec/freshness/#freshness-consequences)） (`repo:src/usecases/run.ts:898-905`) (`repo:src/usecases/check-grounding.ts:62-63`)。 |
| 生成者 bundle 指纹进入 `inputsDigest` | `repo:CHANGELOG.md:259` | 变更前生成的 执行计划 必须 (MUST) 重新生成，因为它们已过时 (`repo:CHANGELOG.md:259`)。 |
| report 2.0 → 3.0 | `repo:CHANGELOG.md:277`,, `repo:CHANGELOG.md:274` | Report 消费者必须 (MUST) 接受当前的 `3.0` 契约，而不是从 执行计划 版本推断兼容性 (`repo:src/report/schema.ts:59`)。 |
| report 3.0 → 3.1 | `repo:src/report/schema.ts:446-489` | Report 消费者必须 (MUST) 接受当前的 `3.1` 契约（包括可选的结构化错误诊断），而不是从 执行计划 版本推断兼容性 (`repo:src/report/schema.ts:446-489`)。 |
| report 3.1 → 3.2 | `repo:src/report/schema.ts:244,450` | Report 消费者必须 (MUST) 接受当前的 `3.2` 契约（包括可选的 `PROMPT_PATH_INVALID` details 分支），而不是从 执行计划 版本推断兼容性 (`repo:src/report/schema.ts:244,450`)。 |
| report 3.2 → 3.3 | `repo:src/report/schema.ts:735,1161` | Report 消费者必须 (MUST) 接受当前的 `3.3` 契约（包括可选的 AI 调用计量字段），而不是从 执行计划 版本推断兼容性 (`repo:src/report/schema.ts:735,1161`)。 |
| report 3.3 → 3.4 | `repo:src/report/schema.ts:370,458,483` | Report 消费者必须 (MUST) 接受当前的 `3.4` 契约（包括可选的 `BROWSER_LAUNCH_FAILED` details 分支），而不是从 执行计划 版本推断兼容性 (`repo:src/report/schema.ts:370,458,483`)。 |
| 执行计划 v2 → v3 删除 secret-grant provenance | `repo:src/core/ir/schema.ts:880-888`,, `repo:src/core/ir/schema.ts:686-702` | 生成者与消费者必须 (MUST) 拒绝 v2 并重新生成或报告其过时；不得 (MUST NOT) 对其进行就地迁移 (`repo:src/core/ir/schema.ts:1654`)。 |
| report 3.4 → 3.5 | `repo:src/report/schema.ts:87-89,319,474-477,1158-1159` | Report 消费者必须 (MUST) 接受当前的 `3.5` 契约（包括三个新的 secret-policy error code：`SECRET_ENV_VAR_COLLISION`、`SECRET_CONSENT_REQUIRED`、`SECRET_SYNTAX_REJECTED`、可选的 `GROUNDING_UNRESOLVED` details 分支 (`stepId`) (`reason`)，以及可选的 `GenerateResult.secrets`/`warnings` fields），而不是从 执行计划 版本推断兼容性 (`repo:src/report/schema.ts:87-89,319,474-477,1158-1159`)。 |
| report 3.5 → 3.6 | `repo:src/report/schema.ts:963,972,986,995` | Report 消费者必须 (MUST) 接受当前的 `3.6` 契约，包括所有四个 completed heal-result 分支新增的可选 `repairTrace` 诊断字段，而不是从 执行计划 版本推断兼容性。该字段投影每个案例的 Stage 1/2/3 尝试与结果历史（issue #383 / SPEC-9 至 SPEC-12）。admission-denied 阶段不会添加 `repairTrace` 条目，仅通过 `stopReason: "attempt-limit" \| "deadline"` 体现；被中断（interrupted）的工作完全不会产生 completed 结果（报告为 `skipped`），因此既没有 `repairTrace` 条目，也没有 `stopReason` (`repo:src/report/schema.ts:963,972,986,995`)。 |

## 兼容性策略 {#compatibility-policy}

产物版本的接受必须 (MUST) 遵循 [Ambercast 执行计划规范](/ambercast/zh-cn/spec/overview/#compatibility)，而非凭借发布版本号的直觉。模式版本变更可以 (MAY) 在次要版本中要求重新生成，因为执行计划是派生产物 (`repo:src/core/ir/schema.ts:46-62`)。

## 设计理由 {#rationale}

变更日志在一个规范位置记录了兼容性变更及其重新生成后果，因此消费者无需从软件包版本控制中推断产物兼容性。

被否决的备选方案是仅跟踪软件包发布。生成者契约指纹的变更，可能在执行计划的模式版本不变时使执行计划过期，所以该方案被否决 (`repo:CHANGELOG.md:259`) (`repo:src/core/ir/schema.ts:46-62`)。
