# Codex for agy 插件 1.0.0

本插件适用于 **Antigravity CLI 与桌面应用**（**暂不兼容 Antigravity 独立 IDE**），将指定任务安全委派给本机 Codex CLI 执行。解压 ZIP 即可安装，包内已自带服务代码与全部生产依赖，无需保留源码仓库或执行 `npm install`。

- **4 个内置工具**：`codex_ask`（只读分析/复核）、`codex_code`（工作区授权编码）、`codex_status`（进度、结果、模型、额度与找回任务）、`codex_cancel_task`（取消并核验终态）。
- **协作资产**：`/codex` 技能（`skills/codex/SKILL.md`）与 `codex-delegation.md` 常驻规则，约定授权边界、分工、找回、续接和验收规范。
- **详细参数与排错参考**：完整工具协议、JSON 示例与错误码说明见随包附带的 [USAGE.md](USAGE.md)。

> 全局安装与项目级安装（`.agents/plugins/codex-for-agy/`）请二选一，避免重复加载导致工具冲突。

## 安装前准备

1. 安装 **Node.js 20 或更高版本**，确认 `node --version` 正常输出，且图形客户端启动时也能从 `PATH` 找到 `node.exe`。
2. 安装并登录 **Codex CLI**，确认 `codex --version` 与 `codex login status` 正常。
3. 把 `codex-for-agy-plugin-1.0.0.zip` 解压到本地目录（确认目录内直接包含 `plugin.json`、`install.ps1` 与 `dist/`）。

## 一键安装（推荐）

进入解压后的插件根目录，在 PowerShell 中运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会自动校验 Node.js 版本、提示 `codex` 状态、执行 `agy plugin validate --strict --json`、安装插件并列出结果。

| 参数 | 作用 |
| --- | --- |
| `-Upgrade` | 若本机已安装旧版 `codex-for-agy`，先卸载再重新安装当前目录 |
| `-DryRun` | 只打印将要执行的 `agy` 命令，不做任何实际修改 |
| `-AgyPath` | 手动指定 `agy.exe` 路径（未传时依次查找 `AGY_PATH`、`PATH`、`%LOCALAPPDATA%\agy\bin\agy.exe`） |

## 手动安装

如果不运行 `install.ps1`，请在解压后的插件根目录执行以下两种方式之一：

