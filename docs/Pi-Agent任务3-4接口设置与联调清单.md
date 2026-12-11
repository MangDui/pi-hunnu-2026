# Pi Agent 任务 3、4 · 文件回退与历史恢复接口清单

适用范围为本组 CLI 和官方 p2 Web 本地执行端。本文给各任务负责人联调用，配套[任务 2 接口清单](./Pi-Agent任务2接口设置与联调清单.md)。

## 一、先确认操作的目标

| 操作 | 目标版本 | CLI 入口 | p2 Web 入口 |
| --- | --- | --- | --- |
| 任务 3 · 回退一次修改 | 该任务开始前，外部文件取首次被工具识别前 | `/turn-changes` → 选文件 → 查看差异 → Esc → 回退此文件 | 展开回复下方的文件，点击“回退此文件” |
| 任务 4 · 恢复历史 | 所选最终回复结束后的文件状态 | `/restore-files` → 选回复 → 选范围 | 在目标回复下方展开“恢复文件到此处” |

例如 A 回复将 a.txt 从 1 改到 2，B 回复从 2 改到 3。回退 B 或恢复到 A 都会得到 2。此时如果有人手动将文件改成 4，系统会提示冲突，不直接覆盖。

两项操作都保留会话记录、原快照和 Git 暂存区。文件恢复会产生新的本地恢复记录。下一轮模型请求会收到重新读取文件的提醒。执行恢复本身不调用模型。

### 任务 4 的选择范围

| scope | 文件集合 | 外部文件 |
| --- | --- | --- |
| `selected` | 目标清单、目标任务变更和当前受管理清单中按 fileId 指定的文件。CLI 单选，Web 可多选 | 可明确选择目标回复记录过的外部文件，确认前显示绝对路径 |
| `since` | 当前分支上，目标回复之后有任务改动记录的项目文件并集 | 排除 |
| `workspace` | 当前与目标受管理文件的并集，同时核查最近记录和预览时文件集合 | 排除 |

目标不存在而当前存在会删除，反之会重建，内容不同则覆盖。已相同的文件不执行。批量预览中只要有一项冲突，整个计划都不能确认。建议先备份并处理人工改动，或只恢复无冲突文件。

## 二、对接入口

| 位置 | 职责 |
| --- | --- |
| `packages/coding-agent/src/extensions/turn-changes/history.ts` | 快照、版本校验、工作区锁、差异 |
| `packages/coding-agent/src/extensions/turn-changes/restore.ts` | RestoreService 生成计划、验证、写入、日志和异常补偿 |
| `packages/coding-agent/src/extensions/turn-changes/index.ts` | CLI 两条命令、交互选择和会话通知 |
| `apps/p2/plugins/turn-changes/contract.ts` | p2 Chord 远程对象 TurnChanges 的方法、参数和返回字段 |
| `apps/p2/plugins/turn-changes/worker.ts` | 会话与主分支检查、owner 授权、调用共享服务 |
| `apps/p2/plugins/turn-changes/review.tsx` | 历史范围选择、差异、冲突、取消和确认 |

p2 使用 `p2.turn-changes` v1，`hostAddress=sessionHost`，参数为 `{ session: string, conversation: number }`，仅 `owner` 可操作。恢复需要本地、当前主会话处于空闲状态。CLI 要求可信目录、持久化会话和交互界面。当前没有新增 HTTP 路由。

**标识必须绑定原会话。** CLI 使用字符串消息 ID。p2 方法入参 entry 是数字，来自对应回答的 entryId。共享服务以及检查点、恢复结果里的 entry 使用字符串。p2 只能把本地数字 ID 的字符串表示转回数字，不要把 CLI ID 转为数字。taskId 表示一次任务，checkpointId 标识保存的回复快照，fileId 是路径哈希。不得用用户提交的任意路径替代 fileId。

## 三、Web 对外方法

下表省略每次调用末尾的 Chord Context。无业务参数的方法只传 Context。

| 方法 | 业务入参 | 返回 | 使用者 |
| --- | --- | --- | --- |
| `list` | `{ entry }` | 原任务 2 摘要，新增 checkpointId、savedAt（快照时间，毫秒）和 restoredAt | 任务 1、2、3、4 |
| `diff` | `{ entry, fileId }` | `{ patch }`，原任务前后差异 | 任务 2、3 |
| `previewFileRollback` | `{ entry, fileId }` | Plan，目标为这一个文件的任务前版本 | 任务 3 |
| `listCheckpoints` | 无 | `{entry,checkpointId,savedAt,summary,count,skipped}[]`，较新在前 | 任务 1、4 |
| `candidates` | `{ entry }` | `{fileId,path,status}[]`，按 different（有差异）、unavailable（无法比较）、same（已一致）排序 | 任务 4 |
| `previewReplyRestore` | `{ entry, scope, fileIds: string[] }` | Plan，目标为指定回复结束后的状态 | 任务 4 |
| `previewDiff` | `{ planId, fileId }` | `{patch}`，当前磁盘到恢复目标的差异 | 任务 3、4 |
| `executeRestore` | `{ planId, confirmationToken, operationId }` | RestoreResult | 任务 3、4 |

