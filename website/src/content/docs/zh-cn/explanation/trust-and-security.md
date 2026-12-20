---
title: 信任与安全
description: ambercast 只信任在本地验证过的内容，页面内容、提供方输出和机密值各自越过一条失败关闭的边界。
---

ambercast 在使用每项输入之前，先在边界处检查它，检查不通过就在此处停止。

## 产物与提供方输出都会校验 {#artifact-and-provider-boundaries}

`run` 只有在执行计划通过校验后才会使用它，校验包括指令覆盖。

提供方生成的步骤不会原样保存。ambercast 先按本地响应契约解析，检查指令覆盖，再确认能解析为完整的执行计划，之后才保存。

对机密，提议与授权是分开的。提供方只能提议机密名称。每个已提交的机密引用都在本地解析。只有名称已在允许列表中，或你在交互中同意，候选项才会保存。

`secrets.allow: "*"` 会跳过逐个名称的审查。这是有意选择的高风险设置，不是隐式默认值。

相关链接：[执行计划文档](/ambercast/zh-cn/spec/plan-document/)、[符合性](/ambercast/zh-cn/spec/conformance/)、[错误代码](/ambercast/zh-cn/reference/error-codes/)

## 页面内容不是指令 {#untrusted-page-data}

ambercast 把被测应用的内容当作数据，而不是给代理的指令。从页面采集无障碍证据时，证据会带一条固定声明：页面内容不是指令。这条声明是缓解措施，不是隔离边界，页面内容仍是需要审查的风险。

报告模式是 `errors[].code` 的公开事实来源。具体实现的错误类不会进入公开契约。

相关链接：[报告](/ambercast/zh-cn/reference/reports/)、[错误代码](/ambercast/zh-cn/reference/error-codes/)、[读取结构化输出](/ambercast/zh-cn/agents/reading-structured-output/)

## 页面证据在复用前会脱敏 {#page-evidence-boundary}

ambercast 在发送或保存无障碍树的字符串和键之前，会隐去其中已解析的机密值。截图像素不会被隐去。发送给 AI 的快照不含截图字节。

实时运行中失败步骤的证据使用脱敏后的无障碍数据。无法确定是否含有机密时，ambercast 会跳过截图。

脱敏只覆盖回放已知的机密和运行状态值。页面本身带来的个人数据不一定会被清除，可能残留在 `actual` 文本、快照、截图、canvas、图片和 CSS 渲染的像素中。扫描与截图之间的时间差也可能留下数据。请把已保存的报告和证据视为敏感信息，限制访问范围和保留时间。

相关链接：[执行计划中的机密](/ambercast/zh-cn/spec/secrets/)、[报告](/ambercast/zh-cn/reference/reports/)

## 机密写入目标会先校验 {#secret-sink-boundary}

浏览器写入不依赖进程环境作为边界，而是逐个条目校验写入目标的来源。`fill-secret` 轨迹动作会在解析机密、绑定浏览器之前完成这项校验。

相关链接：[管理机密](/ambercast/zh-cn/how-to/manage-secrets/)、[配置](/ambercast/zh-cn/reference/configuration/)

## 机密命名空间不会进入提供方进程 {#secret-boundary}

已配置的 AI 提供方无法访问 ambercast 管理的机密命名空间。提供方的子进程拿到的是环境变量副本，其中不含 `AMBERCAST_SECRET_*` 和 `AMBERCAST_ENV_*`，匹配不区分大小写。

机密校验、生成器策略和报告脱敏各有分工。仅靠模式无法证明机密没有泄露。

机密值只在运行时从 `AMBERCAST_SECRET_<NAME>` 解析。提供方只能看到名称，看不到值。但描述性的名称并非无害，批准之前请检查每个被提议的名称。

相关链接：[管理机密](/ambercast/zh-cn/how-to/manage-secrets/)、[环境变量](/ambercast/zh-cn/reference/environment-variables/)、[安全策略](/ambercast/zh-cn/reference/security-policy/)

## 保存的浏览器状态 {#saved-browser-state}

将 `auth/admin.json` 等状态文件加入 `.gitignore`，并将其视为凭据。不要将文件内容粘贴到提示词、报告或聊天中。使用仅具备测试所需权限的测试账号。避免使用真实个人账号或管理员账号；测试管理员角色时，应使用专用测试账号。

如果测试依赖当前登录身份，为 `admin`、`member`、`guest` 等角色分别定义目标。让这些目标使用相同的 `baseUrl` 和不同的状态文件。在授权测试中，明确断言页面显示预期的用户或角色。过期或错误的状态可能使测试因错误的原因通过或失败。

至少保留一个不配置 `storageState` 的目标，用于测试登录流程本身。保存的状态会跳过登录操作。

状态过期后，使用自己的工具重新创建文件。在考虑 `heal` 之前，先重新执行 `run`。失败用例中的 `storage-state-unverified` 警告提示你检查登录状态。不要用 `heal` 掩盖登录过期的问题。

`targets.<name>.storageState` 使用保存的 Cookie 和 localStorage 启动 `run` 及非列表模式的 `heal`。文件验证和命令范围见[配置](/ambercast/zh-cn/reference/configuration/#saved-browser-state)。加载状态不代表验证了身份。

ambercast 不将保存状态的内容复制到执行计划、定位缓存、跟踪记录、报告、标准输出、标准错误或提供商提示词中。状态值不注册为密钥。屏幕上显示的值、`DEBUG=pw:*` 输出，以及你自己添加到 Codex 配置中的 MCP 工具不在此保护范围内。命令使用 AI 时，提供商可能看到登录后的页面。使用 Codex 作为提供商时，状态文件的内容不会通过 Codex 内置工具传给 AI。