- **全局安装**（默认目录 `%USERPROFILE%\.gemini\config\plugins\codex-for-agy\`）：

  ```powershell
  agy plugin validate --strict --json .
  agy plugin install (Get-Location).Path
  agy plugin list --json
  ```

- **单项目安装**：将整个解压目录复制到该项目的 `.agents/plugins/codex-for-agy/` 下（项目须为可信工作区，否则可执行组件不会加载）。

安装完成后打开一个新会话，确认 `/codex` 技能与 `codex` MCP 服务各出现一次。

## 自检与指定 Codex 路径

在解压根目录（或已安装的插件目录）运行自检（不会调用模型，也不会提前创建状态目录）：

```powershell
node dist/index.js --doctor
```

自检会一次性验证：
- **Codex**：可执行文件路径、版本及登录状态；
- **配置 (`config`)**：配置文件路径、是否存在、`defaultModel`、`defaultEffort`、`defaultAutoApprove`；
- **状态目录 (`stateDirCheck`)**：实测原子硬链接可用性（Windows 拒绝 UNC 网络路径）；
- **PowerShell (`powershell`)**：Windows 下核对是否运行在 `FullLanguage` 语言模式。

若图形客户端从 `PATH` 找不到 Codex CLI，可在配置文件中将 `codexPath` 设为 `codex.exe` 或官方 `codex.js` 的绝对路径，或设置环境变量 `CODEX_FOR_AGY_CODEX_PATH`。

## 模型和推理强度

**默认不设配置文件，新会话完全跟随本机 Codex 默认设置。** 插件会分别按以下优先级为 `model` 和 `effort` 取值（每项独立取第一个已设值）：

1. **本次对话/调用参数**：单次指定 `model` 或 `effort`；
2. **续接的旧会话**：`conversation_id` 上次登记的模型和推理强度；
3. **本机配置文件**：`defaultModel` 和 `defaultEffort`；
4. **本机 Codex 默认**：以上均未设时省略。

显式指定或配置了账户不支持的模型/推理强度时，任务会直接报错，不会静默替换或降级。**权限选项（只读与自动审批）每轮独立重算，不随会话继承。**

### 配置全局默认值

1. 先在新会话中让 agy 执行「查询 Codex 可用模型和推理强度」，核对账户支持的精确模型名与推理强度列表。
2. 在插件目录之外创建用户配置文件（升级插件不会覆盖）：
   - **Windows**：`%LOCALAPPDATA%\codex-for-agy\config.json`
   - **macOS / Linux**：`~/.config/codex-for-agy/config.json`

   参考随包提供的 `config.example.json`，只需填入想覆盖的字段（不要填写未知字段）：

   ```json
   {
     "defaultModel": "gpt-5-codex",
     "defaultEffort": "high",
     "defaultAutoApprove": true
   }
   ```

3. 运行 `node dist/index.js --doctor` 核对 `data.config` 中的 `exists`、`defaultModel`、`defaultEffort` 是否符合预期，然后新开会话生效。要恢复“跟随本机 Codex”，删去对应字段即可（避免写成 `null`）。

## 第一次使用

在对话中明确指定由 Codex 执行任务，例如：

> 让 Codex 只读查看当前工作区的 README，引用第一行作为依据。

- **只读任务（`codex_ask`）**：强制只读沙箱，禁止写入文件、禁用网络，并在可用 Git 仓库内对比任务前后的文件快照。
- **编码任务（`codex_code`）**：限定在目标工作区写入沙箱，默认采用 Codex 原生自动审批（可通过参数 `"auto_approve": false` 或配置 `"defaultAutoApprove": false` 遵守本机审批策略，插件不会代答人工交互确认）。
- **工作区安全限制**：禁止对磁盘根目录、用户主目录本身（子目录可用）以及 Windows/POSIX 系统目录执行任务。
- **结果验收**：无论成功、失败、取消还是超时，都可能保留工作区文件状态；差异检查与运行测试始终由 agy 负责验收。

## 等待超时与断线找回

- 默认同步等待 45 秒；若客户端单次工具调用超时较短，可在调用时传入小于上限的 `timeout_minutes`（未知时用 `1`），或传 `async_mode: true` 直接转后台执行。超时仅返回 `RUNNING` 与 `taskId`，后台任务不会停止（仅 `execution_timeout_minutes` 会限制任务总执行时长）。
- 收到 `RUNNING` 后，使用原 `taskId` 调用 `codex_status` 传 `wait_for: "terminal"`、`wait_ms: 50000`、`view: "summary"` 等待结束，看到终态后再用 `view: "full"` 领取完整结果。
- 断线重连或丢了首次返回的 `taskId` 时，调用 `codex_status` 传 `view: "tasks"` 和原 `workspace_dir` 找回活动及未领取结果；不要直接重复提交。
- 任务状态和会话记录保存在插件目录之外（已完成且确认退出的任务自动保留最近 **100** 条；运行中、未确认退出与损坏记录不会清理），升级或重装插件均不会丢失。

## 升级

1. 先等待运行中的任务结束，或用 `codex_cancel_task` 取消。
2. 从新版解压目录运行一键升级：

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Upgrade
   ```

   （若使用手工安装，先运行 `agy plugin uninstall codex-for-agy` 再在新目录运行 `agy plugin install (Get-Location).Path`；项目级安装直接覆盖 `.agents/plugins/codex-for-agy/`。）
3. 打开新会话，确认工具与自检结果正常。

## 卸载

1. 确认所有委派任务已停止（卸载或禁用插件不会自动终止已接单的后台进程）。
2. 全局 CLI 安装的版本执行：

   ```powershell
   agy plugin uninstall codex-for-agy
   ```

   （项目级安装直接删除 `.agents/plugins/codex-for-agy/` 即可。）
3. 安装目录之外的配置文件与历史状态目录默认保留；不再需要时可自行删除 `%LOCALAPPDATA%\codex-for-agy\`（或 POSIX 对应目录）。

## 安装包结构

```text
plugin.json             Antigravity 插件清单
mcp_config.json         内置本地 stdio MCP 服务配置
install.ps1             Windows 一键校验、安装与升级脚本
README.md               插件安装与日常使用说明（本文件）
USAGE.md                完整参考文档（参数、示例、边界与错误码）
config.example.json     用户配置示例
LICENSE / NOTICE        MIT 许可与第三方依赖声明
assets/                 插件图标资源
skills/codex/           /codex 协作技能（SKILL.md）
rules/                  授权与防回调规则（codex-delegation.md）
dist/                   编译后的 MCP 服务与后台 worker 运行时
node_modules/           打包随附的生产运行依赖
```
