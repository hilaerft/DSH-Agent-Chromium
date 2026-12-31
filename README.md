# dsh-agent-chromium

一个 DSH 浏览器自动化插件：**直接通过 CDP 驱动一个 Chromium 二进制**（默认 Supermium）。
不带 Linux 运行时，不套 CLI 中间层，没有任何 npm 依赖。

共 25 个工具，统一前缀 `dsh_chromium_`。

> 命名约定：包名与插件 id 是 `dsh-agent-chromium`；工具前缀 `dsh_chromium_`、命令
> `/dsh-chromium`、数据目录 `%LOCALAPPDATA%\dsh-chromium\` 与状态文件
> `.dsh-chromium-state.json` **都保持原样**——改数据目录会让已有登录态失效。

```
status  navigate  info  snapshot  read  text  click  fill  key  scroll  hover
select  check  js  console  network  screenshot  wait  dialog  cursor  handoff
tabs  download  upload  cookies
```

整套工具遵守两条硬规矩：

- **只读调用绝不启动浏览器。** 问"现在开了哪些标签、控制台说了什么、有哪些 cookie"
  时，如果浏览器没在跑就直接回答"未运行"，而不是在用户桌面上弹一个窗口。真正有
  副作用的工具才会按需拉起浏览器。
- **硬失败一律抛异常。** 返回 `{ok:false}` 会被宿主渲染成一张普通的成功卡片，
  所以出错时抛出去，由宿主把这次调用标记为失败。

## 为什么要有它

上一套工具是通过 CLI 中间层驱动一个打包运行时的，每个浏览器操作都继承了那层壳的
局限。下面七个缺陷，现在每一个都在代码里有明确规则、**并且**有自动化测试兜着。

| # | 旧缺陷 | 本插件的做法 | 由谁保证 |
|---|--------|--------------|----------|
| 1 | 两个子系统对"在不在运行"给出不同答案（`space`/`tab` 说没有，`doctor` 说 `pid=4460 alive=true`） | `BrowserHost.probe()` 是**唯一**答案：先问操作系统我们的 pid 是否活着，再问调试端点是否有响应，然后同时报出 `state` 和这两个事实。不存在任何缓存标志位。 | `test/lifecycle.mjs` 1a/1b |
| 2 | CDP 的 ACK 会撒谎——`Browser.close` 返回 `{"ok":true}` 而进程照样活着 | `stop()` 从不相信 ACK：轮询 pid 直到操作系统确认进程消失，再复查端口，并把 `pidGone` / `endpointClosed` / `cookiesFlushed` 作为证据报出来。 | `test/lifecycle.mjs` 2a |
| 3 | 调试端口每次启动都变（52028、65174……），写死的端点因此总是过期 | 支持两种模式：`port: N` 固定端口，若 N 一直不通就直接报错失败；`port: 0`（默认）读取浏览器自己写出的 `DevToolsActivePort`。状态输出永远报真实在用的端口。 | `test/lifecycle.mjs` 3a/3b |
| 4 | 下载/上传要求 `kind === "cdp"` 的链路，在托管模式下根本不可用 | 全部走 CDP。下载有两条通道——响应真实 `Content-Disposition` 的**事件通道**，以及用于内联 PDF/JSON（这类响应不会触发下载事件）的**页面内 `fetch` 通道**；上传用 `DOM.setFileInputFiles`。 | `test/selftest.mjs` download×2、upload |
| 5 | 插件把自己的内存配置写回 `cordis.patch.yml`，静默覆盖手改（`enabled:false` 被改回 `true`） | 本插件**从不写** profile 配置。它唯一会写的文件是浏览器 profile、下载目录，以及自己的 `.dsh-chromium-state.json`。 | `lib/` 里不存在任何写配置的代码路径 |
| 6 | 强杀浏览器导致用户掉登录（`user_session` 是会话 cookie） | `stop()` 默认走优雅的 `Browser.close`，并且用两种方式证明 cookie 已落盘：比对 `Cookies` 数据库的 mtime/大小，**以及**下次启动时把 cookie 读回来。`stopMode: "force"` 存在，但要显式指定，且只动我们自己那棵 pid 树。 | `test/lifecycle.mjs` 4a/4b/4c |
| 7 | 这台机器上没有 Chrome/Edge/Brave，只有一个路径很怪的 Supermium | `chromePath` 是显式配置（`D:\Program Files\Supermium\chrome.exe`），找不到时做候选扫描兜底。二进制缺失时报错信息里带完整路径。 | `test/smoke.mjs` |

另外还有上套工具的一个缺陷，本插件是绕着它设计的：

| 缺陷 | 修法 | 由谁保证 |
|---|---|---|
| 标签身份在两次调用之间漂移（`navigate` 说开了新标签，`js` 却仍读旧标签；切换标签不生效） | 标签显式记在 `Map<targetId, {sessionId}>` 里，**每一次** CDP 调用都自带 `sessionId`，任何请求都不可能落在一个隐式的"当前标签"上。 | `test/selftest.mjs` 多标签路由 |

## Agent 光标

每个动作都会在页面里画出一个可见指针，让人看着有头浏览器就能知道机器要动哪里。
它是一枚**空心的半透明箭头**：深色粗描边、内部透出页面本身（只压一层很淡的白色
玻璃渐变）、外面一圈略宽一点的白色玻璃边让它在深色网页上依然清楚；**没有任何文字
标签**。它会滑行到目标位置，点击时朝尖端压一下，并在那里落一枚柔和的半透明涟漪。
`dsh_chromium_cursor` 可以把它藏起来、叫回来，或者对没有点击目标的动作在当前位
置闪一下。

三条性质保证它可以长期开着：

- **它抢不走点击。** 叠加层宿主是 `pointer-events: none`，`elementFromPoint` 和每
  一次真实点击都直接从它身上穿过去。
- **它不污染模型读到的东西。** 它挂在 `document.documentElement` 上而不是 `body`
  上，而 `snapshot` 和 `text` 只遍历 body，所以永远读不到它。这两点都有断言。
- **它不进截图。** `dsh_chromium_screenshot` 截图时会临时隐藏叠加层
  （`hideCursor: false` 可以保留），因为截图是证据，而叠加层只是个可视提示。

要关掉它，把插件配置里的 `showCursor` 设为 `false`。

## 元素句柄

`dsh_chromium_snapshot` 会给它报出的每个元素打一个单调递增的 `data-dsh-ref` 属
性，并返回 `[ref]` 编号。这些编号是**稳定**的：后续快照里同一个元素还是同一个
编号，不会因为你看了一眼就失效。

```
[12] textbox    "Search" = "query"
[13] button     "Go"
[14] link       "Help" -> /help
```

把 `ref: 12` 传给 `click` / `fill` / `read` / `check` / `select` / `hover` /
`scroll` 即可。

## 设置页：Agent Chromium

打开 DSH 的**设置**，左侧导航会多出一个 **Agent Chromium** 页面。它用来挑选这个插件
驱动的浏览器，不需要改配置文件：

- **当前使用的浏览器**：显示解析出的路径、来源（`config` / `bundled` / `system` /
  `missing`）、浏览器是否正在运行，以及这个插件是否携带了内置 Chromium。
- **检查本机浏览器**：扫描常见安装位置（各盘 `Program Files`、`%LOCALAPPDATA%`、已知
  安装布局）、Windows 注册表的 App Paths，以及插件自带或当前配置的浏览器，列出名称、
  版本和路径；每一条都能一键选用。
- **手动指定浏览器**：填一个 Chromium 系浏览器的 `.exe` 完整路径并保存；点“恢复自动
  选择”会清空 `chromePath`，回到自动解析。

检查只读文件，不会启动浏览器。保存会通过 `configEditor` 写入插件行配置并触发插件重
载，浏览器会在下次使用时按新路径启动。页面由插件的客户端部分提供（`dsh.client` 与
`./client` 导出），宿主侧扫描和配置保存在 `lib/scan.js`、`lib/bridge.js`。

## 2027 跨年特别版

0.8.0 是「2027 跨年特别版」：

- 设置页顶部始终显示跨年主题，按本机时间倒计时到 2027-01-01 00:00；跨过零点后显示
  “2027 已到 · 新年快乐”。主题在这个版本里常驻，不按日期隐藏，也没有开关。
- 页面和浏览器里各藏了一个 2027 小彩蛋；触发方式不写在 README 里，留给你自己找。
- 主题只作用于插件的客户端页面与图标，不改变 25 个工具、配置键或桥接接口；所有动效
  都遵守 `prefers-reduced-motion`，且页面不加载任何外部资源。

## 安装

用 `plugin_manager` 的 `install_bundle` 安装。**不要**手写 profile 里的
`package.json` 或 `cordis.patch.yml`：那些文件归包管理器管，手写还得单独走审批。

这台机器上 `~/.dsh` 是指向 `D:\Backup\.dsh` 的 junction，所以用目录安装会生成一
个相对的 `file:` 符号链接，它在词法上按 `C:` 路径解析，最终是坏的。因此做法是先
打成 tarball 再装，落地后是一个真实的目录副本：

```
node scripts/pack.mjs                    # 完整版：dsh-agent-chromium-<version>.tgz（含浏览器）
node scripts/pack.mjs --slim             # 精简版：dsh-agent-chromium-<version>-slim.tgz（不含浏览器）
plugin_manager install_bundle
  target: file:D:/Backup/Src/C++/AgentChromium/dsh-chromium/dsh-agent-chromium-0.8.0.tgz
