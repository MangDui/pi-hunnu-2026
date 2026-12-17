# Pi Agent 任务 2–4｜文件改动审阅与恢复

当 Pi 一次修改多个文件时，用户需要知道哪些内容发生了变化、怎样只撤销一个文件，以及怎样回到某条回复完成时的状态。这三个操作都可以在终端和 P2 Web 端完成，无需事先提交 Git。

## 功能与入口

| 任务 | 终端 | Web | 目标 |
| --- | --- | --- | --- |
| 2 · 审阅本次改动 | `/turn-changes` | 回复下方的「本次改动」卡片 | 展开文件查看新增、修改、删除和逐行差异 |
| 3 · 单文件回退 | 在改动审阅中选中文件并回退 | 展开文件后点击「回退此文件」 | 还原该文件在本轮开始前的状态，保留其他文件 |
| 4 · 按回复恢复 | `/restore-files` | 在目标回复下点击「恢复文件到此处」 | 恢复到该回复结束时，可选择指定文件、此后任务修改的文件或全部受管理文件 |

**选择目标时要看时间点。** 如果第三轮开始前曾手动回退过文件，第三轮开始时的内容可能与第二轮结束时不同。要准确恢复第二轮的结果，请从第二轮回复进入任务 4。

## 验收准备

1. 从 GitHub 的 `lsx` 分支获取本次代码。首次运行请按 [P2 启动说明](../apps/p2/README.md)安装依赖和准备模型数据。进入 `apps/p2` 运行 `npm start`，打开终端提示的地址，以所有者身份登录并选择可用模型。
2. 新建一个专用的空文件夹，再新建本地 Web 会话，将工作目录选为该文件夹。每轮都在同一会话发送，等 Pi 完成、回复下方出现改动卡片后再继续。
3. 在资源管理器中打开测试文件夹，或另开一个 PowerShell 窗口并进入该目录。验收时以磁盘读到的内容为准，聊天回复和历史差异会保留当时的版本。

## 任务 2 · 查看本轮改动

1. 第一轮发送「在当前目录创建三个 UTF-8 文本文件。web-a.txt 写入 Version 1，obsolete.txt 写入 remove me，a.txt 写入 unchanged。不要改其他文件。」预期卡片显示这三个文件均为「新增」。
2. 第二轮发送「把 web-a.txt 改成 Version 2，删除 obsolete.txt，新增 web-b.txt 并写入 Baseline。保留 a.txt。」预期本轮卡片只列出三个改动，分别是修改 `web-a.txt`、删除 `obsolete.txt`、新增 `web-b.txt`。
3. 展开 `web-a.txt`，应看到删除 `Version 1`、新增 `Version 2`。展开另外两个文件，核对删除的 `remove me` 和新增的 `Baseline`。保留第二轮回复，任务 4 会用到它的快照。

**通过标准**：本轮文件清单、变更类型、展开后的差异与实际操作一致，未改动的 `a.txt` 不出现在第二轮改动卡片里。

## 任务 3 · 只回退一个文件

1. 第三轮发送「把 web-a.txt 改成 Version 3，把 web-b.txt 改成 Later，保留 a.txt。」确认两个文件都出现在本轮卡片里。
2. 展开第三轮的 `web-a.txt`，点击「回退此文件」。预览应显示当前为 `Version 3`，目标为 `Version 2`。点击「取消」，读盘确认两个文件仍是 `Version 3` 和 `Later`。
3. 重新预览并点击「确认恢复」。核对成功提示，再读盘。预期 `web-a.txt` 为 `Version 2`，`web-b.txt` 仍是 `Later`。

**通过标准**：预览和取消均不会写入文件，确认后仅回退选中的文件。

## 任务 4 · 恢复到第二轮回复

