# 第 25 组 · Pi Agent 集成验收

[课程实践 08](https://github.com/hunnuOpenSourceSoftware2026/assignments/blob/main/practice/08-Pi-Agent-feature-acceptance.md) · [小组仓库](https://github.com/MangDui/pi-hunnu-2026) · [需求 #1](https://github.com/MangDui/pi-hunnu-2026/issues/1) · [项目看板](https://github.com/orgs/MangDui/projects/2) · [需求原文](https://github.com/MangDui/pi-hunnu-2026/blob/1c3de7631c87ac7575da2bb597c0d359791fd7ee/docs/Pi-Agent小组需求分析.md)

**一次登录需求讨论，怎样变成可以逐步确认、随时审阅的文件修改？** 组员在终端读文件，切到网页挑选两条讨论内容，确认计划后执行两次写入，最后只恢复目标文件。用 `v0 → v1 → v2 → v1` 表示文件版本，每次变化都可以读盘核对。

[运行与复验步骤](RUN.md) · [逐项记录及完整截图](EVIDENCE.md) · [48 项定向测试](records/tests.txt) · [下载小组汇报 PPT（内含演示视频）](presentation.pptx)

## 固定版本

| 用途 | Git 提交 |
|---|---|
| 课程版基线 | [`c3cc91632d0a1950fb122605b190233f2aa0006e`](https://github.com/MangDui/pi-hunnu-2026/tree/c3cc91632d0a1950fb122605b190233f2aa0006e) |
| 三个 PR 合并后的交付版 | [`1c3de7631c87ac7575da2bb597c0d359791fd7ee`](https://github.com/MangDui/pi-hunnu-2026/tree/1c3de7631c87ac7575da2bb597c0d359791fd7ee) |

[查看两版差异](https://github.com/MangDui/pi-hunnu-2026/compare/c3cc91632d0a1950fb122605b190233f2aa0006e...1c3de7631c87ac7575da2bb597c0d359791fd7ee)。复验时检出表中的代码提交，截图、运行记录与课件集中保存在 `practice08` 目录。

## 验证结果

2026 年 12 月 24 日，在两个独立检出目录运行两版源码。使用可记录请求的模拟模型固定输入和工具调用，浏览器、终端、会话存储及文件读写均实际运行。各项用例分别使用独立测试数据。

| 类别 | 核对点 | 实际观察 |
|---|---|---|
| 正常使用 | [终端与网页接续对话](EVIDENCE.md#handoff) | 连续两次 `/web` 指向同一会话，各显示一次读取结果。网页追问和回复同步回终端。 |
| 正常使用 | [组员讨论与需求整理](EVIDENCE.md#chat) | 原版请求含三条发言。小组版逆序勾选第 3、1 条，请求按第 1、3 条排列，开发草稿保留原文。 |
| 正常使用 | [制定与执行计划](EVIDENCE.md#plan) | 需求关联两步计划。第一步写入 `v1` 后等待确认，继续后写入 `v2`。 |
| 正常使用 | [文件审阅与恢复](EVIDENCE.md#restore) | 差异为 `-v1 / +v2`。取消保留 `v2`，确认恢复为 `v1`。后续步骤待验证，讨论和 `keep.txt` 保留。 |
| 边界情况 | [计划互斥与重连](EVIDENCE.md#boundary) | 两份计划竞争时 A 获准。暂停和旧请求重发后仅追加一行 `A1`。停止 A、明确确认 B 后切换。 |
| 回归验证 | [普通引用与会话分支](EVIDENCE.md#regression) | 两版普通引用均产生 0 次模型请求。`/fork` 分出新会话，原会话保留两轮，磁盘仍为 `v2`。 |

## 分工与评审

| 组员 | 任务与贡献 | 合并记录 | 交叉评审 |
|---|---|---|---|
| 邓鑫 [dx0110](https://github.com/dx0110) | [#2](https://github.com/MangDui/pi-hunnu-2026/issues/2) 终端与网页会话接续、[#3](https://github.com/MangDui/pi-hunnu-2026/issues/3) 组员讨论、选择性提问与开发草稿 | [PR #7](https://github.com/MangDui/pi-hunnu-2026/pull/7) | [毛恩奇评审](https://github.com/MangDui/pi-hunnu-2026/pull/7#pullrequestreview-6430473400) |
| 李晟熙 [LSX-item](https://github.com/LSX-item) | [#5](https://github.com/MangDui/pi-hunnu-2026/issues/5) 按轮次审阅差异、单文件回退、历史恢复与冲突检查 | [PR #8](https://github.com/MangDui/pi-hunnu-2026/pull/8) | [邓鑫复核](https://github.com/MangDui/pi-hunnu-2026/pull/8#issuecomment-7890841162) |
| 毛恩奇 [Mao123415](https://github.com/Mao123415) | [#4](https://github.com/MangDui/pi-hunnu-2026/issues/4) 需求转计划、步骤编辑、执行控制与进度同步 | [PR #6](https://github.com/MangDui/pi-hunnu-2026/pull/6) | [李晟熙评审](https://github.com/MangDui/pi-hunnu-2026/pull/6#issuecomment-7889413184) |

上表链接记录实践 07 各功能分支的交叉评审。实践 08 的合并版证据为本目录的自动化复验记录。非主要实现者可按[复验步骤](RUN.md#peer)核对交付版，并在需求 #1 补充本人操作结果。

## 汇报顺序

建议用 12 分钟。先用 2 分钟对比两版收到的讨论内容，再用 4 分钟展示从终端接续到文件恢复的过程。接着用 3 分钟解释会话绑定、讨论选择、计划状态与文件快照，最后用 3 分钟展示边界验证、回归结果和三个 PR 的交叉评审。课件中的时间修改案例用于演示操作，本页的版本标记案例用于逐项核对。
