# 运行时 CLI：CDP 与官方开发者工具

实现使用 TypeScript 与 `ws`，原生下载扩展仍是 Rust；不使用 Go，不打包 Electron、工作台界面或常驻 HTTP/MCP 服务。只处理你拥有或获授权的项目与运行目标。

## 三种连接协议

| 入口                       | 协议                                | 用途                                                       |
| -------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| `--protocol cdp`（默认）   | 标准 CDP，数字请求 ID               | 已有的本地 Node/Chromium 等授权调试目标                    |
| `--protocol devtools`      | 官方自动化 WebSocket，UUID 请求 ID  | 微信开发者工具的 `auto` 入口；不是裸 CDP                   |
| `--protocol devtools-game` | 官方小游戏 GameDriver，UUID 请求 ID | 小游戏求值通过 `Tool.invokeGameMethod`；不是小程序页面接口 |

只允许数字 loopback `127.0.0.1` 或 `[::1]`，不允许远程地址、用户凭据、query、fragment 或 HTTP 重定向。HTTP discovery 返回的 WS 必须同地址、同端口；多个目标必须明确 `--target`。WS 不压缩、单消息最大 8 MiB，单请求 2 MiB，最多 128 个待处理请求。

`devtools` 用 `App.callFunction` 求值，官方宿主等待其返回的 Promise；表达式中需要多条语句时显式写 IIFE。CDP 方法通过 `App.CDPEnable` / `App.CDPCommand` 桥接，事件从 `App.CDPEvent` 转换。`--devtools-target default|miniProgram|detailPage` 默认 `default`，与官方 SDK 默认路由一致；不会偷偷切换宿主。接口可用性由 IDE、基础库和当前模拟器决定，某个入口存在不代表桥接支持全部域。

`devtools-game` 的求值由 `Tool.invokeGameMethod({method:"evaluate",data:{functionDeclaration,args}})` 执行；要求返回 `status:0`，失败详情不回显。小游戏可能没有页面、fetch 或可用的 App CDP 桥接，GameDriver 求值成功不表示这些能力可用。

## 宿主启动、连接与关闭

```bash
wxapkg runtime discover --json
# 可选：只探测最多 20 个微信进程拥有的 loopback 监听端口
wxapkg runtime discover --probe --json

# 官方 CLI 默认 /Applications/wechatwebdevtools.app/Contents/MacOS/cli
wxapkg runtime launch --project /path/to/authorized-test-project --port 9420 --seconds 300 --yes --json
# 项目确实需要信任时才明确加 --trust-project

# 在另一个终端执行；launch 的前台生命周期结束即关闭该项目
wxapkg runtime status --endpoint ws://127.0.0.1:9420 --protocol devtools --json
wxapkg cdp eval --endpoint ws://127.0.0.1:9420 --protocol devtools --expression '6*7' --yes --json
wxapkg runtime close --project /path/to/authorized-test-project --endpoint ws://127.0.0.1:9420 --protocol devtools --yes --json

# 新版官方 IDE 的小游戏持久自动化入口；CLI 本身仍为有限前台进程
wxapkg runtime launch --project /path/to/authorized-game --devtools-launcher agent --port 9420 --seconds 300 --yes --json
wxapkg cdp eval --endpoint ws://127.0.0.1:9420 --protocol devtools-game --expression '6*7' --yes --json

# 原生 CDP：始终创建全新临时登录目录，只拥有本次启动的进程
wxapkg runtime launch --devtools-launcher native --project /path/to/isolated-local-game \
  --port 19542 --startup-timeout 600 --seconds 300 --yes --json
# 另一个终端，在看到 ready 状态后连接；login/open 项目仍需用户在隔离 IDE 完成
wxapkg cdp targets --endpoint http://127.0.0.1:19542 --json
wxapkg runtime status --endpoint http://127.0.0.1:19542 --target <game-id> --app-id wx1234567890abcdef --json
```

`launch` 默认调官方 `auto --project --auto-port`；明确 `--devtools-launcher agent` 时调用 `agent start`，不调用 Agent 聊天/LLM 功能。根据项目 compileType 选择 `devtools` 或 `devtools-game`。只在指定的有效项目内运行，不自动生成/修改 `project.config.json`，不自动信任项目。需自行完成官方登录、服务端口授权和编译。

