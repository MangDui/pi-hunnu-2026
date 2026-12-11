# Pi Agent 任务 2 · 本次任务改动审阅接口与联调清单

适用于当前小组源码中的 v1 实现。任务 2 负责采集、只读查询与展示。优先请任务 1 确认执行端和回复映射，任务 7 确认权限，任务 8 确认写文件时机。任务 5 如立项，可复用摘要。

## 1. 先确定谁执行任务

| 场景 | 负责采集的入口 | 记录定位方式 |
| --- | --- | --- |
| 终端本地执行 | `packages/coding-agent/src/extensions/turn-changes/index.ts` | `cli:<sessionId>` + 最终 assistant 消息的字符串 ID |
| 官方 p2 本地执行 | `apps/p2/plugins/turn-changes/worker.ts` | `p2:<session>:<conversation>` + `String(summary.answer)` |
| 任务 1 用 Web 操作 CLI | 待任务 1 接线，复用 CLI 已经保存的记录 | Web 回复映射到原 CLI 会话和最终消息 ID，再从原执行端查询 |

**同一请求只采集一次。** 当前两个入口使用同一套比较逻辑，分别存储。两端独立执行同一条提示会产生不同的 taskId。仓库当前没有把 CLI 的记录同步给 p2 的 `/web` 桥接。以下接口均为本地 TypeScript 或 p2 Chord 契约，未新增 HTTP 路由。

## 2. 任务 1 负责人需要同步的内容

- [ ] 明确 `/web` 后谁运行模型和工具。若 p2 原生执行，直接复用下面的组件和契约。若 CLI 执行，需由任务 1 在已认证的会话通道提供查询转发。
- [ ] 保存 Web 的 session、conversation、entry 到执行端会话与最终回复 ID 的映射。禁止把 CLI 字符串 ID 强转为数字，禁止用聊天文字或消息位置匹配。
- [ ] 在审阅记录落盘后通知对应回复刷新。断线重连按回复重查，不能仅依靠最后一次通知。CLI 暂无独立的跨端推送事件，若需此能力请共同增加。
- [ ] 同一工作区的写任务排队。外部编辑器、并发代理和后台脚本在采集窗口中的写入也可能计入净变化，任务 2 无法证明修改者身份。
- [ ] 合并聊天页时保留 `apps/p2/src/web/Chat.tsx` 的 `AnswerFooter` 以及 `apps/p2/plugins/chat/web.tsx` 的 Provider。使用 `Review({session, conversation, entry})`，只在 owner 的非流式回答下展示。

### CLI 调用时序

`before_agent_start` 建立基线 → 多次 `turn_end` 更新候选消息 ID → `agent_settled` 保存最终记录。需要信任项目并启用会话持久化。当前分支最近一次助手回复可通过 `/turn-changes` 查询。选中文件查看统一差异，退出预览回列表，编辑预览不写回。命令本身不提交模型请求。

### p2 调用时序与接口

`beforeRequest` 按 conversation 和 run.first 复用基线，`afterRun` 以 summary.answer 结算。仅支持本机有最终回答的运行，失败、中止或远程环境不保证有记录。

契约文件为 `apps/p2/plugins/turn-changes/contract.ts`，对象 `TurnChanges`，注册名 `p2.turn-changes`，版本 1，地址 `sessionHost`，参数 `{ session: string, conversation: number }`，权限变体 `owner`。conversation 使用整数，entry 取该会话内最终回答的数字 ID。

| 成员 | 参数 | 结果与处理 |
| --- | --- | --- |
| `last` | 只读信号 | 初始为空串，保存后为 `<conversation>:<entry>`。只用于刷新 |
| `list` | `{entry: number}` | `{available: boolean, taskId: string, checkpointId: string, savedAt: number, restoredAt: number, skipped: number, files: Change[]}` |
| `diff` | `{entry: number, fileId: string}` | `{patch: string}`，按需读取，未知编号或快照损坏会拒绝请求 |

```ts
// 在 p2 React 组件中取得代理。异步调用前需检查 server 已就绪。
const server = useObject(TurnChanges, { session, conversation }, { variant: "owner" });
// 以下放在异步加载函数内
if (!server) return;
const review = await server.list({ entry }, BACKGROUND_CONTEXT);
const file = review.files[0];
if (review.available && file) {
  const result = await server.diff({ entry, fileId: file.fileId }, BACKGROUND_CONTEXT);
  console.log(result.patch.length); // 只记录长度，避免输出源码
}
```

`available=false` 表示无记录，taskId 为空串。此时不能推断没有改动。`available=true` 且 files 为空才表示受支持范围内无净变化。skipped 是跳过的路径数，不包括按规则排除的文件。

## 3. 共享服务与字段