`selected` 必须传非空 fileIds，其余历史范围传空数组。不要把 `diff` 的方向当作恢复预览。旧回复的 checkpointId 为空字符串时，不显示任务 4 入口。旧任务 2 记录仍可在存在前后版本且通过校验时进行任务 3。restoredAt 为当前工作区本会话最近一次恢复指向本回复的毫秒时间，否则为 0。

```ts
type Plan = {
  comparisons: Array<{ fileId: string; currentText: string; targetText: string }>;
  planId: string;
  confirmationToken: string;
  expiresAt: number; // Unix 毫秒，生成后 120 秒
  steps: Array<{
    fileId: string;
    path: string;       // 项目内为相对路径，外部为绝对路径
    current: string;    // SHA-256，空串表示缺失。冲突行以 conflict 为准
    target: string;     // 同上，空文件有独立哈希
    action: "删除" | "重建" | "覆盖";
    external: boolean;
    conflict: string;   // 空串表示这一项无冲突
  }>;
};

type RestoreResult = {
  operationId: string;
  entry: string;
  scope: "rollback" | "selected" | "since" | "workspace";
  count: number;
  time: number;
  paths: string[];
};
```

### 两阶段调用示例

以下代码用于已取得 owner 代理 server 的 p2 组件。保存预览后先让用户核对文件、操作和差异。确认回调应单独绑定按钮。

```ts
const plan = await server.previewFileRollback({ entry, fileId }, BACKGROUND_CONTEXT);
// 任务 4 可改用下面一行生成计划
// const plan = await server.previewReplyRestore({entry,scope:"since",fileIds:[]}, BACKGROUND_CONTEXT);

if (plan.confirmationToken && plan.steps.length) {
  const { patch } = await server.previewDiff(
    { planId: plan.planId, fileId: plan.steps[0].fileId }, BACKGROUND_CONTEXT
  );
  // 将 patch 和完整 steps 显示给用户
}

// 仅在用户点击确认时调用
async function onConfirm() {
  if (!plan.confirmationToken || Date.now() >= plan.expiresAt) return;
  return server.executeRestore({
    planId: plan.planId,
    confirmationToken: plan.confirmationToken,
    operationId: plan.planId,
  }, BACKGROUND_CONTEXT);
}
```

- steps 为空表示无需恢复。有冲突或无变化时 confirmationToken 为空。取消只关闭预览，无需写接口。
- comparisons 最多提供 20 个文件的当前和目标文本摘要，每侧最多截取 240 个字符。按 fileId 与 steps 关联。摘要仅用于显示，完整差异仍由 previewDiff 按需获取。不要把摘要写入日志或用它判断版本是否一致。
- 用户更改勾选后应丢弃旧计划。无确认令牌时禁用确认按钮。恢复成功后可显示经服务端校验的目标内容摘要，注明该内容代表恢复完成时的状态。
- 确认必须使用生成预览的服务实例。预览保存在内存中，每实例最多 16 个，重启或过期后重做预览。请勿把令牌写进聊天、日志或共享交接单。
- operationId 使用 1 到 100 个英文字母、数字、下划线或连字符。网络超时后原样重试这三个参数，已提交操作返回原结果。新操作使用新编号。
- 目标快照损坏、目录不符、分支变更、文件被再次编辑、并发任务、权限不足或令牌失效时，显示错误，重新检查后再预览。不要自动确认或另发强制覆盖。没有开放强制覆盖接口。

## 四、执行端调用顺序与通知

1. 执行端创建 `TurnHistory(dataDir,sessionKey)`，再创建 `RestoreService(store)`。CLI 键为 `cli:<sessionId>`，p2 键为 `p2:<session>:<conversation>`。
2. `await service.start(cwd, summary)` 获取同根目录协作锁并检查待恢复事务。工具前调用 `await run.trackTool(name,input)`，最终回答后调用 `await store.finish(run,endEntryId,outcome)`。取消且不定稿时释放 run.release()。
3. 由服务端构造 `branch = {cwd,entries}`，entries 为当前分支由旧到新的助手消息 ID 字符串数组。调用 `service.checkpoints(branch)` 或 `service.candidates(branch,entry)`。不要接受前端传入的根目录或整条分支。
4. 调用 `service.preview(branch,{entry,scope,fileIds})`，任务 3 使用 rollback 和单个 ID。用户需要展开时调用 `service.previewDiff(planId,fileId)`。用户确认后重新读取分支，调用 `service.execute(branch,planId,confirmationToken,operationId)`。
5. CLI 成功后 `pi.events` 发出 `workspaceRestored`，载荷为 RestoreResult。p2 同名只读信号的值为最近 operationId，初始为空串。订阅者据此重查 list 和工作区数据。p2 的 last 信号仍只表示新任务记录。重启后可用 `service.lastRestore(cwd)` 查询最近恢复。
6. CLI 追加 workspace-restored 消息，p2 追加 p2.workspace-restored 会话条目。不会删除历史回复、切换会话树或自动提交 Git。

