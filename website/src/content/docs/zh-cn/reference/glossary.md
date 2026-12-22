---
title: 术语表
description: ambercast 全站术语的规范性定义，以及翻译时必须保持原样的字面量词元索引。
---

每项定义均为规范性定义，表述简洁。字段、标志位、状态和错误的完整表格，请查阅各定义所链接的归属页面。规划阶段的词元在当前版本中没有运行时语义，不可使用。

## 产物术语 {#artifact-terms}

以下定义由 Schema 和解析器约束，界定产物的核心模型。

| 术语 | 规范性定义 | 所属 Schema / 命令 | 避免混淆的概念 |
| --- | --- | --- | --- |
| plan | 执行计划 (plan) 是一份符合 Schema 校验的 `PlanDocument`，其 `inputsDigest` 记录规范化 Prompt 的来源凭证，正文记录命名目标与可执行步骤。 | `PlanDocument`；[执行计划文档](/ambercast/zh-cn/spec/plan-document/) | prompt 或 grounding |
| grounding | 定位缓存 (grounding) 是针对每份执行计划独立的、符合 Schema 校验的缓存，其 `planDigest` 把以步骤为键的条目绑定到一份执行计划。 | `GroundingDocument`；[定位缓存文档](/ambercast/zh-cn/spec/grounding-document/) | 执行计划或运行报告 |
| artifact | 产物 (artifact) 是针对代码库内 `.test.md` Prompt 派生出的执行计划或定位缓存伴生文件。 | 布局解析器；[文件布局](/ambercast/zh-cn/reference/file-layout/#companions) | 运行凭据 |
| fingerprint | 指纹 (fingerprint) 是一种元素定位值，包含字面量算法 `a11y-neighborhood-v2` 与一个 SHA-256 哈希值。 | `Fingerprint`；[元素指纹](/ambercast/zh-cn/spec/fingerprint/) | `planDigest` |
| inputs digest | 输入摘要 (inputs digest) 是基于规范化 Prompt、执行计划 Schema 版本、生成器模板指纹、生产器产物包指纹和命名目标计算出的权威 SHA-256 来源凭证摘要。 | `computeInputsDigest`；[新鲜度与摘要](/ambercast/zh-cn/spec/freshness/) | `planDigest` |
| plan digest | 执行计划摘要 (plan digest) 是排除 `generatorMeta` 后符合 Schema 校验的执行计划的权威 SHA-256 哈希值，用于绑定定位缓存。 | `computePlanDigest`；[新鲜度与摘要](/ambercast/zh-cn/spec/freshness/) | `inputsDigest` |
| normalized test prompt | 规范化测试 Prompt (normalized test prompt) 至多移除一个开头的 U+FEFF 字符，并将 CRLF 或单独的 CR 映射为 LF，同时保留其余全部内容。 | `normalizeTestMd`；[提示词文件格式](/ambercast/zh-cn/reference/prompt-format/#normalization) | 格式清理 |

`PlanDocument` 与 `GroundingDocument` 是严格的运行时信任边界，JSON Schema 派生自二者。

## 执行术语 {#execution-terms}

以下定义由命令和报告约束，界定执行、目标解析和报告的契约。

| 术语 | 规范性定义 | 所属 Schema / 命令 | 避免混淆的概念 |
| --- | --- | --- | --- |
| replay | 回放 (replay) 是 `run` 连同定位缓存一起执行执行计划。未传入 `--resolve` 的回放不会调用 AI。 | `ambercast run`；[ambercast run](/ambercast/zh-cn/reference/cli/run/) | heal |
| freshness | 新鲜度 (freshness) 是 `check` 命令针对执行计划和定位缓存产物报告的来源凭证状态，而非执行结果。 | `ambercast check`；[新鲜度与摘要](/ambercast/zh-cn/spec/freshness/) | 运行成功 |
| stale | 过期 (stale) 是已完成的 `check` 状态，表示对应产物的新鲜度不可信。 | `CompletedCheckResult`；[ambercast check](/ambercast/zh-cn/reference/cli/check/#status-vocabulary) | UI 漂移 |
| drift | 漂移 (drift) 是元素无障碍邻域中的局部变动，该变动会改变其指纹。 | 指纹解析器；[元素指纹](/ambercast/zh-cn/spec/fingerprint/) | 过期的执行计划来源凭证 |
| heal | 自愈 (heal) 是一项修复命令。在 `--list` 之外，它要求执行计划引用的每个目标都设置 `healReplayIsolation: "idempotent"`，在 CI 中还要求 `ci.heal: true`。 | `ambercast heal`；[ambercast heal](/ambercast/zh-cn/reference/cli/heal/#preconditions)；[CI 中的 heal](/ambercast/zh-cn/reference/cli/heal/#ci) | 运行时的定位缓存回退 |
| target | 目标 (target) 是命名的已配置浏览器目的地。执行计划的每个步骤都指明其目标，`generate` 从已配置目标中选择，Prompt 未指明时使用 `defaultTarget`。`run`、`check` 和 `heal` 从执行计划取得目标。 | `defaultTarget`；[配置](/ambercast/zh-cn/reference/configuration/#key-table) | prompt |
| replay isolation | 回放隔离 (replay isolation) 是指目标策略 `healReplayIsolation`；`idempotent` 允许自愈，`stateful` 拒绝自愈。自愈会检查执行计划引用的每个目标。 | 目标配置 / `ambercast heal` | 执行计划中的目标定义 |
| report envelope | 报告信封 (report envelope) 是由报告命令返回的、带版本且按命令区分的结构化结果。 | `ReportEnvelope`；[报告](/ambercast/zh-cn/reference/reports/#envelope) | 持久化的 `report.json` |
| report persistence | 报告持久化 (report persistence) 是运行信封针对最终信封写入记录的状态，取值为 `persisted`、`failed` 或 `not-attempted`。 | 运行 `ReportEnvelope`；[报告](/ambercast/zh-cn/reference/reports/#persistence) | 语义测试结果 |
| secret reference | 机密引用 (secret reference) 是由 `SecretRef` 接受的完整值字符串，在 `secrets.` 之后包含一个或多个由点分隔的段，每段由 ASCII 字母、数字或下划线组成。 | `SecretRef`；[提示词文件格式](/ambercast/zh-cn/reference/prompt-format/#secret-references) | 字面量机密 |
| consent | 同意 (consent) 是 `generate` 在持久化含有 `secrets.allow` 之外机密名称的候选项之前所需的交互式决定。 | `ambercast generate`；[管理机密](/ambercast/zh-cn/how-to/manage-secrets/) | 运行时机密值解析 |
| allowlist | 许可列表 (allowlist) 是在生成持久化候选项之前，由 `secrets.allow` 接受的已审查逻辑机密名称集合。 | 配置 / `ambercast generate`；[配置](/ambercast/zh-cn/reference/configuration/#secret-consent) | 机密接收端源 |
| `secrets.allow` | `secrets.allow` 是预先批准的逻辑机密名称配置数组。取高风险值 `"*"` 时，它无需逐名审查就接受 AI 提议的所有名称。 | `RawConfig`；[配置](/ambercast/zh-cn/reference/configuration/#secret-consent) | `AMBERCAST_SECRET_*` 值 |
| `SecretNameChoice` | `SecretNameChoice` 是提供商侧在投影的 `allowedName` 与新的 `nameHint` 之间做出的严格选择。在存在已提交的 `SecretRef` 之前，二者都在本地解析。 | `SecretNameChoice`；[值类型](/ambercast/zh-cn/spec/value-types/#shared-types) | 已提交的 `SecretRef` |

`stale` 属于 check 结果，不是 run 结果状态。自愈对幂等目标的检查在列表模式下跳过。

## 翻译不可变词元注册表 {#translation-invariant-registry}

本注册表是翻译时需要原样保留的字面量词元索引，覆盖全部参考页。版本行的第四列是对应发布提交中记录的 `REPORT_SCHEMA_VERSION`。

| 不可变词元 | 规范性说明 | 归属 | 避免混淆的概念 |
| --- | --- | --- | --- |
| `$id` | `$id` 是为每个生成的 Schema 公开发布的 JSON Schema 标识符。 | [JSON Schema 规范](/ambercast/zh-cn/reference/json-schemas/#publication-metadata) | 配置中的 `$schema` |
| `$schema` | `$schema` 是现有配置文件中的必填标识字段，也是生成 Schema 中的 draft 声明。 | `RawConfig`；[配置](/ambercast/zh-cn/reference/configuration/#key-table) | `$id` |
| `**` | `**` 是可跨越路径分隔符的发现通配符。 | 匹配器；[发现模式](/ambercast/zh-cn/reference/discovery-patterns/#pattern-language) | 单段 `*` |
| `--` | `--` 终止选项解析，并将其后的词元保留为字面量路径。 | CLI 解析器；[CLI 概览](/ambercast/zh-cn/reference/cli/overview/#command-flag-matrix) | 以 `--` 开头的文件名 |
| `--allow-empty` | `--allow-empty` 使得解析该选项的命令在选择集为空时仍被允许执行。 | CLI 解析器；[CLI 概览](/ambercast/zh-cn/reference/cli/overview/#command-flag-matrix) | `--list` |
| `--allow-headless` | `--allow-headless` 解除 view 的非交互式拒绝；若终端已经处于交互式，则为空操作。 | `ambercast view`；[ambercast view](/ambercast/zh-cn/reference/cli/view/#interactive-gate) | 已实现的 `--headed` |
| `--resolve` | `--resolve` 会在定位缓存缺失时显式允许 run 使用实时 AI 解析；未传入时，run 会拒绝该未命中。 | `ambercast run`；[ambercast run](/ambercast/zh-cn/reference/cli/run/#flags) | 离线测试发现 |
| `--clear` | `--clear` 处于规划阶段（在当前版本中未实现），没有被当前 baseline 解析器接受的语义。 | [ambercast baseline 与 restore](/ambercast/zh-cn/reference/cli/baseline-restore/#planned-boundary) | 当前命令执行的文件删除 |
| `--config` | `--config` 是命令局部选项，由 `generate`、`check` 和 `view` 解析。 | CLI 解析器；[CLI 概览](/ambercast/zh-cn/reference/cli/overview/#command-flag-matrix) | `AMBERCAST_CONFIG` |
| `--dir` | `--dir` 指定 `ambercast init` 生成文件所在的目标目录，并在 `ambercast mcp` 中选择会话根目录。 | `ambercast init`；[ambercast init](/ambercast/zh-cn/reference/cli/init/#flags)；[ambercast mcp](/ambercast/zh-cn/reference/cli/mcp/#flags) | 配置 `testDir` |
| `--dry-run` | `--dry-run` 会阻止 generate 与 heal 命令写入产物。 | generate/heal；[ambercast generate](/ambercast/zh-cn/reference/cli/generate/#flags) | `--list` |
| `--force` | `--force` 使已实现的 generate 命令退出对新鲜执行计划的复用逻辑；对 `ambercast init` 而言，则是替换已存在的配置文件而非拒绝执行。 | `ambercast generate`；[ambercast generate](/ambercast/zh-cn/reference/cli/generate/#flags)；[ambercast init](/ambercast/zh-cn/reference/cli/init/#flags) | heal `--yes` |
| `--host` | `--host` 选择 view 的绑定地址；必须是具体 IP 或 `localhost`，不允许通配地址。 | `ambercast view`；[ambercast view](/ambercast/zh-cn/reference/cli/view/#host-binding) | 目标的 `baseUrl` |
| `--json` | `--json` 选择序列化的结构化报告输出。`generate`、`run`、`check` 和 `heal` 接受该选项。 | CLI 渲染器；[报告](/ambercast/zh-cn/reference/reports/#envelope) | MCP JSON-RPC |
| `--list` | `--list` 由 `generate`、`run`、`check`、`heal` 解析；各命令页面拥有各自的列表结果语义。`init`、`view` 和 `mcp` 均不接受该选项。 | CLI 解析器；[CLI 概览](/ambercast/zh-cn/reference/cli/overview/#command-flag-matrix) | `--allow-empty` |
| `--no-reset` | `--no-reset` 处于规划阶段（在当前版本中未实现），没有被当前 run 解析器接受的语义。 | [ambercast baseline 与 restore](/ambercast/zh-cn/reference/cli/baseline-restore/#planned-boundary) | `--force` |
| `--port` | `--port` 将 view 固定为单一的严格端口，而非自动递增尝试候选端口。 | `ambercast view`；[ambercast view](/ambercast/zh-cn/reference/cli/view/#port-selection) | 配置 `viewer.port` |
| `--yes` | `--yes` 授权 heal 在无需交互式确认的情况下直接完成结算，并跳过 init 的确认提示；两者都不能替代用户自身的审查。 | `ambercast heal`；[ambercast heal](/ambercast/zh-cn/reference/cli/heal/#flags)；[ambercast init](/ambercast/zh-cn/reference/cli/init/#flags) | generate `--force` |
| `.ambercast.grounding.json` | `.ambercast.grounding.json` 是确切的相邻定位缓存伴生文件后缀。 | 布局解析器；[文件布局](/ambercast/zh-cn/reference/file-layout/#companions) | 执行计划后缀 |
| `.ambercast.plan.json` | `.ambercast.plan.json` 是确切的相邻执行计划伴生文件后缀。 | 布局解析器；[文件布局](/ambercast/zh-cn/reference/file-layout/#companions) | 定位缓存后缀 |
| `.baseline` | `.baseline` 处于规划阶段（在当前版本中未实现），当前布局解析器不会推导该路径。 | [ambercast baseline 与 restore](/ambercast/zh-cn/reference/cli/baseline-restore/#planned-storage-and-freshness) | 已实现的 `.runs` |
| `.runs` | `.runs` 是默认 `runsDir` 的末尾路径段，并非独立解析的根目录。 | 配置 / [文件布局](/ambercast/zh-cn/reference/file-layout/#run-artifacts) | 伴生产物 |
| `.test.md` | `.test.md` 是已发现 Prompt 路径获取布局映射所需的确切后缀。 | 布局解析器；[提示词文件格式](/ambercast/zh-cn/reference/prompt-format/#file-identity) | 任意 Markdown |
| `0.1.0` | `0.1.0` 指代版本库更新日志中 2026-09-03 的发布版本。 | [变更日志](/ambercast/zh-cn/reference/changelog/#release-010) | 产物 Schema 版本 |
| `0.12.0` | `0.12.0` 是本参考文档集所记录的当前软件包版本。 | package / [兼容性](/ambercast/zh-cn/reference/compatibility/#compatibility-table) | 报告 `3.14` |
| `2 > 3 > 4 > 1 > 5 > 0` | `2 > 3 > 4 > 1 > 5 > 0` 是进程退出码从强到弱的固定优先级顺序。 | 退出码选择器；[退出码](/ambercast/zh-cn/reference/exit-codes/#aggregation-priority) | 数值大小顺序 |
| `@ambercast-secret` | `@ambercast-secret` 是被拒绝的旧式 Prompt 语法，必须在重新生成执行计划 v3 产物前移除。 | Prompt 解析器；[迁移机密授权](/ambercast/zh-cn/how-to/upgrade/#migrate-secret-grants) | 机密引用 |
| `AMBERCAST_AI_PROVIDER` | `AMBERCAST_AI_PROVIDER` 提供环境变量级别的 Provider 覆盖。 | 配置环境变量；[环境变量](/ambercast/zh-cn/reference/environment-variables/#configuration) | CLI `--ai` |
| `AMBERCAST_CONFIG` | `AMBERCAST_CONFIG` 提供环境变量级别的配置路径覆盖。 | 配置环境变量；[环境变量](/ambercast/zh-cn/reference/environment-variables/#configuration) | CLI `--config` |
| `AMBERCAST_ENV_*` | `AMBERCAST_ENV_*` 是对 AI 提供商子进程隐藏且未列出的 Ambercast 输入命名空间。 | 子进程运行器；[环境变量](/ambercast/zh-cn/reference/environment-variables/#provider-child-environment) | `AMBERCAST_SECRET_*` |
| `AMBERCAST_SECRET_*` | `AMBERCAST_SECRET_*` 用于解析机密引用，且对 AI 提供商子进程隐藏。 | 机密适配器 / 子进程运行器；[环境变量](/ambercast/zh-cn/reference/environment-variables/#secrets) | `AMBERCAST_ENV_*` |
| `CI` | `CI` 在已定义、非空且值不严格为小写 `false` 时处于激活状态。 | 环境信息；[环境变量](/ambercast/zh-cn/reference/environment-variables/#secrets) | 通用真值解析 |
| `CONFIG_INVALID` | `CONFIG_INVALID` 是针对无效配置的结构化用法错误代码。 | 报告 Schema；[错误代码](/ambercast/zh-cn/reference/error-codes/#code-vocabulary) | 进程退出码 2 本身 |
| `FS_IO_ERROR` | `FS_IO_ERROR` 是针对文件系统 I/O 失败的结构化环境错误代码。 | 报告 Schema；[错误代码](/ambercast/zh-cn/reference/error-codes/#code-vocabulary) | 任意被拒绝的产物 |
| `GitHub Security Advisories` | GitHub Security Advisories 是私密安全漏洞报告通道。 | `SECURITY.md`；[安全策略](/ambercast/zh-cn/reference/security-policy/#vulnerability-reporting) | 公开 Issue |
| `GroundingDocument` | `GroundingDocument` 是拥有定位缓存 `schemaVersion`、`planDigest` 与条目的严格 Schema。 | `GroundingDocument`；[定位缓存文档](/ambercast/zh-cn/spec/grounding-document/) | `PlanDocument` |
| `INTERRUPTED` | `INTERRUPTED` 是针对执行中断的结构化环境错误代码。 | 报告 Schema；[错误代码](/ambercast/zh-cn/reference/error-codes/#code-vocabulary) | 断言失败 |
| `JSON-RPC` | `JSON-RPC` 承载已实现的 MCP 服务器的 stdio 消息。 | [ambercast mcp](/ambercast/zh-cn/reference/cli/mcp/#usage) | CLI `--json` |
| `PlanDocument` | `PlanDocument` 是拥有执行计划版本、来源凭证、目标与步骤的严格 Schema。 | `PlanDocument`；[执行计划文档](/ambercast/zh-cn/spec/plan-document/) | `GroundingDocument` |
| `SECRET_REF_PATTERN` | `SECRET_REF_PATTERN` 是由 `SECRET_REF_SOURCE` 构建的锚定全值正则表达式。 | `SecretRef`；[提示词文件格式](/ambercast/zh-cn/reference/prompt-format/#secret-references) | 未锚定的片段 |
| `a11y-neighborhood-v2` | `a11y-neighborhood-v2` 是唯一被接受的元素指纹算法字面量。 | `Fingerprint`；[元素指纹](/ambercast/zh-cn/spec/fingerprint/) | 执行计划 Schema 版本 2 |
| `ambercast` | `ambercast` 是软件包二进制文件名称和 CLI 程序。 | package / CLI 概览 | 某个产物 Schema |
| `ambercast baseline` | `ambercast baseline` 处于规划阶段（在当前版本中未实现），会被当前解析器拒绝。 | [ambercast baseline 与 restore](/ambercast/zh-cn/reference/cli/baseline-restore/#status) | 已实现的命令 |
| `ambercast check` | `ambercast check` 是已实现的只读新鲜度检查命令。 | [ambercast check](/ambercast/zh-cn/reference/cli/check/) | `ambercast run` |
| `ambercast generate` | `ambercast generate` 是已实现的执行计划生成命令。 | [ambercast generate](/ambercast/zh-cn/reference/cli/generate/) | `ambercast run` |
| `ambercast heal` | `ambercast heal` 是已实现且受守卫保护的产物修复命令。 | [ambercast heal](/ambercast/zh-cn/reference/cli/heal/) | 运行时回退 |
| `ambercast init` | `ambercast init` 已实现，预定创建四个脚手架产物，已存在的产物可跳过。 | [ambercast init](/ambercast/zh-cn/reference/cli/init/#usage) | `ambercast generate` |
| `ambercast mcp` | `ambercast mcp` 启动已实现的 stdio MCP 服务器。 | [ambercast mcp](/ambercast/zh-cn/reference/cli/mcp/#usage) | MCP 工具名 |
| `ambercast restore` | `ambercast restore` 处于规划阶段（在当前版本中未实现），会被当前解析器拒绝。 | [ambercast baseline 与 restore](/ambercast/zh-cn/reference/cli/baseline-restore/#status) | 已实现的命令 |
| `ambercast review` | `ambercast review` 处于规划阶段（在当前版本中未实现），即使运行时报告 Schema 中包含 review 分支也是如此。 | [ambercast review](/ambercast/zh-cn/reference/cli/review/#status) | Schema 可用性 |
| `ambercast run` | `ambercast run` 是已实现的确定性回放命令。 | [ambercast run](/ambercast/zh-cn/reference/cli/run/) | `ambercast generate` |
| `ambercast view` | `ambercast view` 是已实现的只读本地结果查看器。 | [ambercast view](/ambercast/zh-cn/reference/cli/view/) | `ambercast run` |
| `ambercast_check` | `ambercast_check` 是已实现的只读 MCP 新鲜度检查工具。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI `ambercast check` |
| `ambercast_generate` | `ambercast_generate` 是已实现的 MCP 执行计划生成工具。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI `ambercast generate` |
| `ambercast_heal` | `ambercast_heal` 是已实现的 MCP 修复工具，支持预览及通过 token 授权的应用。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI `ambercast heal` |
| `ambercast_job_cancel` | `ambercast_job_cancel` 请求取消此服务器进程中的作业。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI 命令 |
| `ambercast_job_status` | `ambercast_job_status` 列出作业或获取单个作业的状态和结果。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI 命令 |
| `ambercast_review` | `ambercast_review` 是未来的 MCP 工具，未包含在已实现的六项工具中。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | 规划中的 CLI review |
| `ambercast_run` | `ambercast_run` 是已实现的 MCP 回放工具。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI `ambercast run` |
| `config.schema.json` | `config.schema.json` 是生成的配置 JSON Schema 及 npm 配置 Schema 导出目标。 | [JSON Schema 规范](/ambercast/zh-cn/reference/json-schemas/#generated-artifacts) | 配置实例 |
| `dryRun` | `dryRun` 是 CLI/MCP 自愈预览请求的输入字段；已完成的 `HealResult` 使用 `application: preview-only` 表示预览，而非 `dryRun` 字段。 | 自愈请求 / [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#heal-preview-and-apply) | HealResult 的表示形式 |
| `fresh-without-grounding` | `fresh-without-grounding` 是已完成的 check 状态，与 `fresh` 区分开来。 | check 结果；[ambercast check](/ambercast/zh-cn/reference/cli/check/#status-vocabulary) | 缺失执行计划 |
| `grounding.schema.json` | `grounding.schema.json` 是生成的定位缓存 JSON Schema 及 npm 导出目标。 | [JSON Schema 规范](/ambercast/zh-cn/reference/json-schemas/#generated-artifacts) | 定位缓存实例 |
| `healReplayIsolation` | `healReplayIsolation` 是目标策略，自愈要求执行计划引用的每个目标都将其设为 `idempotent`。 | 目标配置 / heal | 浏览器模式 |
| `inputsDigest` | `inputsDigest` 记录五项输入的执行计划来源凭证摘要。 | `computeInputsDigest`；[新鲜度与摘要](/ambercast/zh-cn/spec/freshness/) | `planDigest` |
| `isError` | `isError` 根据退出码映射与 MCP 专有失败对已实现的 MCP 工具结果分类。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | 测试失败状态 |
| `outputSchema` | 报告 Schema 过大，无法放入 `tools/list`，因此所有已实现的 MCP 工具定义均省略 `outputSchema`。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | 生成的 npm JSON Schema |
| `plan.schema.json` | `plan.schema.json` 是生成的执行计划 JSON Schema 及 npm 导出目标。 | [JSON Schema 规范](/ambercast/zh-cn/reference/json-schemas/#generated-artifacts) | 执行计划实例 |
| `planDigest` | `planDigest` 将定位缓存绑定至排除 `generatorMeta` 后的回放相关执行计划内容。 | `computePlanDigest`；[新鲜度与摘要](/ambercast/zh-cn/spec/freshness/) | `inputsDigest` |
| `producerBundleFingerprint` | `producerBundleFingerprint` 命名生产器契约来源凭证，其变更会改变 `inputsDigest`。 | 生成来源凭证 / [兼容性](/ambercast/zh-cn/reference/compatibility/#regeneration-boundary) | 元素指纹 |
| `report.json` | `report.json` 是调用目录下仅由 run 命令持久化的最终信封。 | run / [文件布局](/ambercast/zh-cn/reference/file-layout/#run-artifacts) | stdout 信封 |
| `reportPersistence` | `reportPersistence` 是运行信封对其持久化尝试状态的记录。 | 运行报告；[报告](/ambercast/zh-cn/reference/reports/#persistence) | 测试状态 |
| `review` | `review` 是报告 Schema 中的命令分支，并非已实现 CLI 命令的证据。 | `ReportEnvelope`；[报告](/ambercast/zh-cn/reference/reports/#result-shapes) | 可用命令 |
| `schemaVersion` | `schemaVersion` 用于区分带版本的执行计划、定位缓存或报告契约。 | IR/报告 Schema | 软件包版本 |
| `stderr` | `stderr` 用于传递 CLI 用法错误、崩溃诊断、持久化警告和 MCP 启动日志。 | CLI 运行时 / [ambercast mcp](/ambercast/zh-cn/reference/cli/mcp/#usage) | stdout 响应 |
| `stdio` | `stdio` 是已实现的 MCP 服务器传输方式。 | [ambercast mcp](/ambercast/zh-cn/reference/cli/mcp/#usage) | 网络端口 |
| `stdout` | `stdout` 用于传递帮助/版本信息和已完成的命令报告，进程状态则单独指定。 | CLI 运行时 / [报告](/ambercast/zh-cn/reference/reports/#envelope) | stderr 诊断信息 |
| `structuredContent` | `structuredContent` 在已实现的 MCP 响应中承载报告信封或 Job record。 | [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/#tool-table) | CLI JSON 文本 |
| `testIgnore` | `testIgnore` 在相对路径匹配包含规则之后将其排除。 | 发现匹配器；[发现模式](/ambercast/zh-cn/reference/discovery-patterns/#selection) | `testMatch` |
| `testMatch` | `testMatch` 要求相对路径至少匹配一项包含规则。 | 发现匹配器；[发现模式](/ambercast/zh-cn/reference/discovery-patterns/#selection) | `testIgnore` |
| `{{secrets.name}}` | `{{secrets.name}}` 示范了一个全值机密引用，其正文映射到环境变量键。 | `SecretRef`；[提示词文件格式](/ambercast/zh-cn/reference/prompt-format/#secret-references) | 字面量凭据 |

## 另请参阅 {#see-also}

- [CLI 概览](/ambercast/zh-cn/reference/cli/overview/)
- [配置](/ambercast/zh-cn/reference/configuration/)
- [报告](/ambercast/zh-cn/reference/reports/)
- [错误代码](/ambercast/zh-cn/reference/error-codes/)
- [退出码](/ambercast/zh-cn/reference/exit-codes/)
- [JSON Schema 规范](/ambercast/zh-cn/reference/json-schemas/)
- [环境变量](/ambercast/zh-cn/reference/environment-variables/)
- [MCP 工具](/ambercast/zh-cn/reference/mcp-tools/)

## 成分 {#components}

`components` 将指纹分为结构哈希，以及父元素和紧邻兄弟元素的名称哈希。结构包括目标角色和名称、邻近角色及兄弟元素是否存在。

## 忽略名称和槽位 {#ignored-names}

`ignoredNames` 列出跨次回放时不比较名称的槽位：`parent`、`siblingBefore` 和 `siblingAfter`。它不会排除目标名称，也不会跳过操作前的完整指纹比较。

## 差异类型 {#difference-kind}

`difference` 对含成分的指纹不匹配分类。`neighbor-names` 表示只有未忽略的邻近名称哈希不同；`structure` 表示结构哈希不同。没有成分时，ambercast 省略此分类。

## 保存的浏览器状态 {#saved-browser-state}

`targets.<name>.storageState` 使用保存的 Cookie 和 localStorage 启动 `run` 及非列表模式的 `heal`。文件验证和命令范围见[配置](/ambercast/zh-cn/reference/configuration/#saved-browser-state)。加载状态不代表验证了身份。