正常结束优先通过已连接项目的 `Tool.close` 关闭，Ctrl+C 尝试重连本次启动的端口执行关闭；无法连接时才尝试官方项目范围的 CLI 关闭。还会等待自动化端口释放；不能确认则非零失败，不仅凭官方 CLI 退出码宣称成功。实测新版 `close --project` 可能退出后仍有端口，旧 `--close` HTTP 入口则因参数不兼容返回 code 31，因此不把它们当成可靠的关闭确认。硬杀 CLI、系统故障仍可能留下项目，请手动检查，不使用全局 quit 或杀 IDE 进程。

独立 `runtime close` 要求明确指定该项目的自动化 WS 与协议，经 `Tool.close` 响应和端口释放后报告 `cleanupConfirmed`。用户须确认 endpoint 对应所选 project；不猜测其他窗口的端口，也不从默认端口自动关闭项目。CLI 客户端仅连接 loopback，但不能改变外部 IDE 的监听地址：本次官方 Agent 服务实测监听通配地址，请勿向不可信网络暴露其端口。

`--devtools-launcher native` 是另一条隔离生命周期：验证 browser CDP 的启动参数确实属于本次临时 profile，再选唯一 Game Webview 并通过 `wx.getAccountInfoSync` 校验项目真实 AppID。非小游戏项目必须明确 `--target-url`，不猜 IDE 页。`--native-devtools` 可指定已安装官方 Electron（或显式测试适配器）。项目配置不自动修改；即使带 `--project`，官方 Electron 也可能只打开首页，仍须登录、打开已有本地项目并自行确认信任/权限。

原生 launch 在前台有界轮询，目标丢失/重建时输出 `target-lost/reconnected` 状态并重新校验身份，但**不重新注入脚本或重放请求**。期限结束或 Ctrl+C 后，优先只对自己验证的 browser 执行 `Browser.close`，随后仅向自己 spawn 的 ChildProcess 发信号；确认退出和端口释放才删除 profile。清理不确认则失败并保留私有 profile，不碰常规 IDE。原生实例由 launch 前台进程负责关闭；独立 `runtime close` 仍只用于上述官方自动化项目，不支持对任意原生端口执行全局退出。

`status` 区分 `automationConnected` 与 `ready`：仅 WS/`Tool.getInfo` 连通不表示应用代码可以执行；`ready` 也仅是求值上下文可用，不代表游戏已进入画面。未就绪返回非零与固定脱敏原因，不输出官方原始错误或日志。普通观察最多 300 秒，launch 最多 3600 秒，默认 10 秒；`--timeout` 默认 15 秒。

`discover` 只读进程名和监听端口，不读取进程 argv、会话密钥、账号文件或聊天数据；不修改 debug flags、不 patch/注入微信进程。非 macOS 暂不枚举微信进程。监听端口不是 CDP 证据；**独立 macOS WMPF 宿主和微信真实客户端 CDP 接入尚未实现**。

## macOS 官方 IDE 原生 CDP（已用真实游戏验证）

官方 `App.CDPEnable` 桥接不可用时，可显式启动一个**独立临时 profile** 的已安装 IDE，连接其 Chromium 原生 CDP。仍使用 `--protocol cdp`，不是新的自动化协议；工具不打包或修改 Electron。

```bash
PROFILE=$(mktemp -d "${TMPDIR:-/tmp}/wxapkg-ide-profile.XXXXXX")
chmod 700 "$PROFILE"
/Applications/wechatwebdevtools.app/Contents/MacOS/Electron \
  --user-data-dir="$PROFILE" \
  --remote-debugging-address=127.0.0.1 --remote-debugging-port=19532 \
  --enable-automation --project /path/to/isolated-local-game

# 另一个终端：只读发现已存在的官方 IDE 端口，不自动开启端口
wxapkg runtime discover --include-devtools --probe --json
wxapkg cdp targets --endpoint http://127.0.0.1:19532 --json
wxapkg cdp contexts --endpoint http://127.0.0.1:19532 --target <game-target-id> --json
wxapkg cdp console --endpoint http://127.0.0.1:19532 --target <game-target-id> \
  --seconds 20 -o ./game-console.json --json
wxapkg network capture --endpoint http://127.0.0.1:19532 --target <game-target-id> \
  --seconds 20 -o ./game-network.json --json
```

需自行在隔离 IDE 登录，**打开已有本地项目**，不要走创建/绑定/上传应用表单。若命令行项目参数没有直接打开，可通过 IDE 的已有本地项目列表打开该目录，并仅信任测试副本；不改 AppID、不伪造开发者身份或绕过授权。若本地打开路径仍被 IDE 拒绝，就停止并使用有权限的项目。

