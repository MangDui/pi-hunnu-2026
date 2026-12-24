# Chat 功能接手说明

仓库：`F:\开源作业\pi-hunnu-2026`。2026-12-13 交接时，当前分支为 `main`，HEAD 为 `74b4a41d0`，已包含组员的改动审阅和文件回退。**本地工作区含尚未提交的双端会话实现，以及其他人的改动。** 请继续在同一工作区开发，先检查 `git status --short --branch`，逐项保留。不要用远程分支覆盖本地文件。根目录旧版 [web-command-handoff.md](../web-command-handoff.md) 描述的是早期阶段，当前行为以本说明和代码为准。

## 已经实现的行为

- 从原版 Pi CLI 输入 `/web`，按需启动本机 p2。首次导入当前分支的聊天、已保存的回复和有结果的工具调用，浏览器登录后直达对应会话。
- 绑定后，原 CLI 和 p2 网页发送的普通文字都由同一个 p2 主对话处理。原 CLI 通过会话记录显示新消息、Pi 回复和已提交的工具结果。网页关闭后，CLI 仍可提交文字。再次执行 `/web` 会打开已有绑定；其他 CLI 会话在同一 p2 侧栏各有独立条目。
- 升级前只留在 CLI 的历史，在再次打开 `/web` 或绑定后发送下一条文字时补传。同步和补传不会重跑旧工具；遇到网页正在生成，补传会提示稍后重试。
- 原 CLI 是 `packages/coding-agent/dist/cli.js`，和 p2 自带的 TUI 是两个入口。当前共享范围是已绑定的 p2 主对话和 CLI 普通文字输入。图片从网页发送，CLI 按已提交记录更新，尚无逐字流式显示。

## 接下来要确认的 Chat 功能

网页输入框旁已经有 **Chat** 模式。它是 p2 内置的人与人聊天：普通消息写入记录，提及 `@pi`（或会话设置的名字）才唤醒模型。先确认用户下一步要的是这个模式的双端对齐，还是这个按钮之外的新功能；当前对话未给出新功能的验收标准。

如果目标是 **Chat 模式双端一致**，先复现这个差异：在网页开启 Chat 模式，分别从网页和绑定后的原 CLI 发一条普通文字。网页通过 `Chat.send` 和发送路由处理 Chat 模式，而当前 CLI 的桥接 worker 直接调用 `Conversation.submit`。这条路径可能跳过 Chat 模式的路由，使 CLI 普通文字触发模型。应优先复用 p2 已有的发送语义，然后验证：

1. Chat 模式关闭时，从 CLI 和网页交替发送，两端显示在同一会话内，每次发送只处理一次。
2. Chat 模式开启时，两端普通消息都只显示。由任何一端发送有效的 `@pi` 提及后，Pi 收到已有上下文并回复一次，两端均可看见。
3. 同时打开 CLI A、B，分别交接到同一网站的 A、B 会话。模式设置、消息和回复不串线。重复 `/web`、CLI `/reload`、断线重连后复用原绑定。

## 代码和验证入口

| 位置 | 用途 |
| --- | --- |
| [open-p2-web.ts](../.pi/extensions/open-p2-web.ts) | 原 CLI 的 `/web`、本地绑定、输入转发、终端记录显示 |
| [cli-handoff/server.ts](../apps/p2/plugins/cli-handoff/server.ts) 和 [worker.ts](../apps/p2/plugins/cli-handoff/worker.ts) | 本机认证后的导入、补传、发送与记录接口。协议检查为 `HEAD /cli-handoff`，要求 `X-P2-CLI-Protocol: 2` |
| [chat/worker.ts](../apps/p2/plugins/chat/worker.ts) 和 [chat-mode/worker.ts](../apps/p2/plugins/chat-mode/worker.ts) | p2 网页的消息处理、Chat 模式的开关、发送路由和提及 |
| [CLI 回归测试](../packages/coding-agent/test/suite/open-p2-web.test.ts)、[p2 集成测试](../apps/p2/test/p2/cli-handoff.test.ts)、[Chat 模式测试](../apps/p2/test/p2/chat-mode.test.ts) | 使用假模型验证，不消耗模型额度 |

启动原版 CLI 时，从仓库根目录执行 `node .\packages\coding-agent\dist\cli.js`。信任仓库后，在目标对话输入 `/reload`、`/web`。如果仍有旧版 p2 后台占用 8788，等任务结束后停掉旧进程，再用 `/web` 自动启动。

截至交接前，针对双端会话的 CLI 测试、Edge 集成测试和 p2 检查均通过。根仓库 `npm run check` 仍被既有的 `packages/ai/test` 模型目录类型不匹配阻塞。这些结果是本地历史验证，接手后按修改范围重跑。改 p2 代码前读 [插件规范](../apps/p2/docs/plugin-practices.md)，改界面时另读 [p2 UI 指南](../.pi/skills/p2-ui.md)。遵守 [AGENTS.md](../AGENTS.md) 的检查和提交规则。

## 发给下一轮开发会话

> 请在同一个本地仓库 `F:\开源作业\pi-hunnu-2026` 接着开发 Chat 功能。先读 `AGENTS.md` 和 `docs/chat-feature-handoff.md`，用 `git status --short --branch` 对照当前工作区，保留未提交的双端会话和组员改动。原版 Pi CLI 的 `/web` 已能打开并绑定原 p2 会话，两端共用历史，多个会话在同一网站独立显示。先核对网页输入框旁现有的 Chat 模式及其 `@pi` 行为，并确认我这次要改的具体行为。如果目标是让 Chat 模式在 CLI 和网页一致，优先复用现有 p2 消息路由，验证普通消息只显示、提及才触发一次模型，以及两会话隔离和切换后历史连续。用假模型验证，不改动已有记录审阅和回退功能，不经要求不提交。
