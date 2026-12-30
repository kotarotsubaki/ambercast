---
title: ambercast heal
description: ambercast heal 的标志、修复阶段、限制、授权、CI 规则和写入行为参考。
---

`ambercast heal` 修复执行计划及其定位缓存伴生文件。你可以选择要处理的 prompt，在不提交的情况下测量修复，也可以授权写入。

## 标志 {#flags}

不传 `files` 时，heal 通过发现机制选择 prompt。

| 标志 | 取值 | 作用 | 默认值 |
| --- | --- | --- | --- |
| files | path[] | 字面 prompt 路径；缺省时执行发现机制 | discovery |
| --dry-run | boolean | 只测量修复，不提交已缓冲的执行计划和定位缓存改动 | false |
| --yes, -y | boolean | 授权以非交互方式提交 | false |
| --ai | claude\|codex | 覆盖提供商 | omitted |
| --allow-empty | boolean | 允许空选择 | false |
| --list | boolean | 只列出，不修复 | false |
| --json | boolean | JSON 封套 | false |
| --no-color | boolean | 禁用 ANSI 颜色 | false |

## 修复模型 {#repair-model}

完成的修复结果是 `healed`、`partially-healed`、`unresolved` 或 `no-changes-needed` 之一。每种结果的 `application` 和 `stopReason` 取值都受到约束。

heal 最多分三个阶段修复：

1. 先修复定位缓存。
2. 再修复单个步骤或执行计划的后半部分。
3. 只有前面的阶段没能修好该用例，并且尚未到达用例期限时，才修复整份执行计划。

第三阶段会解析 AI 执行器并调用生成，因此可能调用真实的提供商。

在修复回放中，heal 解析没有引文的意图所对应的元素时，会向提供商追加一条指令：可见标签可能已被改名。提供商随后可以提议满足该意图的那一个元素，即使它的名称已不同。

对带引文的意图，heal 不会追加这条指令，`run --resolve` 也从不追加。被提议的元素只有在获得授权后才会保存。

heal 从不做新的机密同意决定。第二阶段的候选如果含有无效的机密名、违反允许列表或与环境变量冲突，heal 以 `secret-name-invalid` 拒绝它。第三阶段的候选如果改变了完整的逻辑机密名集合，heal 以 `stage3Rejection.reason: "secret-set-changed"` 拒绝它。这种拒绝不会写入任何执行计划或定位缓存更新。

CLI 面向人的输出随后会打印 `hint: ` 和下面的提示，其中的 `<file>` 会被替换成实际的 prompt 路径。`--json` 输出包含 `stage3Rejection`，不含提示。

`秘匿値の構成が変わった。ambercast generate --force <file> で再生成し同意を取り直す`

## 限制 {#limits}

- `heal.maxStepRepairs` 设置后是一个正数硬上限，限制增量修复中真实的提供商调用次数。它计入元素确认，不计入失败关闭的基线测量和第三阶段。
- `heal.caseTimeoutMs` 是整个用例的受理期限，取正数，默认值为 `300000` ms。

## 确认 {#confirmation}

在交互模式下，ambercast 先显示修复摘要与变更，再请求批准。如果 ambercast 无法生成变更摘要，则不显示变更行，直接请求批准。每条变更原样显示 `changeFacets` 中的标识符，顺序与 JSON 一致。例如，`entry-value-changed, target-mapping-changed`。

`--dry-run` 的提案仅适用于当次运行。下次执行 `heal` 时，提案可能不同。

除 `--dry-run` 外，heal 只有在获得授权之后才会提交修复产物。`--yes` 以非交互方式授权。

## CI {#ci}

除 `--list` 外，在 CI 中运行 heal 会被拒绝，除非 `ci.heal` 为 `true`。

## 前置条件与写入 {#preconditions}

除 `--list` 外，加载某个 prompt 的执行计划之后，该执行计划引用的每个目标都必须设置 `healReplayIsolation: "idempotent"`，否则 heal 会让这个 prompt 以 `CONFIG_INVALID` 失败，退出码为 `2`。`healReplayIsolation` 的默认值是 `stateful`。执行计划没有引用的其他目标不会阻止 heal。

第三阶段只在原执行计划引用的目标范围内重新生成执行计划。使用其他已配置目标的候选属于无效的 AI 响应，错误码为 `AI_RESPONSE_INVALID`；但如果原执行计划引用了多个目标，且响应同时报告了非空的 `ambiguities`，则结果为 `PROMPT_AMBIGUOUS`。heal 不会回放该候选。

heal 会缓冲执行计划和定位缓存的写入，直到获得授权后才结算。不过每次测量仍可能通过 `runsDir` 内的存储写入尝试证据，这可能发生在授权之前，也可能发生在 `--dry-run` 期间。

进程退出码的取值及其优先级由[退出码](/ambercast/zh-cn/reference/exit-codes/#aggregation-priority)规定，各个退出码列在[退出码表](/ambercast/zh-cn/reference/exit-codes/#exit-code-table)中。

相关页面：[配置](/ambercast/zh-cn/reference/configuration/#grounding)、[报告](/ambercast/zh-cn/reference/reports/#heal-results)、[文件布局](/ambercast/zh-cn/reference/file-layout/#run-artifacts)

## 保存的浏览器状态 {#saved-browser-state}

`targets.<name>.storageState` 使用保存的 Cookie 和 localStorage 启动 `run` 及非列表模式的 `heal`。文件验证和命令范围见[配置](/ambercast/zh-cn/reference/configuration/#saved-browser-state)。加载状态不代表验证了身份。