选择 `type=webview` 且 URL 为 `/game/.../gamePage.html` 的真实游戏目标，不能把 entrance/project/nativeview 或 Electron preload 上下文冒充游戏。多个目标不会自动猜选；`--context` ID 在重新编译后会变化。

本次原生 Game Webview 验证了日志、Network、Fetch、脚本、源码和条件断点；**并没有修复旧 App 桥接**。Network 只表示该 Webview 实际浏览器流量，不包含所有后台 `wx.request`。游戏上下文没有可用的 `fetch`，不能使用 preload 的 fetch 宣称游戏网络重放通过。直接 `Page.reload` 曾导致调试目标断开；工具不做自动 reload，只读观察可显式重连，变更操作仍需重新选择目标并确认。

原生调试端口可控制整个隔离 IDE，只绑定 loopback，不转发/暴露端口。不要复用现有 IDE profile 或复制其登录态。官方 `cli` 的默认用户目录不一定指向这个临时 profile，**不要用它的全局 quit 关闭隔离实例**。测试结束只退出这个独立实例，确认其监听端口释放后再删除临时 profile；不要删除原游戏或原凭据。详细证据与重跑方式见 [原生 CDP 实测](CDP-NATIVE.md)。

## CDP 调试

```bash
wxapkg cdp targets --endpoint http://127.0.0.1:9222 --json
wxapkg cdp protocols --endpoint http://127.0.0.1:9222 --target <id> --json
wxapkg cdp contexts --endpoint http://127.0.0.1:9222 --target <id> --json
wxapkg cdp console --endpoint ws://127.0.0.1:9222/<id> --seconds 10 --json
wxapkg cdp events --endpoint ws://127.0.0.1:9222/<id> --filter Network.* --seconds 10 --json
wxapkg cdp scripts --endpoint ws://127.0.0.1:9222/<id> --seconds 10 --json
wxapkg cdp source --endpoint ws://127.0.0.1:9222/<id> --script-id <id> -o ./source.js --json
wxapkg cdp breakpoint --endpoint ws://127.0.0.1:9222/<id> --url file:///path/to/app.js --line 10 --seconds 10 --yes --json
# 只验证断点安装/定位，不暂停游戏
wxapkg cdp breakpoint --endpoint http://127.0.0.1:9222 --target <id> \
  --url https://example.com/game.js --line 0 --condition false --seconds 1 --yes --json
wxapkg cdp send --endpoint ws://127.0.0.1:9222/<id> --method Runtime.enable --params-file ./params.json --yes --json

# 只读观察重连：--target 首次选择后锁定精确 URL，替换目标只接受同 URL
wxapkg cdp console --endpoint http://127.0.0.1:19542 --target <game-id> \
  --app-id wx1234567890abcdef --reconnect --seconds 30 -o ./console.json --json
```

`eval` / `send` / `breakpoint` 需要 `--yes`；`--context` 仅用于标准 CDP。明确拒绝 `Page.getFrameTree` 与 crash 方法。断点为临时断点，结束尝试删除并 disable；`--condition` 最大 4 KiB，`false` 安装测试不等于断点命中或单步。源码仅在指定 script ID 与独占输出文件时写入（最大 4 MiB、0600），不打印源码到 stdout；它不是自动导出全部脚本，结束尝试 disable Debugger。

`contexts` 在最多 1 秒的发现窗口内收集当前 execution context 元数据，结束 disable Runtime；不读取上下文对象。`console` 收集 `Runtime.consoleAPICalled`、`Runtime.exceptionThrown` 和可用的 `Log.entryAdded`，因此包含控制台、异常和资源错误；仅在明确不支持 Log 域时回退到 Runtime。输出有条数及 8 MiB 预算、droppedCount、cleanupConfirmed；不展开 RemoteObject 属性/preview，不获取 objectId 对象，不开启官方全局 App 日志开关。仅被动接收已有 `App.logAdded`，不能替代失效的 Runtime 桥接。

事件在本次连接中接收；原生 Runtime/Log 可能重发部分缓存条目，但不保证历史完整或可检索。自由文本与未知字段无法保证彻底脱敏，分享报告前仍须复核；源码文件也可能包含硬编码凭据，应私有保存。