`packages/coding-agent/src/extensions/turn-changes/history.ts` 导出 `TurnHistory`，p2 Worker 从 `@p2/app/v1/worker` 导入。仅供执行端使用。

| 调用 | 返回与用途 |
| --- | --- |
| `new TurnHistory(dataDir, sessionKey)` | dataDir 由执行端决定，客户端不可指定磁盘目录 |
| `await new RestoreService(history).start(cwd, summary)` | 获取工作区锁并检查未完成事务，返回含 root、before、taskId 的内存基线，必须早于首次写入。正常交给 history.finish 释放锁，如取消且不定稿则调用 await run.release() |
| `await run.trackTool(name, input)` | CLI 的 tool_call 和 p2 的 ToolTask.beforeTool 在执行前调用，保存外部目标首次被识别时的版本。run 来自 start |
| `await history.finish(run, endEntryId, outcome)` | 保存后返回 Review。CLI 使用 completed、aborted 或 failed，p2 当前使用 completed |
| `await history.load(endEntryId)` | 返回 StoredReview 或 undefined。重启后仍需相同数据目录和会话键 |
| `await history.diff(endEntryId, fileId)` | 返回统一差异字符串，读取已保存的版本，后续工作区改动不会改变该结果 |

```ts
type Change = {
  fileId: string; // path 的 SHA-256，必须与会话及回复一起传
  path: string;   // 项目内用相对路径，外部用绝对路径，统一使用 / 分隔
  kind: "added" | "modified" | "deleted";
  additions: number;
  deletions: number;
  truncated: boolean; // true 时统计超限，不把零当成准确行数
};
```

Review 包含 version、sessionKey、workspaceId、taskId、endEntryId、outcome、files、skipped。workspaceId 来自真实根路径的哈希，taskId 为本次运行的 UUID。共享服务的 skipped 为路径数组，Web 仅返回数量。StoredReview 额外包含 before 和 after，各自的 files 为路径到内容哈希的映射。新增文件没有旧版本，删除文件没有新版本，空文本仍有哈希。Web 的 kind 在协议中为字符串，请按以上三种值处理。

## 4. 其他负责人对接事项

| 负责人 | 需要同步 | 联调通过条件 |
| --- | --- | --- |
| 任务 3 · 单文件回退 | 复用指定回复的 before、after 和 fileId，增加受控的版本读取、当前哈希冲突检查与写入确认 | 只还原选中文件，后续人工修改受到保护 |
| 任务 4 · 历史恢复 | 新回复保存受管理文件完整 after 清单和 checkpointId，before 仅包含变化前的文件 | 旧版缺少 checkpointId 的记录不开放历史恢复 |
| 任务 5 · 交接单，待定 | 由有权的执行端提取 taskId、相对路径、类型、增删行数和统计超限标志 | 默认不导出 patch、内容哈希、绝对目录或凭据 |
| 任务 7 · 小组聊天 | 当前 owner 才能读取。需要共享时共同定义成员身份、会话授权与文件可见范围，服务端校验 | 非 owner 不能通过直接调用 list 或 diff 读取文件内容 |
| 任务 8 · Skill | 在基线建立后开始写入，全部写入结束后再结束运行。独立安装命令如绕开模型生命周期，需另约采集入口 | 同一文件只显示一条。外部脚本的隐式写入不保证捕获 |

任务 3、4 已接入，详见[任务 3、4 接口设置与联调清单](./Pi-Agent任务3-4接口设置与联调清单.md)。任务 5 的导出和任务 7 的成员授权扩展仍由对应负责人接入。

## 5. 范围与数据保存

### 跨目录审阅

- 工作目录内继续比较任务前后的版本。外部文件以首次可识别的工具调用前为基线，最终回复时重读，按净变化展示。只读取指定目标及相关忽略规则，无需切换目录。任务前未保存的历史无法补录。
- 支持 write、edit 的绝对路径和跨目录相对路径，以及明确写出文件名的常见 Bash 和 PowerShell 命令，例如 `rm "D:/pi-review-demo/c.txt"`、`Remove-Item -LiteralPath 'D:\pi-review-demo\c.txt'` 和简单输出重定向。每个任务最多跟踪 256 个外部目标，沿用文件大小和总容量限制。
- 不监控全盘。变量、通配符、任意脚本内部拼出的路径、递归目录删除及其他进程单独修改的外部文件可能无法捕获。外部目标会在采集前后检查忽略规则，排除敏感文件、符号链接和 .pi 目录。
- 任务 1 展示时保留绝对路径并标记 [外部]，仍用 entry 和 fileId 查询。任务 3、4 不得直接将外部路径拼入项目根目录或自动回写。任务 5、7 如需导出或共享，请先移除绝对目录及敏感内容，默认仅 owner 可查看。

### 存储限制

