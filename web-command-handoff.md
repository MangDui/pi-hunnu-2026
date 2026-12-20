# /web 功能开发交接

## 目标与范围

在课程仓库的**原版 Pi CLI**聊天框输入 `/web`，用默认浏览器打开本机 p2 网页。用户此前明确说自己用的是 `node .\packages\coding-agent\dist\cli.js`，所以首版按原版 CLI 的外置扩展开发，不改 Pi 核心或 `dist`。

原版 CLI 和 p2 使用各自的会话存储。**首版只验证从 CLI 打开 p2，不能宣称自动打开原版 CLI 的同一条会话。** 如果课程交付必须从终端直接在网页继续同一条历史，优先把入口改为 **p2 TUI → p2 网页**。两边共用 p2 服务的会话，不需要转换历史。若原版 CLI 入口也必须保留，再按第 2 阶段做显式交接。

## 当前基线

- 仓库 `F:\开源作业\pi-hunnu-2026`
- 检查时的 HEAD 为 `c3cc91632d0a1950fb122605b190233f2aa0006e`，分支 `main`。接手后先重新执行 `git status --short --branch` 和 `git rev-parse HEAD`。
- 检查时已有 `packages/agent/src/agent-loop.ts` 的未提交改动，以及未跟踪的 `handoff.txt` 和 `practice4.txt`。这些是其他工作，请保留。
- 本机 p2 默认地址是 `http://127.0.0.1:8788`。原版 CLI 扩展通过 `-e` 可以直接试用。

## 第 1 阶段：原版 CLI 打开本机 p2 网页

**现实使用困难**：用户在原版 Pi 的终端里工作，想切换到浏览器时，要记住 p2 地址、手动打开。也容易把这两个客户端的会话当成同一份历史。

**预要实现的功能**：在项目的 `.pi/extensions/` 新增一个独立 TypeScript 扩展，建议文件名 `open-p2-web.ts`。用 `pi.registerCommand()` 注册无参数的 `/web`。在 Windows 上通过系统默认浏览器打开固定本机地址。命令执行前对 `/health` 做一次短时检查，服务不可达时提示启动方式。打开失败时显示可复制的地址。

正常打开只表示 p2 网页已被调用，浏览器如需登录，使用它现有的登录流程。这个命令不需要请求模型，也无需读取、上传或发送原会话内容。

**实现入口**

- [Pi 扩展文档](packages/coding-agent/docs/extensions.md)的 `pi.registerCommand()`、`pi.exec()` 和扩展发现章节。
- [.pi/extensions/redraws.ts](.pi/extensions/redraws.ts) 有现成的项目级斜杠命令例子。
- [p2 启动说明](apps/p2/README.md#run)包含默认端口和登录方法。
- 使用固定地址与参数化进程调用，避免把聊天输入拼成系统命令。第一版只实现这台机器的 Windows 路径，不引入 npm 依赖。
- 先用 `-e` 试用，或信任仓库后通过 `/reload` 加载项目扩展。测试时选一种加载方式，避免同一个扩展被加载两次。

### 验收流程

1. **正常**：在 p2 服务运行时，从原版 Pi 输入 `/web`。默认浏览器打开 `http://127.0.0.1:8788`，已登录时可直接使用网页，CLI 当前对话仍可继续。
2. **特殊情况**：p2 本机服务未启动时，命令及时给出明确提示和启动位置。浏览器启动失败时，显示可以手动打开的地址。可以用独立测试环境验证，无需停止其他人的服务。
3. **回归**：普通消息和原有斜杠命令仍正常。执行 `/web` 不触发模型请求，不新建会话，也不导出原有会话内容。

### Windows 启动

第一个 PowerShell 启动服务，保持窗口运行：

```powershell
Set-Location "F:\开源作业\pi-hunnu-2026\apps\p2"
npm start
```

从仓库根目录试用新扩展，文件实现后再运行：

```powershell
Set-Location "F:\开源作业\pi-hunnu-2026"
node .\packages\coding-agent\dist\cli.js -e .\.pi\extensions\open-p2-web.ts
```

## 第 2 阶段：有明确需求时再做会话衔接

| 用户想要的效果 | 对应实现与验证 |
| --- | --- |
| **原版 CLI → 新的 p2 会话，接着做当前任务** | 从原版 CLI 生成可编辑的本地交接草稿，包含任务目标、已确认的要求、剩余事项和工作目录。由用户预览后，复制到 p2 的新会话，或者在确认 p2 有合适的传递接口后再做一键带入。用模拟任务验证新会话能看到草稿，取消时无数据发送。 |
| **p2 TUI → 网页，接着同一条对话聊** | 在 p2 TUI 注册 `/web`，从当前会话获取 ID，复用 [p2 启动器 `openUrl`](apps/p2/src/hosts/tui-actions.ts) 打开同源 `/s/<会话ID>`。第一版只承诺打开主对话，用两个同名会话验证跳转按 ID 而不是按标题。浏览器仍使用自己的登录状态。 |
| **原版 CLI → 网页，完整保留原有聊天和工具记录** | 需要单独验证跨系统的会话导入或共享机制。原版的 `/export` 会导出 HTML 或 JSONL，不能据此认定 p2 可以继续原会话。先用脱敏样本调研，确认用户要求后再设计迁移。 |

## 交给另一个开发会话

打开一个新的 Codex 会话，选同一个本地仓库作为工作区，附上本文件，或直接粘贴下面的话：

> 请先完整阅读仓库根目录的 `web-command-handoff.md` 和 `AGENTS.md`，再实现交接文档的第 1 阶段。入口是原版 Pi CLI 的外置 `/web` 扩展，只打开本机 p2 网页。请保留已有工作区改动，按文档的三条验收条件验证。如果实际代码已有等价入口，先报告发现再调整方案。第 2 阶段先留作后续范围，不要在本次实现。

开始前检查 Git 状态。写完扩展后按仓库要求运行 `npm run check`，并验收三种场景。若要用 tmux 测试 Pi 交互模式，先读取 [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md)。如果后续改 p2 插件或网页，先读 [p2 插件规范](apps/p2/docs/plugin-practices.md) 和适用的 [p2 UI 指南](.pi/skills/p2-ui.md)，有 p2 代码变更时还要在 `apps/p2` 运行 `npm run check`。未经要求不要提交。
