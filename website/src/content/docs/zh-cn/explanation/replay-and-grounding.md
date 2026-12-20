---
title: 回放与定位缓存
description: 回放复用已记录的定位缓存，因此完全覆盖的运行无需调用 AI，未命中时默认失败关闭，只有加上 `--resolve` 才会实时解析。
---

回放复用 ambercast 已记录的内容。记录缺失或不可用时，除非你选择实时解析，否则回放会停止。

## 作为回放依据的定位缓存 {#grounding-as-replay-evidence}

`run` 为 `ai` 步骤和绑定元素的步骤读取定位缓存。绑定元素的步骤包括 click、press、fill、fill-secret 和 capture。导航和所有断言直接检查实时页面，不查询定位缓存。

元素条目保存定位器、指纹、意图摘要和出处。解析时使用保存的定位器并校验指纹。条目的结构见[定位缓存文档](/ambercast/zh-cn/spec/grounding-document/)。

解析器会区分命中与 `fingerprint-mismatch`、`element-not-found`、`ambiguous-match`、`snapshot-invalid`、`secret-contaminated`。已保存的忽略槽位允许按下述有限规则匹配。计算或重新解析元素时，`snapshot-invalid` 和 `secret-contaminated` 会中止该用例。在已保存条目的等待期间，`snapshot-invalid` 视为未命中，会重试到步骤截止时间。已保存条目的比对不会返回 `secret-contaminated`。

回放随后走以下四条路径之一：

- 有效条目：不调用 AI，直接回放。
- 完整性失败：无论是否传入 `--resolve`，都失败关闭。
- 可恢复的未命中且带 `--resolve`：实时解析。
- 可恢复的未命中且不带 `--resolve`：以 `GROUNDING_UNRESOLVED` 停止，退出码为 4。