```

安装后的副本位于 `~/.dsh/profiles/desktop/node_modules/dsh-agent-chromium`，它是副本而
不是链接，所以改工作区源码对运行中的宿主没有任何影响——必须重新打包、重新安装、
再重启 DSH。替换模块一定会要求重启，才能加载新一代模块。

### 配置

每个字段都是可选的，且都有可用默认值，所以这一行插件出厂就是 `config: {}`。该行
配置保存在 profile 的 `cordis.patch.yml` 里，请通过**设置 → 插件**修改，不要手改。

| 键 | 默认值 | 含义 |
|----|--------|------|
| `chromePath` | `D:\Program Files\Supermium\chrome.exe` | 要驱动的二进制 |
| `profileDir` | `%LOCALAPPDATA%\dsh-chromium\profile` | agent 专用的浏览器 profile——登录状态存在这里 |
| `downloadDir` | `%LOCALAPPDATA%\dsh-chromium\downloads` | 事件下载通道的落盘目录 |
| `headless` | `false` | `true` = 无头模式（传裸 `--headless`） |
| `windowSize` | `1440,900` | 有头时的窗口尺寸 |
| `port` | `0` | `0` = 自动发现调试端口；`N` = 固定使用 N |
| `extraArgs` | `[]` | 额外的 Chromium 命令行开关 |

## 测试

```
node test/selftest.mjs        # 32 项能力检查，跑本地 fixture（加 --headed 走有头）
node test/lifecycle.mjs       # 9 项：上面那七个缺陷
node test/plugintest.mjs      # 20 项：能否作为插件注册、能否驱动每个工具
node test/settings-probe.mjs  # 7 项：设置页桥接（describe / scan / set-browser）与请求守卫
node test/client-probe.mjs    # 7 项：设置页客户端模块、跨年主题与页面彩蛋
node test/newyear-probe.mjs   # 5 项：2027 彩蛋页自包含性与隐藏展示（真实浏览器，有头）
node test/real-download.mjs   # 需要 GitHub：302 → 附件下载，以及 fetch 通道的边界
node test/bundled-probe.mjs DIR   # 端到端解析并驱动内置 Chromium
node test/chromium-probe.mjs EXE  # 测试任意二进制，含无头开关的行为
node test/cursor-shot.mjs OUTDIR     # 在四种底色上渲染叠加层，外加一帧点击瞬间
node test/smoke.mjs URL       # 真实站点冒烟测试，默认有头
python test/validate-bundle.py <dir>   # 校验清单、locale、图标、patch
```

三个 node 测试套件不依赖 DSH 即可运行，它们会真的把浏览器拉起来。

## 内置浏览器

包里自带一份 Chromium：`chromium/chrome.exe` 是 ungoogled-chromium
**109.0.5414.120**（x64，兼容 Win7），249.5 MB 文件，打 tar 后约 113 MB。目标机
器上什么都不用装。

同一版本另有一个**精简版** `dsh-agent-chromium-<version>-slim.tgz`，只含插件代码，
不含 `chromium/`（几十 KB）。用精简版时，插件会走下面第 3 条的系统扫描，或在**设置 →
Agent Chromium** 里检查本机浏览器并手动指定 `.exe`。两个版本的插件代码完全相同，只
是资源里有没有那份浏览器。

选用哪个二进制，按顺序：

1. 设了 `chromePath` 且文件存在，就用它
2. 内置构建：先 `chromiumDir`，再 `<package>/chromium/chrome.exe`，再
   `%LOCALAPPDATA%\dsh-chromium\chromium\chrome.exe`
3. 系统扫描（Supermium、360ChromeX、Chrome、Edge）

`dsh_chromium_status` 会把选中的路径连同来源一起打出来：
`binary : …\chromium\chrome.exe   [bundled]`。

两个后果值得知道：

- **仓库里不含 `chromium/`。** 250 MB 二进制不适合进 git，所以这个目录被
  `.gitignore` 排除：要么用 Release 里的 `dsh-agent-chromium-<version>.tgz` 安装，
  要么把构建放进 sidecar 目录（见下一条）。

- **无头用的是裸 `--headless`，不是 `--headless=new`。** Chromium 109 早于新模式：
  它会静默忽略 `--headless=new` 并打开一个真实窗口，看起来就跟二进制坏了一样。
  裸 `--headless` 在 109 上是旧无头、在 132+ 上是新无头，一种写法两边都能用。
- **换浏览器**就是替换 `chromium/` 再重新打包，tarball 跟着变大变小。若想让包保持
  小体积，就把构建放到 `%LOCALAPPDATA%\dsh-chromium\chromium\` 并删掉包里的
  `chromium/`——解析器对这两个位置一视同仁。

## `/dsh-chromium` 命令

一个面向人的命令，刻意**不做成**工具：它在交接（handoff）封锁所有工具时依然可用，
所以坐在键盘前的人永远有路可退。

```
/dsh-chromium            # 状态（默认）：谁在驾驶、用的哪个二进制、有哪些标签
/dsh-chromium start
/dsh-chromium stop       # 经过校验的优雅关闭
/dsh-chromium takeover   # 从 agent 手里夺回浏览器
/dsh-chromium tabs
/dsh-chromium browser    # 用的哪个 Chromium、来源是什么
```

## 人工介入：交接（hand-off）

浏览器**默认是有头的**（`headless: false`），因为可见的窗口正是全部意义所在：人可
以在里面登录、过验证码、确认一笔支付。内置一份浏览器并不改变这一点。

`dsh_chromium_handoff` 把"换人"这件事显式化，而不是靠抢鼠标：

| 调用 | 效果 |
|---|---|
| `op=handoff` + `note` | agent 停止动作；页面顶部出现横幅；**其它所有工具一律拒绝**，直到控制权交回 |
| `op=handoff` + `until`（CSS 选择器）或 `untilExpression`（JS） | 同上，然后阻塞等人类给出的条件成立，返回 `resolved` |
| `op=takeover` | 恢复 agent 控制并清掉横幅 |
| `op=status` | 报出当前是谁在驾驶 |

`dsh_chromium_status` 也会打印 `handoff : THE USER IS DRIVING since …`。

两个有意为之的限制：

- **无头模式下，没有释放条件的交接会被拒绝。** 没有窗口可操作、也没人能按
  takeover，那会把所有工具锁死。带 `until` 的等待在无头下仍然允许，因为那一次调
  用自己会结束。
- **等待永远会释放。** 超时后 agent 拿回控制权并得到 `resolved: false`，而不是就
  那么卡在一个已经走开的人后面。

## 当 profile 被残留浏览器占着

Windows 没有 Chrome profile 的 singleton 文件，所以上一次运行遗留的浏览器会堵死
后续每一次启动，而 Chrome 对此只报一句"没有调试端口"。启动失败后，本插件会读取
进程命令行，找出 **`--user-data-dir` 指向本插件自己的 profile 的那个根进程**，只
终止那棵 pid 树，然后重试启动一次。这个事件记为 `profile-locked`，会出现在
`dsh_chromium_status` 的 `recent events` 里。使用其它 profile 的浏览器——包括用户
自己的 Supermium——永远匹配不上，也永远不会被动到。

## 该用哪条下载通道

| 资源 | 通道 |
|---|---|
| 点击即开始保存的链接或按钮（发布附件、导出文件） | `event`——传 `ref`/`selector`，或者附件的 `url` |
| 返回 `302` 跳去其它主机的附件地址（GitHub releases） | `event` 配那个 `url`；导航会以 `ERR_ABORTED` 中止，那正是下载开始的信号 |
| 页面内联渲染的 PDF/文本/JSON | `fetch`——它在页面里执行，自带该标签的 cookie |

`fetch` 通道读不了不带 CORS 头的跨源重定向，所以在 GitHub 附件上必然失败；现在它会
明说这一点并指向 `event`。懒加载列表（比如 GitHub 的 "Assets"）必须先展开、重新快
照，那些控件才会存在。

## 回滚

在**设置 → 插件**里关掉该 bundle，或者用 `plugin_manager` 的 `set_bundle`
（`target: dsh-agent-chromium`、`enabled: false`）。停用只关不卸，重新启用时无需下载。

上一套工具集 `dsh-browser-cdp` 是另一个独立的 bundle，不受本插件影响。

## 许可证

本项目采用 BSD 3-Clause 许可证，全文见 [LICENSE](LICENSE)。包内附带的
ungoogled-chromium 109 使用其各自的上游许可证（Chromium 为 BSD 3-Clause，并带有
若干第三方组件许可条款）。