`--target-url` 是完整精确匹配，不是 substring；`--app-id` 在执行请求前验证实际目标身份。这两个选择器需要 HTTP 原生 CDP discovery；公开 URL 已脱敏，内部仍按原始 URL（包括 query）锁定身份，不能把脱敏 URL 当原始选择器，优先用 `--target`。`--reconnect` 仅支持 HTTP 原生 CDP 的 `console/events/scripts/network capture`，必须指定 `--target` 或精确 `--target-url`，且不能固定 `--context`。最多 20 次重连、8 MiB 合并预算；报告按 `segments` 保留断连前后数据，`partial` 标记缺口，`historyRecovered=false`、`mutationsReplayed=false`。eval/send/断点、拦截、重放与用户脚本明确拒绝自动重连。目标最终不可用则非零失败，不冒充完整采集。

## 网络观察、拦截与重放

```bash
wxapkg network capture --endpoint ws://127.0.0.1:9222/<id> --seconds 10 --json
wxapkg network capture --endpoint ws://127.0.0.1:9222/<id> --seconds 10 --bodies --yes -o ./network.json --json
wxapkg network intercept --endpoint ws://127.0.0.1:9222/<id> --url-pattern '*example.com*' --seconds 10 --yes --json
# 只有显式 --block 才阻断；默认立即放行
wxapkg network intercept --endpoint ws://127.0.0.1:9222/<id> --block --seconds 10 --yes --json
wxapkg network replay --endpoint ws://127.0.0.1:9222/<id> --request-file ./fresh-request.json --yes --json
```

Network/Fetch 域必须由目标支持；不支持时非零失败，不把零观察伪装成功。结束尝试 disable，并报告 `cleanupConfirmed`。避免与其他调试客户端并发操控同一域，CLI 不保存/恢复其他客户端的既有域配置。

不采集请求/响应头。`--bodies` 只返回有界的脱敏 JSON；非 JSON 只列大小和 SHA256。WebSocket 帧也是脱敏 JSON 或摘要。通用 CDP 原始 body/postData/payloadData/scriptSource 不回显。输出清除常见凭据字段，但**未知字段或自由文本无法保证完全脱敏，分享前仍须人工复核**。

重放只接受新的明确参数，例如 `{"url":"https://example.com/api","method":"POST","body":"{}"}`；拒绝含 `[REDACTED]` 的输入，不从捕获结果恢复 Cookie 或账号。使用目标上下文的 fetch、`credentials:omit`、禁止 redirect，响应正文有界；由显式参数指定的请求仍可能改变服务端状态。

## wx API、云函数、用户脚本与路由

```bash
wxapkg capture wxapi --endpoint ws://127.0.0.1:9420 --protocol devtools --seconds 10 --yes --json
wxapkg capture cloud --endpoint ws://127.0.0.1:9420 --protocol devtools --seconds 10 --yes --json
wxapkg capture replay --endpoint ws://127.0.0.1:9420 --protocol devtools --method cloud.callFunction --params-file ./fresh-params.json --yes --json

wxapkg userscript add inspect --file ./inspect.js --json
wxapkg userscript list --json
wxapkg userscript update inspect --file ./inspect.js --json
wxapkg userscript disable inspect --json
wxapkg userscript enable inspect --json
wxapkg userscript get inspect -o ./inspect-copy.js --json
wxapkg userscript run inspect --endpoint ws://127.0.0.1:9420 --protocol devtools --yes --json
wxapkg userscript install inspect --endpoint http://127.0.0.1:19542 --target <game-id> --yes --json
wxapkg userscript unload inspect --endpoint http://127.0.0.1:19542 --target <game-id> --yes --json
wxapkg userscript watch inspect --file ./inspect.js --endpoint http://127.0.0.1:19542 \
  --target <game-id> --seconds 60 --poll-ms 250 --yes --json
wxapkg userscript remove inspect --yes --json

wxapkg route list ./PROJECT --json
wxapkg route list --endpoint ws://127.0.0.1:9420 --protocol devtools --json
wxapkg route navigate --endpoint ws://127.0.0.1:9420 --protocol devtools --url pages/index/index --yes --json
wxapkg route guard --endpoint ws://127.0.0.1:9420 --protocol devtools --allow pages/index --seconds 10 --yes --json
wxapkg route map --endpoint ws://127.0.0.1:9420 --protocol devtools --seconds 30 --yes --json
```

wxapi 只包装已存在的受支持网络与导航方法，cloud 只包装 `wx.cloud.callFunction`。保留 this、callback、Promise 行为，参数在目标侧先脱敏；同 context 的并发 hook 被拒绝。正常结束、异常与 Ctrl+C 尝试还原原函数，结果给出 cleanupConfirmed。进程硬杀、上下文消失或应用自行替换方法时无法保证完全恢复；必要时重新编译临时项目。不是捕获所有 wx API 或所有云端流量。