- 每次比较项目开始和结束的本机 UTF-8 普通文本，单文件上限 10 MiB（含 10,485,760 字节），任一版本超出上限时跳过该文件。每次最多 20,000 个受管文件、128 MiB 内容。超过项目上限时采集失败。拒绝直接扫描用户主目录或磁盘根目录。
- 任一版本超过 250,000 个换行符时，仍保存文件变化，跳过行数统计和差异渲染，避免超大行数的文本耗尽内存。
- 使用开始时的 .gitignore 规则和内置排除项，跳过常见凭据、依赖和构建目录。二进制、大文件、符号链接不提供差异。重命名按删除加新增展示。差异超过 64,000 个字符时截断，复杂差异可能提示超限。
- CLI 保存于 `getAgentDir()/turn-changes-v1`，p2 保存于 `worker.init.dataDir/turn-changes-v1`。reviews 放索引，blobs 放变更文件的原始内容。请保持数据目录在项目外，勿提交或分享。内容未加密，文件名过滤无法识别写在普通源码里的秘密，当前无自动清理。
- 当前按任务前后两次扫描，耗时和内存随项目大小增加。无快照的旧回复不做推断。

## 6. 小组联调脚本

1. 在临时项目准备 A.txt 和 C.txt，A 包含未提交内容。让模型分两次改 A、新建 B、删除 C，并把 D 改回原样。
2. CLI 执行 `/turn-changes`，确认只有 A、B、C，A 的旧内容包含任务前未提交的文本。打开差异再退出，检查工作区未被预览改动。
3. 在 p2 原生会话独立重复，检查最终回答下的列表、展开差异和刷新重读。再发一次不修改文件的请求，确认显示零改动，前一条仍可查看。
4. 任务 1 桥接合并后，从 CLI 发起一次任务，在 Web 打开同一回复。比对 taskId、文件列表和 patch，并反向测试一次。该步骤需要共享执行端，当前待联调。

自动化用例位于 `packages/coding-agent/test/suite/turn-changes.test.ts` 和 `apps/p2/test/p2/turn-changes.test.ts`，浏览器用例需要设置 CHROMIUM_BIN。

## 7. 本机复测 10 MiB 边界（Windows PowerShell）

在已安装依赖的源码仓库运行以下定向测试。测试使用临时目录和模拟模型，无需真实 API Key。

```powershell
Set-Location D:\pi-hunnu-2026\packages\coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/suite/turn-changes.test.ts
```

预期 7 passed。覆盖同内容文件并发保存与校验、10 MiB 边界、续答、净变化、外部增改删、PowerShell 目标识别及未捕获外部文件时的空状态。

浏览器测试使用本机 Chrome。若安装位置不同，请调整 CHROMIUM_BIN。

```powershell
Set-Location D:\pi-hunnu-2026\apps\p2
$env:CHROMIUM_BIN = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node --import ./src/source.ts --test test/p2/turn-changes.test.ts
```

预期 2 passed、0 skipped。覆盖 Web 内外部路径查询、浏览器外部标识、展开差异、回退、历史恢复与刷新重读。

### 跨目录手动复测

在原项目目录重启源码版 Pi。确认另一个目录 D:\pi-review-demo 下没有 review-check.txt，发送“使用 write 在 D:/pi-review-demo/review-check.txt 写入 first，再使用 edit 将 first 替换成 second”。完成后输入 `/turn-changes`，应只新增一条对应的 [外部] 记录，展开可见 +second。下一轮让 Pi 删除刚创建的测试文件，再查询可见删除记录和 -second。

### 手动体验

在 PowerShell 里创建独立临时目录并从源码启动，使用已配置好的模型，确认信任自己创建的目录并保持会话持久化。

```powershell
$demo = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("pi-review-" + [guid]::NewGuid()))
Set-Location $demo.FullName
node -e "const fs=require('node:fs'); const s='old\n1\n2\n3\n'; fs.writeFileSync('exact.txt',s.padEnd(10485760,'a')); fs.writeFileSync('over.txt',s.padEnd(10485761,'b'))"
Get-ChildItem -File | Select-Object Name,Length
& 'D:\pi-hunnu-2026\pi-test.bat'
```

将下方内容作为一条请求发给 Pi，等回答完成，直接输入 `/turn-changes`。

> 请用 Node.js 的 fs.openSync 和 fs.writeSync 只把当前目录 exact.txt、over.txt 两个文件开头的三个字节 old 覆盖为 new，保持文件长度不变。再新建 hello.txt，写入 hello。不要输出大文件内容，不要修改其他文件。

预期列出修改 exact.txt 和新增 hello.txt，另提示跳过 1 个文件。选择 exact.txt 可见 -old 和 +new。按 Esc 返回。请勿在大文件测试与查询之间发送另一条模型请求，否则命令会查看更新的回复。
