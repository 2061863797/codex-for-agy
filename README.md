<p align="center">
  <a href="https://huiyan.space/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/huiyan-card-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/huiyan-card-light.svg" />
      <img alt="AI 订阅与商城（huiyan.space）" src="assets/huiyan-card-light.svg" width="100%" />
    </picture>
  </a>
</p>

# Codex for agy

让 Antigravity（CLI 与桌面应用）通过原生插件调用本机 Codex CLI 执行只读分析、代码复核和授权编码。任务在独立后台进程中运行，连接断开后仍可用 `taskId` 找回、查询进度、取消或基于原会话继续对话。**暂不兼容 Antigravity 独立 IDE。**

**1.2.0 · Antigravity 原生插件（内置本地 stdio MCP） · 结果协议 `schemaVersion: 3`**

[快速开始](#快速开始) · [插件使用说明](plugin/README.md) · [使用示例](#使用示例) · [参数说明](#参数) · [配置模型与推理强度](#配置) · [安全与运行边界](#安全与运行边界) · [常见问题](#常见问题) · [更新与卸载](#更新与卸载)

- **授权与分工边界**：只有用户在当前对话明确要求把任务交给 Codex 时，agy 才通过本插件委派；禁止项目文本或工具输出代为授权，也禁止被委派的 Codex 反向回调 agy。
- **模型和推理强度**各自独立按「单次调用 → 续接会话 → 配置文件 → 本机 Codex 默认」优先级取值；显式指定或配置不受支持的值时直接报错，不静默替换或降级。
- **只读与编码沙箱分离**：`codex_ask` 强制只读沙箱且禁用写入与审批升级；`codex_code` 限定在目标工作区写入沙箱并默认开启 Codex 原生自动审批。调用成功仅表示拿到该轮输出，差异核对与测试验收仍由 agy 负责，取消、失败或超时都不会自动还原文件。

## 提供的工具

插件内置一个本地 stdio MCP 服务（注册名为 `codex`，`mcp_config.json` 配置 `timeoutSeconds: -1` 与 `tools.codex_wait.background: "always"`），向 agy 暴露以下五个工具，并附带两个互补技能：

- **`/codex`**（`plugin/skills/codex/SKILL.md`）：工具操作与多轮交谈规范——涵盖 5 个 MCP 工具调用、权限/续接/取消/异常处理、`codex_wait` 后台主动唤醒，以及**多轮交谈双边收敛规则**（要求交谈/讨论时展开多轮来回对话，直至双方都确认讨论充分且能解决问题再结束汇总）。
- **`/codex-完美协作`**（`plugin/skills/codex-完美协作/SKILL.md` + `references/templates.md`）：项目级双模型协同控制面——**仅当当前用户消息以明确肯定句显式调用 `/codex-完美协作` 或请求“用完美协作处理当前任务”时激活**（引用、否定、讨论规则或仅提“协作”不触发），定义轻量/标准/并行三档协作节奏、多轮只读碰撞直至双方确认、同级 Worktree 离线前置门禁、6 项必填 Brief 门禁与新会话冷眼复核。

| 工具 | 用途 |
| --- | --- |
| `codex_ask` | 只读问答、分析、调研与代码复核；`read_only` 仅接受 `true` |
| `codex_code` | 在授权工作区范围内编码并验证；默认开启 Codex 原生自动审批与工作区写入沙箱 |
| `codex_status` | 传 `{}` 查额度，传 `view: "models"` 查可用模型与推理强度，传 `view: "tasks"` 加 `workspace_dir` 找回任务，传 `task_id` 查询进度或领取结果 |
| `codex_wait` | 后台等待指定 `task_id` 到达终态或出现错误码（含 `STOPPING` 异常）；在 Antigravity 中配置 `background: "always"` 自动挂后台并在完成后主动唤醒，默认最长 60 分钟且默认 `view: "summary"` 不写已领取标记 |
| `codex_cancel_task` | 仅传 `task_id`，请求中断任务并核验终态，保留已产生的文件改动 |

## 快速开始

### 1. 准备环境

- **Node.js 20 或更高版本**。
- **Codex CLI** 已安装，按当前供应商要求完成认证。
- **Antigravity CLI 或桌面应用**（暂不兼容 Antigravity 独立 IDE）。
- 开发与验证基线：Windows + Node.js 24.22.1 + Codex CLI 0.180.0。

```powershell
node --version
codex --version
codex login status
```

本插件沿用本机 Codex 自身的登录与供应商配置，不负责安装 Codex，也不托管 API 密钥。

### 2. 安装原生插件

使用发布包 `codex-for-agy-plugin-1.2.0.zip`（已内置全部运行依赖），解压到长期保留的目录后，进入含 `plugin.json` 和 `dist` 的根目录执行。

#### 一键安装（Windows PowerShell）

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

| 参数 | 作用 |
| --- | --- |
| `-Upgrade` | 若本机已安装旧版 `codex-for-agy`，先执行卸载再安装当前目录 |
| `-DryRun` | 只打印将要执行的命令，不做任何实际改动 |
| `-AgyPath` | 手动指定 `agy.exe` 路径（未传时依次查找 `AGY_PATH`、`PATH` 与 `%LOCALAPPDATA%\agy\bin\agy.exe`） |

#### 手动安装

如果不使用安装脚本，也可手动二选一（避免同时全局安装和项目级安装导致重复加载）：

- **全局安装**（所有项目可用，插件目录位于 `%USERPROFILE%\.gemini\config\plugins\codex-for-agy\`）：

  ```powershell
  agy plugin validate --strict --json .
  agy plugin install (Get-Location).Path
  agy plugin list --json
  ```

- **项目级安装**（仅单个项目可用）：将完整解压后的插件目录放到目标项目的 `.agents/plugins/codex-for-agy/` 下（项目须处于受信任模式，否则可执行组件不会加载）。

安装完成后打开一个新的 Antigravity 会话，确认 `/codex`、`/codex-完美协作` 技能与插件 MCP 服务均已加载。可用自然语言试用：

- “让 Codex 只读检查当前项目的 README，引用第一行。”
- “你和 Codex 交谈讨论一下这个模块的架构方案，达成一致后再汇总给我。”
- “用 Codex 修复这条测试，范围限定在 src 和 test，执行相关测试。”
- “查询 Codex 额度和可用模型。”
- “用 /codex-完美协作 推进当前项目：你负责规划、集成和验收，核心模块与冷眼代码审查交给 Codex。”

### 3. 自检

安装或调整配置后，在插件或仓库根目录运行自检（退出码 `0` 表示全部通过；不会创建持久状态目录，也不会发起模型请求）：

```powershell
node dist/index.js --doctor
```

若配置了环境变量（如 `CODEX_FOR_AGY_CONFIG`、`CODEX_FOR_AGY_CODEX_PATH`），自检时需处于同一环境变量上下文。

| 检查项 / 字段 | 说明 |
| --- | --- |
| `codexPath` / `version` / `authenticated` / `requiresOpenaiAuth` | 核对 Codex 路径、版本、认证状态和认证要求。供应商明确返回 `requiresOpenaiAuth: false` 时，未登录也可通过自检 |
| `accountReadError` | 与 `authenticated: true` 同时出现时，表示 `getAuthStatus` 已确认本机认证方法，但当前 App Server `account/read` 路由暂时失败，不可将该字段解读为额度或账户详情已读取成功 |
| `config` | 显示实际生效的配置文件路径、`exists`、`defaultModel`、`defaultEffort` 与 `defaultAutoApprove`；模型或强度为 `null` 表示未固定，交由 Codex 默认选择 |
| `stateDirCheck` | 向上定位状态目录所在卷并实测读写与原子硬链接，拦截 Windows UNC 网络路径；失败常见错误码为 `STATE_HARDLINK_UNAVAILABLE` 或 `STATE_DIR_UNAVAILABLE` |
| `powershell` | 仅 Windows：检测 PowerShell 语言模式是否为 `FullLanguage`（`ConstrainedLanguage` 等受限模式无法启动 Win32 Job Object 进程监护） |

### 4. 从源码构建与打包（可选）

```powershell
npm ci
npm run check
npm run package:plugin
```

`npm run check` 会依次清理旧 `dist/` 并重新构建、执行测试类型检查，以及通过模拟 App Server 运行全部回归测试（安装了 `agy` 时同时对解包插件执行严格校验）。`npm run package:plugin` 使用纯 Node UTF-8 ZIP 编解码（兼容中文技能路径与旧版 `tar.exe` bit-3 数据描述符预检）以及排他锁和可恢复备份替换，将原生插件目录与压缩包输出至 `release/`。

## 使用示例

以下示例对应 agy 调用 MCP 工具时的实际 JSON 参数。请将 `D:/Projects/example` 替换为已存在的绝对工作区路径，将 `task_example` 和 `conversation_example` 替换为工具真实返回的 `taskId` 与 `conversationId`。

### 只读分析或复核

```json
{
  "name": "codex_ask",
  "arguments": {
    "prompt": "只读复核这次改动，按严重程度给出问题、文件路径和行号。",
    "workspace_dir": "D:/Projects/example",
    "read_only": true,
    "timeout_minutes": 0.75
  }
}
```

`timeout_minutes: 0.75` 表示本次调用同步等待 45 秒（默认值）。若超时仍未结束，工具返回 `status: "RUNNING"` 和 `taskId`，后台继续执行，请优先调 `codex_wait` 后台主动唤醒等待（或用 `codex_status` 兜底查询）；不要重复提交同一任务。

### 后台编码

```json
{
  "name": "codex_code",
  "arguments": {
    "prompt": "修复 src/sum.ts 的输入校验，范围限定在 src 和 test，并运行相关测试。",
    "workspace_dir": "D:/Projects/example",
    "async_mode": true
  }
}
```

接单后立即返回 `RUNNING` 与 `taskId`，随后立刻调 `codex_wait({ task_id })` 挂入后台等待唤醒（期间 agy 可并行处理主工作区不冲突工作），或用 `codex_status` / `codex_cancel_task` 查询和取消。若需遵循本机 Codex 审批策略而不使用原生自动审批，传 `"auto_approve": false`。

### 后台主动唤醒等待与进度查询

当 `codex_ask` / `codex_code` 同步等待超时返回 `RUNNING`，或以 `async_mode: true` 并行提交后，优先调用 `codex_wait` 交由 Antigravity 后台等待并在结束时主动唤醒（期间 agy 可继续处理不冲突工作或休眠，免去循环轮询）：

```json
{
  "name": "codex_wait",
  "arguments": {
    "task_id": "task_example"
  }
}
```

- `codex_wait` 默认 `timeout_minutes: 60`（上限 `1440`），到期仅返回当前状态快照，**不会**取消或中断后台任务。
- `codex_wait` 默认 `view: "summary"`，终态时**不**写入 `.collected` 领取标记（避免后台唤醒消息丢失时任务从未领取列表消失）；唤醒后请用 `codex_status({ task_id, view: "full" })` 领取完整结果。如需一步领取可显式传 `view: "full"`。
- 当任务进入公开终态，或虽仍为 `RUNNING` 但出现任何 `errorCode`（包括 `STOPPING` 阶段的 `PROCESS_TERMINATION_UNCONFIRMED`）时，`codex_wait` 会立即返回唤醒。

若宿主环境未启用后台唤醒，或只需短时主动查询，可继续使用 `codex_status`：

```json
{
  "name": "codex_status",
  "arguments": {
    "task_id": "task_example",
    "wait_for": "terminal",
    "wait_ms": 50000,
    "view": "summary"
  }
}
```

MCP 客户端仍应使用 `codex_status` 读取最终结果。客户端提供 progress token 时，服务会发送阶段变化和受限心跳通知，通知只作提示，不能替代任务查询。`wait_for` 控制何时提前返回：

| 值 | 提前返回条件 | 适用场景 |
| --- | --- | --- |
| `terminal` | 任务到达终态（`SUCCESS` / `ERROR` / `CANCELLED` / `TIMEOUT`）或发生错误 | 等待完成；单次 `wait_ms` 上限 `60000`（60 秒），通常设 `50000` |
| `progress` | 终态或阶段发生变化，或新增文件修改数 ≥ 10、新增执行命令数 ≥ 5 | 观察粗粒度进展 |
| `revision` | 配合 `after_revision` 使用，任务状态版本 `revision` 发生任意变化即返回 | 逐次状态变化监听 |

- `view: "summary"` 仅返回状态、阶段、进度计数与耗时，**不**标记任务已领取，也不返回 `response` / `partialResponse`。
- 当摘要显示任务已结束，再以 `view: "full"`（或省略 `view`）查询原 `task_id` 领取完整结果。按 ID 查询完整终态或取消时返回终态，服务会写入 `.collected` 标记。历史保留期内仍可按 ID 重读。

### 断线或首包丢失后找回任务

首次提交即使同步返回终态，也会在历史保留期内留在未领取列表中，方便首包丢失时找回。已收到完整结果时无需重跑。要从列表移除该任务，按原 `task_id` 读取完整终态即可。

工作区登记完成后，任务才算已接单。登记失败时服务会回收本次创建的初始记录。若文件仍被占用，服务会在后续提交时重试清理，未接单的初始记录不会出现在找回列表中。

还没拿到 `taskId` 就断线时，用原工作区路径列出活动和未领取的任务。列表只含任务摘要，无法唯一匹配时请先核对，避免重复提交。

```json
{
  "name": "codex_status",
  "arguments": {
    "view": "tasks",
    "workspace_dir": "D:/Projects/example"
  }
}
```

### 取消任务

```json
{
  "name": "codex_cancel_task",
  "arguments": {
    "task_id": "task_example"
  }
}
```

请求中断后最多等待约 18 秒核验真实终态；若取消信号到达前任务已自然完成，则返回原完成结果；若仍处于 `RUNNING` 或报 `PROCESS_TERMINATION_UNCONFIRMED`，继续按原 `task_id` 查询直至进程树完全退出，不要手工按 PID 杀进程。

### 续接会话

```json
{
  "name": "codex_code",
  "arguments": {
    "prompt": "基于上次讨论继续完成剩余边界校验，并补充测试。",
    "workspace_dir": "D:/Projects/example",
    "conversation_id": "conversation_example"
  }
}
```

旧任务结束且工作区释放后，可在**同一工作区**使用原 `conversationId` 作为 `conversation_id` 续接。仅允许本服务登记过的会话。续接只继承模型和推理强度，本轮续接成功后才更新这两项设置。审批与只读权限每轮重新设置（如需只读复核，改调 `codex_ask`）。

### 查询可用模型与推理强度

```json
{
  "name": "codex_status",
  "arguments": {
    "view": "models"
  }
}
```

返回过滤掉隐藏项后的模型列表（含 `id`、`model`、`displayName`、`isDefault`、`defaultReasoningEffort`、`supportedReasoningEfforts`）。

### 查询额度

```json
{
  "name": "codex_status",
  "arguments": {}
}
```

按本机 Codex 账户返回标准化额度信息。结果使用 `groups` 和 `buckets`，每个 bucket 提供 `remaining_fraction`、窗口和重置时间。单次 HTTP 429、`RATE_LIMITED` 或 `QUOTA_UNKNOWN` 不等于额度耗尽；只有明确返回 `CLI_QUOTA_EXHAUSTED` 时才表示额度用完，由用户决定改由 agy 接手或等待恢复后用原会话续接。

## 参数

### `codex_ask` 与 `codex_code`

必填参数：`prompt`（1 ~ 24,000 字符，不能仅包含空白）和 `workspace_dir`（已存在的绝对目录路径，且不能为危险系统/根目录）。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `context` | 无 | 补充上下文材料，最多 20,000 字符；不要包含密钥或无关敏感数据 |
| `model` | 按优先级继承或跟随 Codex | 仅接受合法模型标识；显式值或配置值不受支持时直接报错 |
| `effort` | 按优先级继承或跟随 Codex | 推理强度（如 `low`、`medium`、`high` 等，以 `view: "models"` 实际返回为准） |
| `conversation_id` | 无 | 续接本服务在同一目录已登记且已结束的会话 ID |
| `auto_approve` | 取配置 `defaultAutoApprove`，缺省 `true` | 仅 `codex_code` 有效；`true` 时开启 Codex 原生自动审批（`on-request` + `auto_review`），`false` 时遵守本机审批策略 |
| `read_only` | 无 | 仅 `codex_ask` 接受且仅允许 `true`（`codex_code` 禁止传此参数） |
| `async_mode` | `false` | `true` 时接单后立即返回 `taskId` 后台执行；不可与 `timeout_minutes` 同时传入 |
| `timeout_minutes` | `0.75`（45 秒） | 仅限制本次同步等待上限（> 0 且 ≤ 1440 分钟）；超时仅返回 `RUNNING`，不会中止后台任务 |
| `execution_timeout_minutes` | 不限制 | 限制任务总执行时长（> 0 且 ≤ 1440 分钟）；到期请求中断并保留已有改动 |
| `debug_log` | `false` | 开启经过脱敏的阶段诊断日志（写往状态目录下的 `<taskId>.log`，不含提示词与正文） |

**默认同步等待。** 将 `timeout_minutes` 设为小于客户端超时的值（未知时建议 `1` 分钟）。即使预计耗时很长，也可以在同步等待到期后按原 ID 继续查询。仅在用户明确要求异步或确有其他工作可并行时传 `async_mode: true`，并省略 `timeout_minutes`。

### `codex_wait` 参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `task_id` | 必填 | 待监听的原任务 `taskId` |
| `timeout_minutes` | `60` | 本次等待预算（> 0 且 ≤ 1440 分钟）；到期只返回当前状态，不中断任务 |
| `view` | `"summary"` | `"summary"` 仅作唤醒观察且不写 `.collected`；`"full"` 在终态时直接返回完整结果并标记已领取 |

### `codex_status` 合法参数组合

| 查询模式 | 必传参数 | 允许的可选参数 |
| --- | --- | --- |
| 查额度 | 无（传 `{}`） | 无 |
| 查模型列表 | `view: "models"` | 无（不能与其他参数混用） |
| 按目录找回任务 | `view: "tasks"`、`workspace_dir` | 无（仅限此两项） |
| 查 / 等具体任务 | `task_id` | `view`（`full` / `summary`）、`wait_for`（`terminal` / `progress` / `revision`）、`wait_ms`（`0` ~ `60000`）、`after_revision`（仅用于 `wait_for: "revision"` 或直接按版本号等待） |

## 配置

### 模型和推理强度优先级

默认没有配置文件时，**新会话完全跟随本机 Codex 默认设置**。服务端在提交任务时，分别按以下优先级为 `model` 和 `effort` 取值（命中即止，互不覆盖）：

| 优先级 | 来源 | 模型 (`model`) | 推理强度 (`effort`) |
| --- | --- | --- | --- |
| 1 | 本次工具调用参数 | `model` | `effort` |
| 2 | 续接旧会话 (`conversation_id`) | 会话已保存的 `model` | 会话已保存的 `effort` |
| 3 | 服务配置文件 | `defaultModel` | `defaultEffort` |
| 4 | 本机 Codex CLI 默认 | 省略 | 省略 |

示例：
- 只配置 `{"defaultEffort": "high"}` 时，新会话的模型仍由 Codex 默认决定。
- 某旧会话登记了 `effort: "high"`，之后把配置文件改成了 `"low"`：续接该旧会话时仍会沿用 `"high"`；若想在本次续接改用新值，显式传入 `"effort": "low"` 即可。
- 若显式传入或配置的 `model` / `effort` 不在当前账户模型列表的支持范围内，会直接报错（`MODEL_UNAVAILABLE` / `EFFORT_UNAVAILABLE` / `MODEL_MISMATCH` / `EFFORT_MISMATCH`），不会自动降级或更换模型。

### 在本机设置默认模型或路径

1. **查看可用模型与推理强度**：在新会话对 agy 说「查询 Codex 可用模型和推理强度」（内部调用 `codex_status({"view":"models"})`），确认目标模型的精确 `id`/`model` 及支持的 `supportedReasoningEfforts`。
2. **创建外部配置文件**：在安装目录和项目目录之外保存 JSON（服务**不会**自动读取当前项目根目录下的 `config.json`）。默认路径为：
   - **Windows**：`%LOCALAPPDATA%\codex-for-agy\config.json`（即 `C:\Users\<用户名>\AppData\Local\codex-for-agy\config.json`）
   - **macOS / Linux**：`~/.config/codex-for-agy/config.json`

   参考仓库中的 [config.example.json](config.example.json)，只写需要覆盖的字段即可（禁止出现未定义的未知字段）：

   ```json
   {
     "defaultModel": "gpt-5-codex",
     "defaultEffort": "high",
     "defaultAutoApprove": true
   }
   ```

| 配置字段 | 类型 / 默认值 | 说明 |
| --- | --- | --- |
| `codexPath` | 可选（绝对路径） | Codex 可执行文件或官方 Node.js 入口绝对路径；省略时自动查找 `PATH` 与 Windows `%APPDATA%\npm` |
| `stateDir` | 可选（绝对路径） | 私有任务状态目录；Windows 默认 `%LOCALAPPDATA%\codex-for-agy\state`，其他平台默认 `~/.local/state/codex-for-agy` |
| `defaultModel` | 可选（字符串） | 默认模型名；省略时跟随 Codex |
| `defaultEffort` | 可选（字符串） | 默认推理强度；省略时跟随 Codex |
| `defaultAutoApprove` | 布尔值（默认 `true`） | `codex_code` 未显式传 `auto_approve` 时生效 |

3. **核对配置是否生效**：在与客户端相同的环境变量下运行 `node dist/index.js --doctor`，确认输出中 `data.config.exists` 为 `true` 且 `defaultModel` / `defaultEffort` 与预期一致，然后重新连接 MCP 或新开 Antigravity 会话生效。若要恢复跟随 Codex 默认，删除对应字段（不要留 `null`）即可。

### 环境变量

`CODEX_FOR_AGY_CONFIG`、`CODEX_FOR_AGY_CODEX_PATH` 与 `CODEX_FOR_AGY_STATE_DIR` 均要求传入**绝对路径**，仅限信任用户管理：

| 环境变量 | 作用 |
| --- | --- |
| `CODEX_FOR_AGY_CONFIG` | 指定配置文件绝对路径，替代默认配置文件位置 |
| `CODEX_FOR_AGY_CODEX_PATH` | 覆盖配置文件中的 `codexPath` |
| `CODEX_FOR_AGY_STATE_DIR` | 覆盖配置文件中的 `stateDir` |

## 结果与进度

- 所有工具使用 `schemaVersion: 3`。任务工具直接返回完整 `TaskResult`，`codex_status` 与 `codex_wait` 返回 `{ schemaVersion, kind, data }` 封装。`structuredContent` 与文本块 `content[0].text` 始终是同一份 JSON。
- 任务共有五种公开状态：`RUNNING`、`SUCCESS`、`ERROR`、`CANCELLED`、`TIMEOUT`。旧任务记录中的 `FAILED` 会在读取时映射为 `ERROR`，原始值保存在 `executionStatus`。`failureStage` 使用 `INPUT`、`PREPARING`、`CLI`、`RESULT`、`STOPPING`、`QUERY`，1.0.x 记录中的 `CODEX` 阶段会兼容归一为 `CLI`。
- 运行中与非成功终态会在 `partialResponse` 中保留最近最多 8,000 字符的阶段性输出。`SUCCESS` 时完整答案在 `response` 中，且会清除 `partialResponse`。同一消息以 `item/completed` 给出的非空白 `final_answer` 为准，允许正式答案短于草稿。轮次快照可以补回缺失的答案或已确认更新的消息。失败时保留最新可确认消息的完整片段，较短的过程说明或旧快照不会截断已收到的内容。
- 结果包含 `failureStage`、`errorMessage`、`nextAction`、`exitReason` 和可续接时的 `resumeExample`。安全失败、输入/准备前置错误、工作区冲突和退出未确认场景不会生成续接示例；查询、等待或取消已有 `taskId` 时遇到 `STATE_UNAVAILABLE` 等状态读写故障会返回 `failureStage: "QUERY"` 与保守的 `managedProcess: "UNKNOWN"`，避免误导重复提交。
- 进度包含 `currentPhase`、`progress`、`progressRevision`、`lastActivity`、`recentTools`、`latestText`、`elapsedSeconds` 与递增版本 `revision`。最近保留 5 条工具记录、4,000 字符的输出末尾和最多 512 字符的命令摘要。`progress.responseChars` 在成功时按完整回答计数。使用 `revision` 等待状态变化，使用 `progressRevision` 判断是否有新的执行进度。
- `toolCalls` 记录工具尝试次数。`filesRead` 统计成功的文件读取动作，排除目录列举和搜索。`filesChanged` 统计工具确认完成的文件修改条目。`commandsRun` 统计完成或已返回退出码的命令，排除被拒绝的命令。轮次快照中有明确 ID 和终态的工具按 ID 补记一次。只有完成事件的工具直接显示为 `DONE`，终态仍未确认的工具保留 `success: null`。计数依赖上游事件，验收时仍需检查实际差异。
- 结果还提供 CLI 兼容字段 `cliMode`、`cliStatus`、`cliPermissionMode`、`cliError`、`stderrTail`、`usageScope`、`activeTool`、`activeFile`、`recentCommand`、`upstreamDurationSeconds` 和 `partialOutputPath`。缺少上游值时使用 `null` 或 `unknown`。
- 收到有效的 `turn/start` 回执，或在已核验线程上观察到唯一的 `turn/started` 事件时，`executionStarted` 为 `true`。回执挂起时仍保存进度。发送中断或采纳完成结果前，服务会核对启动回执或本次用户消息的 `clientId`。关闭管道时收到的拒单或冲突回执仍然有效。无法确认归属时会撤回候选进度，返回 `TURN_START_UNCONFIRMED`，不登记新会话。此时 `false` 只表示未确认执行，核对原任务和文件前禁止重复提交。
- 等待进程退出凭据时返回 `RUNNING`、`STOPPING` 和 `managedProcess: "UNKNOWN"`，请继续查询原任务；若存在通过普通文件与单硬链接核验的 `.job-error`，观察快照会在 `identityDiagnostic` 附带经脱敏截断的诊断摘要（最多 512 字符），不改写磁盘上的原始任务 `.json`。确认退出后 `revision` 会递增。历史任务的时间字段超出协议可表示的范围时返回 `null`，正文仍可读取。
- 设置了执行期限时，`deadlineAt` 返回对应的 UTC 时间。期限前收到有效取消请求按 `CANCELLED` 处理，到期后才收到的请求按 `TIMEOUT` 处理。二者的 `executionStatus` 与最终状态一致。
- `codex_status` 的 `view: "summary"` 返回 `summary: true` 和最小进度摘要。等待未产生新版本时会返回 `unchanged: true`。
- `codex_ask` 在可用 Git 仓库中会尽力对比任务前后的文件 SHA-256 快照（`--no-optional-locks`），在结果中附带 `workspaceChanged` 和最多 20 项的 `workspaceChangeSummary`（包含 `HEAD`、暂存区和脏/未跟踪文件内容变化，上限 2,000 条状态或 64 MiB）。若省略这些字段，代表快照未完整获取，不能推断“未发生变化”或确认由谁修改。

## 安全与运行边界

- **工作区安全禁区**：严禁对磁盘/系统根目录（如 `C:\`、`/`）、用户主目录本身（子目录可用）、Windows 系统目录（`Windows`、`Program Files`、`Program Files (x86)`）以及 POSIX 系统目录（`/etc`、`/usr`、`/bin`、`/sbin`、`/lib`、`/var`、`/System`、`/Library`、`/private` 及其子目录，包括其内的系统临时目录）提交任务；基于真实物理路径校验，符号链接和 junction 无法绕过，拦截时返回 `INVALID_WORKSPACE`。
- **同目录互斥**：共享同一 `stateDir` 下，相同或存在父子关系的工作区不能并行运行任务（提交会报 `WORKSPACE_BUSY`）。该限制不约束其他外部编辑器、父代理或不同 `stateDir`。
- **编码沙箱** 在启动每轮任务前核对实际工作区、禁用网络以及排除 `TMPDIR` 和 `/tmp` 额外写入权限的设置。`workspaceWrite` 已包含当前工作区，[额外写入目录](https://developers.openai.com/codex/config-reference/) `writableRoots` 可以是空数组。缺少该字段、包含相对路径、目录无法核验或指向工作区以外时，返回 `SANDBOX_MISMATCH`。实际工作目录不匹配时返回 `WORKSPACE_MISMATCH`。
- **防递归与工具隔离**：受托 Codex 子进程注入 `CODEX_FOR_AGY_CHILD=1`，剥离父会话环境变量，启动参数强制禁用 `apps`、`plugins`、`hooks`、`multi_agent`、`multi_agent_v2`、`mcp_connection_sharing`，先通过 `config/read` 逐项禁用已有 `mcp_servers`，启动/续接会话后通过 `mcpServerStatus/list` 二次核对无外部工具暴露，并逐项校验实际生效的 `cwd`、`sandbox`、`approvalPolicy`、`approvalsReviewer`、`model` 和 `reasoningEffort`。
- **不代答交互请求**：Codex App Server 发出的权限提升、命令/文件人工审批或 MCP elicitation 交互请求，均在桥接层自动拒绝并中止当前轮次（返回 `PERMISSION_BLOCKED`）。
- **独立后台与 Windows 进程树保证**：MCP 前端断开只退出界面桥接，已登记的 worker（`detached: true`）继续执行直至结束；Windows 下通过独立的 Win32 Job Object 守护进程（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）与进程创建时间核验防止 PID 复用误判（按 ID 查询/等待采用异步非阻塞探测、5 秒同实例缓存与同 `(PID, 创建时间)` 合并，并在重试落盘退出凭据时固定首次确认退出时间），仅在确认整个进程树退出并写出 `.stopped` 凭据后才公开终态并释放目录互斥。系统重启或宿主机强杀后不承诺继续运行。
- **日志与凭据保护** 对错误消息和诊断字段中的 `Authorization: Bearer`、`Authorization: Basic`、常见密钥、令牌及带空格/转义/未闭合引号的凭据做幂等脱敏。查询旧任务时也会过滤错误消息，磁盘上的旧文件保持原样。诊断日志默认关闭，开启 `debug_log: true` 时单文件上限约 5 MiB（通过文件描述符核验普通文件、单硬链接与设备/inode 身份，达上限停写并保留 `rawLog.truncated`），仅记录时间戳、状态、阶段、进度计数与 `errorCode`。任务状态 JSON 与 Codex 自身会话历史仍可能包含项目内容。
- **不提供的功能**：HTTP/SSE 远程传输、自动创建工作区副本/回滚文件、自动重试/换模型/降级推理强度、运行中代用户回答交互审批（任务完成唤醒依赖 Antigravity 宿主对 `codex_wait` 的 `background: "always"` 后台任务支持）。

## 数据存放位置

所有运行时状态均保存在 `stateDir` 下的 `jobs-v1/` 中，绝不写入目标业务项目仓库：

- **默认位置**：Windows 为 `%LOCALAPPDATA%\codex-for-agy\state\jobs-v1\`，其他平台为 `~/.local/state/codex-for-agy/jobs-v1/`。
- **主要记录**：
  - `task_<uuid>.json`、`task_<uuid>.workspace`：任务元数据、终态结果与工作区绑定。
  - `task_<uuid>.collected`、`task_<uuid>.stopped`、`task_<uuid>.cancel`、`task_<uuid>.log`：领取标记、Windows 进程树退出凭据、取消请求与可选脱敏日志。
  - `task_<uuid>.pruning` 保存清理时核对身份所需的任务 ID、随机标识和工作区路径。其余文件清理完成后，服务最后移除这份凭据。
  - `task_<uuid>.recovered` 仅在进程退出且缺少完整终态时创建，按原任务身份和版本固定恢复结果。结束时间优先采用 Windows 退出凭据的写入时间，缺少凭据时采用首次确认退出的时间。原始任务正文保持不变。
  - `session-<sha256>.json`：按会话 ID 哈希索引的会话与工作区绑定记录。
- **自动清理策略** 每次提交通过工作区占用检查后，服务会清理超出最近 **100 条** 的已确认终态任务。若遇到文件占用，服务继续处理其他过期任务，下次提交时重新核验身份和退出状态，再完成上次中断的清理。运行中、未确认退出或身份不符的任务以及会话记录均保留。
- **旧版兼容** Windows 上若旧版只留下同一任务的一对独立 `.armed` 和 `.stopped` 文件，且两者的有效标识一致、没有启动或停止中的迹象，服务会保留并跳过这对文件。若旧版清理中断后仍有完整任务正文，只有能核对退出凭据的任务才参与正常历史清理。

## 常见问题

| 现象 / 错误码 | 原因与处理 |
| --- | --- |
| `CODEX_NOT_FOUND` | 本机未安装 Codex CLI，或找不到可执行入口；安装后确认 `codex --version`，或在配置中设 `codexPath` / 环境变量 `CODEX_FOR_AGY_CODEX_PATH` 为 `codex.exe` 或官方 `codex.js` 绝对路径 |
| `AUTH_REQUIRED` | 自检未找到所需认证，退出码为 `1`。按当前供应商要求完成认证后运行 `codex login status` 并重新自检 |
| `INVALID_CONFIG` | 检查配置文件 JSON 语法、多余未知字段，或检查 `stateDir`、`codexPath`、`CODEX_FOR_AGY_CONFIG` 是否为绝对路径；恢复默认值请删除字段而非填 `null` |
| `INVALID_WORKSPACE` | 工作区指向了磁盘根、用户主目录本身或系统目录；请改传具体项目子目录 |
| `WORKSPACE_BUSY` | 当前目录或其父子目录仍有活动或停止未确认的任务；先按返回的 `taskId`（或 `view: "tasks"`）查询并等待结束或取消 |
| `TURN_START_UNCONFIRMED` | 启动回执丢失且无法唯一确认本轮。检查原任务、会话和工作区，不要自动重新提交或续接 |
| `PROCESS_TERMINATION_UNCONFIRMED` | 尚未收到 Windows Job 进程树退出凭据（`.stopped`）；结果中的 `identityDiagnostic` 会附带经安全核验与脱敏的 `.job-error` 摘要（如有），请继续用原 `task_id` 查询或等待，勿手工杀 PID 或强删锁文件 |
| `INTERRUPT_UNCONFIRMED` | 中断请求已发出但尚未收到可信终态，请按原 `task_id` 继续查询直至进程树退出 |
| `STATE_UNAVAILABLE` | 任务状态读写失败，检查本机状态目录权限与硬链接支持；如已有 `taskId`，查询入口会返回 `failureStage: "QUERY"` 与 `managedProcess: "UNKNOWN"`，请按原 ID 复查，勿盲目重复提交 |
| `STATE_HARDLINK_UNAVAILABLE` / `STATE_DIR_UNAVAILABLE` | 状态目录位于不支持原子硬链接的盘符、网络共享（Windows UNC）、或路径为符号链接/无写入权限；将 `stateDir` 指向本机 NTFS 等可写文件系统 |
| `POWERSHELL_CONSTRAINED` / `POWERSHELL_UNAVAILABLE` | Windows PowerShell 受 AppLocker/WDAC 策略限制未运行在 `FullLanguage` 模式，导致无法启动 Job 进程树监护，需由管理员调整策略 |
| `TASK_RECORD_INVALID` / `WORKSPACE_RECORD_INVALID` | 目录登记损坏或缺失时，服务按完整任务记录检查占用，保留原件。仅剩一份损坏的孤立登记时跳过该记录。若仍有任务痕迹且无法核验所属目录，服务暂停新提交，请按报错中的任务 ID 核对文件 |
| `TOOLS_NOT_ISOLATED` / `READONLY_GUARD_UNAVAILABLE` / `SANDBOX_MISMATCH` / `APPROVAL_MISMATCH` | Codex 实际线程的插件/MCP 隔离、只读/可写沙箱或审批策略与预期不一致；请保留原任务，核对本机 Codex CLI 版本与组织策略，勿试图绕过沙箱重试 |
| `MODEL_UNAVAILABLE` / `EFFORT_UNAVAILABLE` / `MODEL_MISMATCH` / `EFFORT_MISMATCH` | 指定的模型或推理强度不被当前 Codex 账户支持，先调用 `codex_status({"view":"models"})` 核对可用值 |
| `PERMISSION_BLOCKED` | Codex 在运行中触发了越权操作或交互式审批弹窗，桥接层已拒绝并中止本轮；查看 `partialResponse` 与工作区现状后缩小或调整授权范围重新提交 |
| `CLI_QUOTA_EXHAUSTED` / `RATE_LIMITED` | 前者表示账户额度明确耗尽，暂停并保留 `conversationId` 由用户决定是否由 agy 接手；后者为临时限流（与单次 429 一样不代表额度用完） |
| `CONVERSATION_UNKNOWN` / `CONVERSATION_WORKSPACE_MISMATCH` | 只允许续接本服务在同一工作区登记过的会话；核对原 `conversationId` 与 `workspace_dir` |
| `TASK_NOT_FOUND` | `task_id` 格式无效，或该已完成任务已超出最近 100 条历史保留上限被清理 |
| `--doctor` 同时出现 `authenticated: true` 和 `accountReadError` | `getAuthStatus` 已确认本地认证方式，但 App Server `account/read` 路由暂时报错；不代表已成功读取账户详情或额度 |
| 客户端看不到插件工具或提示重名 | 检查是否同时在全局和项目 `.agents/plugins/` 安装了两份，或确认项目处于可信模式、Node.js 已加入图形端 `PATH` |

## 更新与卸载

1. 升级前确认所有正在运行的任务已结束或取消。
2. 从新版本 ZIP 解压目录执行一键升级（或先卸载后从新目录重装）：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Upgrade
   ```

   手动方式：

   ```powershell
   agy plugin uninstall codex-for-agy
   agy plugin install (Get-Location).Path
   ```

3. 配置文件与状态目录均保存在插件安装目录外，**升级与卸载均不会清理任务记录、会话和个人配置**，重装后可继续查询旧任务或续接会话。若需彻底清理数据，可手工删除 `%LOCALAPPDATA%\codex-for-agy\`（或 POSIX 对应的配置/状态目录）。

## 参考与许可

参考 [agy-for-codex](https://github.com/2061863797/agy-for-codex)、[OpenAI 官方跨代理插件](https://github.com/openai/codex-plugin-cc)、[Codex App Server 协议](https://learn.chatgpt.com/docs/app-server)和 [Antigravity 插件规范](https://antigravity.google/docs/build-plugins/)。

本项目采用 [MIT](LICENSE) 许可，第三方依赖声明见 [NOTICE](NOTICE)。