用户脚本按 ID 本地私有保存、SHA256 校验，最多 20 项，每项 1 MiB，总 JSON 32 MiB。不自动执行；run 保持原有一次性任意脚本语义，不承诺撤销。源码只有 get 指定输出时落盘，其他列表只含元数据。

新增托管 `install/unload/watch`，必须明确目标和 `--yes`。源码在 `async function(api)` 中执行，可用 `api.set(object,key,value)` 保存/恢复属性 descriptor，`api.interval/timeout/listen` 注册可清理资源，`api.onCleanup(fn)` 或返回 cleanup 函数注册还原。install 在目标保留到显式 unload；watch 在有限前台轮询显式 `--file` 或本地 script store（100..5000ms），内容变化先确认卸载旧版再安装新版，disable/remove 或结束时清理。

```js
api.set(globalThis, '__my_probe', 1)
api.interval(() => {}, 1000)
// return () => { /* 自己的额外还原 */ }
```

托管条目使用 nonce/marker 所有权；失败 setup 尝试回滚，卸载后拒绝迟到的异步注册。应用自行更改托管属性或描述符时拒绝覆盖，并继续清理其他可恢复资源；`cleanupConfirmed=false`，不会宣称恢复成功。不恢复 arbitrary side effects（业务请求、未托管修改、外部存储）；硬杀或上下文销毁也不能保证恢复。不在新目标自动重放脚本。并发操控同一 ID/属性或域仍不建议。

离线路由来自 app.json/game.json/app-config.json 声明，不代表实际可访问；运行时 list 获取当前 page stack。导航与临时 allow-prefix guard 需要 `--yes`，不接受 query/fragment 或路径遍历。小游戏可能根本没有页面路由模型。

`route map` 临时包装已有导航 API 并轮询 page stack，保留 this/callback/Promise/task。`nodes/edges` 只来自实际观察到的页面栈变化；请求目标、success/fail 和耗时另存 `requests`，不拿请求成功当确认导航。去除 query/fragment，有界计数与丢弃标记，结束恢复 API；外部替换时不覆盖。它不是完整路由覆盖率或历史地图，短暂变化可能漏采；没有页面模型的小游戏明确不可用。

所有运行时命令目前均输出版本化 JSON（`--json` 可显式标注）；报告默认 stdout，`-o` 独占私有文件，不覆盖已有文件。默认 `--limit 200`，最多 1000；最终报告最大 16 MiB，网络记录预算 8 MiB。不会在后台持续观察。

## 验证范围

- 标准 CDP：已用真实 Node/V8 inspector 验证并发请求和求值；CLI、Network/Fetch、事件、源码、断点、用户脚本、路由及清理另有本地 HTTP/WS/VM 夹具测试。
- 官方开发者工具：只读分析本机 CLI/ASAR 与官方 MIT 自动化 SDK 协议；界面版本为 Stable 2.02.2608060，内部包版本字符串不能当作界面版本。此前临时 tourist 项目（基础库 3.6.6）用于协议兼容测试，不计入真实游戏验收。
- 已下载的《咸鱼要战斗》：隔离真实项目通过 GameDriver 求值、用户脚本、静态 CDN GET（200）、wxapi 捕获与还原、cloud 包装与还原（未调用云函数）；修复插件辅助模块路径并经用户确认进入游戏画面。详见 [真实游戏测试报告](GAME-REALTEST.md)。
- 旧 App 桥接在该基础库仍返回超时/未实现；本次改用隔离官方 IDE 的原生 Chromium CDP，在同一真实游戏通过 12 项补测，包括 91 条日志（2 条错误）、真实静态资源 GET、Fetch 放行、加载脚本源码与条件断点清理，见 [原生 CDP 实测](CDP-NATIVE.md)。不把这个结果算作旧桥接修复或微信客户端实机支持。
- 不将开发者工具测试等同于微信客户端实机调试，也不宣称已覆盖 macOS arm64、Windows、Linux 或所有基础库版本。

本轮隔离原生生命周期、只读重连、托管脚本热重载/卸载、动态路由观察、应用宝校验与文件级进度的验证分层见 [2/4/5 补齐记录](LIFECYCLE-245.md)。协议/VM 夹具不等于真实宿主验收。

尚未实现：独立 macOS WMPF 宿主、微信客户端 CDP 自动开启、非 Cocos/动态资源全量恢复、网络 diff/完整历史检索、跨目标自动重放任意脚本（不作为安全默认行为）。原生 IDE 登录与打开已有项目仍需用户动作；目标重建和动态路由还需更多真实项目验收。
