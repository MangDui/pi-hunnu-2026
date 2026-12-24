# 实践 08 验证记录

[交付版本与分工](README.md) · [运行步骤](RUN.md) · [请求与读盘摘录](records/observations.txt) · [测试输出](records/tests.txt)

下图均取自两份固定源码的本次运行。点击图片或文字链接可查看完整画面。各场景分开运行，使用专用会话和测试文件。模拟模型负责固定回复与工具参数，Pi 实际执行工具，验证程序分别检查请求、会话记录和磁盘内容。

<a id="handoff"></a>
## 1. 终端与网页接续对话

在两个临时项目中准备 `demo.txt = v0`，分别发送 `Read demo.txt` 和 `/web`。原版按普通输入处理 `/web`，模拟模型再次返回读取结果。小组版由扩展打开刚才的工作目录和会话。

| 原版 | 小组版 |
|---|---|
| ![原版终端](images/baseorigweb.png) | ![小组版终端](images/checkhandoff1.png) |

[最初的终端读取](images/checkread.png) → [第一次打开网页](images/handoff0.png) → [第二次打开网页](images/handoff1.png)。自动化浏览器接收扩展产生的本地登录链接。两次进入的会话路径相同，页面中的 `Read demo.txt = v0` 各出现 1 次。服务端交接测试还核对了历史工具写入只作为记录导入。

网页发送“登录接口在哪里？”，在[网页问答](images/handreply.png)与下方原终端核对问答文本。回显模型使两边的内容可以逐字比对。

![终端接收网页消息](images/checksync.png)

<a id="chat"></a>
## 2. 组员讨论与需求整理

依次发送“只支持账号密码”“午餐时间再定”“登录失败要有提示”。用同一句 `@pi 请整理登录需求` 提问。

| 核对项 | 原版 Chat | 小组版组员聊天 |
|---|---|---|
| 选择方式 | 汇入本次提及前的发言 | 先选第 3 条，再选第 1 条 |
| 实际请求 | 登录方式、午餐、提示 | 登录方式、提示，按原发言顺序 |
| 证据 | [原版回显](images/base2.png) | [勾选画面](images/pick.png) · [讨论回复](images/chat.png) |

[查看两次模型请求的实际内容](records/observations.txt)。小组版 `selected` 数组只有两条，午餐消息保留在组员讨论区。另将选中内容[转入开发草稿](images/draft.png)，原文字与新内容同时保留，点击发送后才进入开发对话。

![从两条发言确认需求](images/req.png)

<a id="plan"></a>
## 3. 制定与执行计划

两版先在普通对话发送“登录需求分两步写入 demo.txt，先写 v1 再写 v2”。[原版](images/basetask.png)和[小组版](images/checktask.png)普通对话均得到模拟模型的文字回显。小组版另从已确认需求进入「计划」，选择这条需求并生成[候选计划](images/candidate.png)。

为使读盘结果可重复，本例把测试模型的计划输出设为两个步骤，每步返回一次 `write` 调用，目标分别为 `v1`、`v2`。两步计划通过项目本身的确认、调度及文件工具执行。

| 操作 | 界面与读盘结果 |
|---|---|
| 选择逐步执行，确认并设为当前计划，开始执行 | [第一步](images/step1.png)写入 `v1`，进度为 1/2，等待下一次确认 |
| 点击「确认继续下一步」 | [第二步](images/step2.png)写入 `v2`，两步完成 |

定向测试 `plan.test.ts` 另覆盖暂停、调整后续步骤和重新确认。插入的“补充验收”步骤先于原验证步骤运行。`plan-reconnect.test.ts` 验证重连后仍按当前进度逐步确认。

<a id="restore"></a>
## 4. 文件审阅与恢复

对照实验在两版普通对话依次发送以下两个工具输入。两次写入后直接读盘，两版结果均为 `v2`。[原版写入记录](images/baseresult.png)与[小组版改动卡片](images/checkresult.png)展示同一操作的界面区别。

```text
write {"path":"demo.txt","content":"v1"}
write {"path":"demo.txt","content":"v2"}
```

回到上述逐步计划，展开第二轮文件改动。右侧只比较本轮前后的内容，红色行是 `v1`，绿色行是 `v2`。

![第二轮逐行差异](images/diff.png)

在第一轮回复下选择「恢复文件到此处」，仅选 `demo.txt`。先[预览差异](images/previewWide.png)并取消，磁盘保持 `v2`。再次预览并确认，读回 `v1`。`keep.txt` 仍为 `keep`，三条讨论原文都保留。计划返回候选状态，第一步保持 `done`，第二步为 `pending`，需要重新验证。

![恢复回执](images/receiptWide.png)

<a id="boundary"></a>
## 5. 边界情况 · 两份计划竞争执行权

**验证层次**　用终端和网页共用的项目存储接口并发发起确认，再用网页重连测试核对客户端行为。存储层脚本以 A、B 表示两个会话，使用实际临时文件记录获准步骤的写入。

| 操作 | 预期 | 本次实测 |
|---|---|---|
| A 计划追加 A1、A2，B 计划追加 B1、B2，同时确认 | 只有一个当前计划 | A 成为当前计划，B 保持候选 |
| A 写完第一步，暂停在 1/2，再确认 B | 暂停期间保留执行权 | A 继续持有项目，B 等待 |
| 重新读取持久化进度，用启动时的同一 `revision` 重发 | 首步只执行一次 | 版本检查识别旧请求，文件两行依次为 `v0` 和 `A1` |
| 停止 A，再单独确认 B | 保留文件，明确切换执行权 | 停止后当前计划为空，确认后为 B，`keep.txt` 保持原值 |

[执行输出](records/boundary.txt) · [复现脚本](records/boundary.mjs.txt) · [网页重连测试源码](https://github.com/MangDui/pi-hunnu-2026/blob/1c3de7631c87ac7575da2bb597c0d359791fd7ee/apps/p2/test/p2/plan-reconnect.test.ts)。网页重连测试重新建立连接并提交原请求，再用最新进度继续，逐步检查每步执行记录均为一次。

<a id="regression"></a>
## 6. 回归验证 · 引用回复与会话分支

| 操作 | 原版 | 小组版 |
|---|---|---|
| 发出“只支持账号密码”，引用回复“登录失败要有提示”，全程普通发言 | [引用关系保留](images/basequote.png)，请求数 0 | [引用关系保留](images/checkquote.png)，请求数 0 |
| 依次输入 `Write v1 to demo.txt`、`Write v2 to demo.txt`，等各轮结束后执行 `/fork` | [选择第二条提问](images/basechoose.png) | [选择第二条提问](images/checkchoose.png) |
| 查看分支与磁盘 | [新会话](images/basefork.png)保留第一轮，磁盘 `v2` | [新会话](images/checkfork.png)保留第一轮，磁盘 `v2` |

两版原会话均保留两轮，第二条提问出现在新会话输入框，等待用户编辑。读回两份会话文件及磁盘的[计数记录](records/observations.txt)与界面相符。`/fork` 用来选择对话起点，文件恢复由第 4 节的确认操作单独控制。