## 五、负责人同步清单

| 负责人 | 同步事项 | 验收 |
| --- | --- | --- |
| 任务 1 · 双端同步 | 确定唯一执行端，保留会话与最终回复映射。转发预览、确认及完成通知，重试复用 operationId | 同一次确认只写一次。另一端重新查询后看到相同结果 |
| 任务 2 · 审阅 | 保留 entry、fileId、checkpointId、restoredAt 及原始 diff | 恢复后仍能审阅最初修改 |
| 任务 5 · 交接单（待定） | 使用恢复事件中的时间、操作类型和数量，提醒复核旧测试结果 | 不共享令牌、外部绝对路径、用户请求摘要或文件内容 |
| 任务 7 · 小组聊天 | 维持服务端 owner 校验。新增小组写权限时须由执行端校验授权、身份与工作区 | 访客不能直接调用写接口 |
| 任务 8 · Skill | 工具写入纳入同一次任务，恢复后刷新相关文件缓存 | 不使用旧工具输出覆盖已恢复文件 |

CLI 与 p2 当前各自存储历史。任务 1 尚需完成同一请求的双端映射与转发，不能把两边独立执行的记录直接合并。

## 六、存储与失败处理

- 单文件最多 10 MiB，单次受管内容最多 128 MiB、20,000 个文件。排除凭据、依赖、构建产物、规则忽略项、二进制及符号链接。仅恢复文件存在性及内容，不恢复数据库、Git 索引、空目录、权限历史或时间戳。
- 新回复完整保存受管文本版本，使用内容哈希去重。before 保存改动前版本，after 保存受管理清单。任务 2 可识别的外部文件单独跟踪。外部脚本动态路径和未观测文件无历史保证。
- CLI 数据在 `getAgentDir()/turn-changes-v1`，Web 在 `worker.init.dataDir/turn-changes-v1`。reviews、blobs、restore 分别保存索引、内容、事务与恢复记录。快照是本地明文，无自动清理，勿提交或外发。锁使用本机临时目录的工作区哈希，不在项目内保存聊天缓存。
- 确认后复查分支、路径、文件内容和操作计划，写入前保存备份与 pending，逐项记录进度，完成后核验并发布 head 与操作日志。多文件恢复可能中途失败，系统会尝试逆序补偿。重开同一会话后下一次任务或恢复操作会检查 pending。若中断后有人再次修改文件，停止补偿，保留日志供人工核对。
- 协作锁覆盖同一真实根目录、使用同一本机临时目录的执行端。外部编辑器、不同根目录指向同一外部文件等情况仍可能并发写入。恢复时不要同时运行其他写文件脚本。

## 七、最小验收流程

在独立测试目录中重启源码版 Pi，保持会话持久化和可信项目设置。以下操作仅针对自建测试文件。

| 步骤 | 操作 | 预期 |
| --- | --- | --- |
| A | 让 Pi 创建 a.txt 写入 A，同时创建 keep.txt 写入 K | 第一条最终回复有快照 |
| B | 让 Pi 把 a.txt 改为 B，新建 b.txt，删除 keep.txt | 审阅列出三项 |
| 任务 3 | 选择 a.txt 回退。先取消，再重新预览并确认 | 取消时保留 B，确认后仅 a.txt 回到 A，b.txt 仍在、keep.txt 仍缺失 |
| 任务 4 | 选择回复 A，预览“此后任务修改的文件” | 计划删除 b.txt、重建 keep.txt，不重复修改已恢复的 a.txt |
| 冲突 | 预览后手动修改 b.txt，再确认 | 计划失效，人工内容保留。把 b.txt 改回原值后重新预览 |
| 完成 | 确认后重新打开会话 | a.txt 为 A、keep.txt 为 K、b.txt 不存在，原回复与差异仍可查 |

定向测试使用临时目录与模拟模型。PowerShell 示例使用本机 Chrome。

```powershell
Set-Location D:\pi-hunnu-2026\packages\coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/suite/turn-changes.test.ts test/suite/restore-files.test.ts
Set-Location D:\pi-hunnu-2026\apps\p2
$env:CHROMIUM_BIN = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
node --import ./src/source.ts --test test/p2/turn-changes.test.ts
```
