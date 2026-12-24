# 从固定版本运行 Pi Agent

[返回交付页](README.md) · [对照截图](EVIDENCE.md)

## 一、准备两个独立目录

实测环境为 Windows、PowerShell、Git、Node.js 24.16.0、npm 11.13.0 和 Microsoft Edge。安装依赖和下载模型数据需要网络。验证用例使用临时项目，复验人可在任意空目录执行以下命令。

```powershell
$root = (Get-Location).Path
git clone https://github.com/MangDui/pi-hunnu-2026.git pi-base
git clone https://github.com/MangDui/pi-hunnu-2026.git pi-team
git -C pi-base checkout --detach c3cc91632d0a1950fb122605b190233f2aa0006e
git -C pi-team checkout --detach 1c3de7631c87ac7575da2bb597c0d359791fd7ee
foreach ($dir in 'pi-base','pi-team') {
    Push-Location $dir
    git rev-parse HEAD
    npm ci --ignore-scripts
    npm run hydrate:model-data
    node packages/ai/scripts/check-model-data.ts
    .\pi-test.bat --version
    Pop-Location
}
```

核对 [提交号](README.md)、模型数据校验结果 `Generated model data is valid.` 和 Pi 版本 `1.5.2`。本次复验的两个源码目录复用了本地已安装的工作区依赖及模型数据，分别加载各自版本的源码。上述命令供首次安装使用。

## 二、运行终端与网页

先在自己的 Pi 环境配置支持工具调用的模型，可在终端用 `/login` 完成授权、`/model` 选择模型。网页使用 p2 配置的模型。下方自动化测试自带模拟模型。人工演示使用模型时，以实际文件和会话状态为准。

```powershell
# 每轮从空白临时项目开始。将 pi-team 改为 pi-base 即可运行原版。
$src = Join-Path $root 'pi-team'
$demo = Join-Path ([IO.Path]::GetTempPath()) ("pi08-" + [guid]::NewGuid())
git init -q $demo
Set-Location $demo
[IO.File]::WriteAllText((Join-Path $demo 'demo.txt'), 'v0')
[IO.File]::WriteAllText((Join-Path $demo 'keep.txt'), 'keep')
if ((Split-Path $src -Leaf) -eq 'pi-team') {
    $env:PORT = '8789'
    $env:P2_DATA_DIR = Join-Path $demo '..\pi08-team-data'
    & "$src\pi-test.bat" -e "$src\.pi\extensions\open-p2-web.ts" -e "$src\.pi\extensions\plan.ts"
} else {
    & "$src\pi-test.bat"
}
```

小组版从临时项目启动时用 `-e` 显式加载两项终端扩展，启动信息列出 `open-p2-web.ts` 和 `plan.ts`。网页插件随小组版 p2 加载。终端读取 `demo.txt` 后输入 `/web`，由扩展启动或复用对应端口的服务。再次输入 `/web`，核对会话地址和历史结果。

原版网页在另一终端从 `pi-base\apps\p2` 目录运行，执行以下命令，按控制台提示在浏览器本地登录，打开测试项目。

```powershell
$env:PORT = '8788'
$env:P2_DATA_DIR = Join-Path $env:TEMP 'pi08-base-data'
npm start
```

## 三、按顺序复现

1. 两版终端输入 `Read demo.txt`，再输入 `/web`。小组版切到网页后问“登录接口在哪里？”，核对终端中的同步消息。
2. 在原版 Chat 和小组版「组员聊天」分别发出“只支持账号密码”“午餐时间再定”“登录失败要有提示”。输入 `@pi 请整理登录需求`。小组版先选第 3 条、再选第 1 条，核对来源及顺序。
3. 选择两条登录发言整理需求，确认标题“登录需求分两步写入 demo.txt，先写 v1 再写 v2”。在计划页选择已确认需求，生成候选计划。核对两步目标文件均为 `demo.txt`，选择逐步执行，确认并开始。
4. 在另一终端进入同一测试目录，逐步用 `Get-Content -Raw .\demo.txt` 检查。第一步应为 `v1`，点击「确认继续下一步」后为 `v2`。
5. 展开第二轮改动，核对 `-v1 / +v2`。在第一轮回复下选择「恢复文件到此处」，只勾选 `demo.txt`，先预览、取消，再预览、确认。依次核对 `v2`、`v1`，并检查 `Get-Content .\keep.txt` 仍为 `keep`。
6. 边界和回归使用新项目，按[边界记录](EVIDENCE.md#boundary)和[回归记录](EVIDENCE.md#regression)操作。计划暂停并完成当前步骤后，可以插入后续测试步骤，重新确认版本后检查执行次序。

## 四、重跑定向测试

从小组版根目录启动。第一个命令组运行 7 份网页与服务端测试，第二个运行 3 份终端测试。浏览器路径按实际安装位置设置。

```powershell
Set-Location (Join-Path $root 'pi-team')
$env:CHROMIUM_BIN = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
Push-Location apps/p2
node --import ./src/source.ts --test --test-force-exit --test-concurrency=1 test/p2/cli-handoff.test.ts test/p2/chat-mode-ui.test.ts test/p2/plan-store.test.ts test/p2/plan-reconnect.test.ts test/p2/plan-ui.test.ts test/p2/plan.test.ts test/p2/turn-changes.test.ts
Pop-Location
Push-Location packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/suite/open-p2-web.test.ts test/suite/turn-changes.test.ts test/suite/restore-files.test.ts
Pop-Location
```

另附[并发复现脚本](records/boundary.mjs.txt)。下载为 `p8boundary.mjs` 放在小组版源码根目录，执行 `node ./p8boundary.mjs`。脚本会在系统临时目录新建 Git 项目。获得执行权的计划也可能是 B，此时对应追加 `B1`。

<a id="peer"></a>
## 五、组员交叉复验

由另一位组员在独立检出目录按前三节操作。可由李晟熙复核会话、讨论和计划，由毛恩奇复核文件恢复。每人记录本人账号、日期、完整交付提交号、复验功能、实际读盘结果及对应截图，在[需求 #1](https://github.com/MangDui/pi-hunnu-2026/issues/1)留下结论和[固定版本](https://github.com/MangDui/pi-hunnu-2026/tree/1c3de7631c87ac7575da2bb597c0d359791fd7ee)链接。确认后在[项目看板](https://github.com/orgs/MangDui/projects/2)将需求移到 Done 并关闭需求。