元素条目直到步骤截止时间仍不匹配，才算未命中。详见[等待页面切换](#stored-entry-wait)。

相关链接：[定位缓存文档](/ambercast/zh-cn/spec/grounding-document/)、[元素指纹](/ambercast/zh-cn/spec/fingerprint/)、[ambercast run](/ambercast/zh-cn/reference/cli/run/#ai-calls)

## 定位缓存命中时 {#grounding-hit}

已覆盖且有效的 AI 轨迹无需解析 AI 执行器即可回放。回放会先走这条路径，再考虑任何代理式回退。

元素解析命中时，回放使用本次观测到的完整指纹，不再请求新的解析。缓存完整时，运行无需探测提供方，命中也不会产生 AI 调用事件。

相关链接：[ambercast run](/ambercast/zh-cn/reference/cli/run/#replay)、[CI 中的确定性](/ambercast/zh-cn/explanation/determinism-in-ci/#bounded-side-effects)

## 显式解析下的未命中 {#miss-with-explicit-resolution}

完整性校验失败的定位缓存，即使带 `--resolve` 也会失败关闭，例如覆盖证明或校验证明失败。JSON 无效不属于此类：它无法携带可读取的覆盖主张，因此算缓存未命中，`--resolve` 会解决它。

`--resolve` 只处理两类情况：定位缓存不存在，或整体不可用，例如 JSON 无效，或缺少该步骤的条目；以及结构有效但可恢复的条目。由已淘汰格式版本写入的定位缓存也属于可恢复情况。对含有元素绑定步骤的执行计划，不带 `--resolve` 时 `run` 会将其报告为 `GROUNDING_UNRESOLVED`。当实时解析找到元素且用例按下文方式保存时，`run --resolve --update-cache` 会重新生成它。

带 `--resolve` 时，元素未命中会实时解析。要在用例运行过程中确认绑定，至少一个步骤必须在 `confirms` 中列出该操作。当这些步骤都以有效依据通过时，ambercast 将条目列为待保存内容。

用例的所有步骤都通过后，剩余的操作和 capture 条目也会列入。操作包括 click、press、fill 和 fill-secret。其中包括未列在 `confirms` 中的操作，以及 `element-visible` 断言匹配到多个候选的操作。

用例中途失败或中断时，元素条目只有通过 `confirms` 确认后才可以保存。写入文件还需要回写开关允许。开关取决于 `localWriteBack`、`--update-cache` 和 `ci.updateGroundingCache`。

用例通过且定位缓存保存成功后，同一执行计划可从相同页面状态开始回放，无需调用 AI。`ai` 步骤仍然只有在通过且留下验证记录时才创建条目。没有留下记录的通过仍需要在回放时使用 `--resolve`。

相关链接：[ambercast run](/ambercast/zh-cn/reference/cli/run/#grounding-write-back)、[控制定位缓存回写](/ambercast/zh-cn/how-to/control-grounding-writeback/)

## 不解析时的未命中 {#unresolved-miss}

不带 `--resolve` 时，`run` 既不会实时解析冷启动未命中，也不会解析可恢复的未命中。在 AI 驱动的回放中，没有可用轨迹的 `ai` 步骤会以 `grounding-unresolved` 失败关闭，退出码为 4，并提示使用 `--resolve`。

元素未命中同样失败关闭，退出码为 4，不会实时解析元素。

相关链接：[ambercast run](/ambercast/zh-cn/reference/cli/run/#resolve)、[读取结构化输出](/ambercast/zh-cn/agents/reading-structured-output/#decision-tree)

## 等待页面切换 {#stored-entry-wait}

已保存的元素条目与当前页面不一致时，ambercast 不会因为第一次比对失败就判定为未命中。出现不一致后，它最多等待 100 ms，然后重新比对，直到条目匹配或步骤截止时间已过。比对本身另外耗时。

截止时间是步骤开始时刻加上目标的 `resolveTimeoutMs`。上一步的操作仍在切换页面时，只要页面切换完成后条目能够匹配，该步骤仍无需调用 AI 即可继续回放。

等待不会改变匹配的判定标准。ambercast 沿用不等待时的同一套规则，包括已保存的忽略槽位，并且不会操作不匹配的元素。

到截止时间条目仍不匹配，该步骤即为未命中。不带 `--resolve` 时，回放以 `GROUNDING_UNRESOLVED` 停止，退出码为 4。带 `--resolve` 时，ambercast 实时解析该元素。

因此，页面确实已经变化的步骤，也会先等完截止时间的剩余部分，再停止或重新解析。调大 `resolveTimeoutMs` 会延长这段等待，上限为 `60000`。取 `0` 时只比对一次。

这里有两个限制。第一，指纹按 role 和名称覆盖目标、它的父元素和相邻的兄弟元素。指纹不标识页面，也不标识记录。

等待期间，如果正在离开的页面在同名元素周围显示相同的 role 和名称，且 locator 只匹配该元素，ambercast 会操作它。这个差别有影响时，请在操作之前添加 `assert` 步骤，检查只有新页面才有的内容，并添加 `element-count` 断言，要求只有旧页面才有的元素数量为 `0`。每个断言都会反复检查到步骤截止时间，因此操作只会在两者都成立之后执行。

第二，不带 `--resolve` 的回放只在截止时间前没有任何比对匹配时才会停止，因此页面切换晚于截止时间的目标，请调大 `resolveTimeoutMs`。如果正在离开的页面已经匹配该条目，ambercast 会立即操作它，调大 `resolveTimeoutMs` 也没有作用。带 `--resolve` 时，ambercast 按截止时间那一刻的页面重新解析，而那一刻的页面可能仍是正在离开的页面。

## 每次回放都变化的邻近文字 {#changing-neighbor-text}

已有成分且目标和结构不变时，如果只有邻近文字在每次回放间变化，首次无 AI 回放会停止一次。再次运行 `ambercast run --resolve`，并成功写回定位缓存后，重新确定目标时发现不同的邻近文字，其变化不会再使该元素的回放停止。其他原因造成的停止不在此列。因此不保证该元素此后一定无需 AI 即可回放。目标是否有无障碍名称都适用。

v5 之前写入的定位缓存没有成分，因此会多停止一次。第一次 resolve 只重建含成分的严格记录项。下一次 resolve 才添加忽略槽位。

邻近元素出现或消失等结构变化仍为不匹配，不会放宽匹配。不允许 resolve 的回放不会添加忽略槽位。操作前，ambercast 仍比较本次回放的完整指纹，包括忽略的名称。

resolve 文字变化前，先确认页面显示的是预期记录。[报告](/ambercast/zh-cn/reference/reports/#neighbor-name-warnings)说明本次新增的忽略槽位及保存结果。

## 漂移的移交 {#drift-handoff}

`fingerprint-mismatch` 表示匹配到的元素当前指纹与保存的指纹不同。`run` 将其记录为独立的分类，与解析成功的情况区分开。

自愈先做一次失败关闭的基线回放，只有仍有失败时才尝试修复。

相关链接：[自愈模型](/ambercast/zh-cn/explanation/healing-model/#three-stages)、[UI 变更后的测试自愈](/ambercast/zh-cn/tutorials/repair-your-first-drift/)

## 保存的浏览器状态 {#saved-browser-state}

`targets.<name>.storageState` 使用保存的 Cookie 和 localStorage 启动 `run` 及非列表模式的 `heal`。文件验证和命令范围见[配置](/ambercast/zh-cn/reference/configuration/#saved-browser-state)。加载状态不代表验证了身份。