1. 第四轮发送「只把 web-a.txt 改成 Version 4。」回到**第二轮回复**下，点击「恢复文件到此处」→「指定文件」。预期有差异的文件排在前面，`a.txt` 显示「已一致」。
2. 只勾选 `a.txt` 并预览。预期预计恢复 0 个文件，确认按钮置灰。然后取消勾选 `a.txt`，改选 `web-a.txt`。旧预览应消失。
3. 点击「预览所选文件」。应看到 `web-a.txt` 的当前版本为 `Version 4`，目标为 `Version 2`。确认前读盘仍为 `Version 4`。点击「确认恢复」，预期结果如下。

| 核对项 | 恢复后的预期结果 |
| --- | --- |
| `web-a.txt` | `Version 2` |
| `web-b.txt` | `Later` |
| `a.txt` | `unchanged` |
| 第四轮聊天和历史差异 | 仍保留 `Version 4` |

4. 同样在第二轮回复下点击「此后任务修改的文件」。预览应只剩 `web-b.txt` 需要从 `Later` 恢复到 `Baseline`。确认后核对磁盘。
5. 再发一轮「删除 web-b.txt，新增 extra.txt 并写入 extra。」仍在第二轮回复下点击「全部受管理文件」。预览应列出重建 `web-b.txt` 和删除 `extra.txt`。确认后，`web-b.txt` 应为 `Baseline`，`extra.txt` 应不存在，已有且一致的文件应保留。

**通过标准**：三种恢复范围的预览与结果对应，指定文件时保留未选文件，全部恢复可重建和删除文件。

### 在 PowerShell 核对结果

在测试文件夹执行。上述流程全部完成后，前三个命令应分别输出 `Version 2`、`Baseline` 和 `unchanged`，后两个命令都应返回 `False`。

```powershell
Get-Content -LiteralPath .\web-a.txt
Get-Content -LiteralPath .\web-b.txt
Get-Content -LiteralPath .\a.txt
Test-Path -LiteralPath .\obsolete.txt
Test-Path -LiteralPath .\extra.txt
```

### 终端复测

在另一个空目录中，用本分支的源码版 Pi 重做相同的文件操作。每轮完成后输入 `/turn-changes` 查看列表，选中文件进入差异预览。按 Esc 退出差异预览，选择「回退此文件」验证任务 3。输入 `/restore-files`，选择第二轮对应的目标回复和恢复范围，验证任务 4。终端的指定文件模式一次选择一个文件。以相同的磁盘内容作为通过标准。

## 范围与保护

- 当前支持本地文本文件，单文件上限 10 MiB。忽略规则、二进制文件、链接和容量限制可能导致部分文件未纳入快照。请留意卡片中的跳过提示。
- 可跟踪工具明确指向的部分工作目录外文件。外部文件需单独选择，批量恢复只作用于项目内受管理的文件。
- 预览列出可能的覆盖、删除和重建。变更摘要最多展示 20 个文件，每个版本取前 240 个字符。长文件可展开查看差异，超长差异可能截断。
- 恢复计划有效期为两分钟。无变化或存在冲突时无法确认。确认时服务端重新校验文件和分支，写入后核对目标内容。聊天记录不随文件恢复而改写。
- 终端和 Web 各自保存本地快照。请在产生快照的会话中验收。快照、聊天内容、凭据和测试目录均不属于项目交付物。

## 实现与联调

核心逻辑位于 `packages/coding-agent/src/extensions/turn-changes/`，Web 接口和组件位于 `apps/p2/plugins/turn-changes/`。组员可查阅[任务 2 接口清单](./Pi-Agent任务2接口设置与联调清单.md)和[任务 3、4 接口清单](./Pi-Agent任务3-4接口设置与联调清单.md)。

从仓库根目录运行以下定向测试。浏览器测试需要将环境变量 `CHROMIUM_BIN` 指向本机 Chrome 或 Chromium 可执行文件，否则可能跳过。

```powershell
Push-Location packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/suite/turn-changes.test.ts test/suite/restore-files.test.ts
Pop-Location
Push-Location apps/p2
node --import ./src/source.ts --test test/p2/turn-changes.test.ts test/p2/ui-composer-render.test.ts
Pop-Location
```
