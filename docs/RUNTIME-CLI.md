# 运行时 CLI：CDP 与官方开发者工具

实现使用 TypeScript 与 `ws`，原生下载扩展仍是 Rust；不使用 Go，不打包 Electron、工作台界面或常驻 HTTP/MCP 服务。只处理你拥有或获授权的项目与运行目标。

## 两种连接协议

| 入口 | 协议 | 用途 |
| --- | --- | --- |
| `--protocol cdp`（默认） | 标准 CDP，数字请求 ID | 已有的本地 Node/Chromium 等授权调试目标 |
| `--protocol devtools` | 官方自动化 WebSocket，UUID 请求 ID | 微信开发者工具的 `auto` 入口；不是裸 CDP |

只允许数字 loopback `127.0.0.1` 或 `[::1]`，不允许远程地址、用户凭据、query、fragment 或 HTTP 重定向。HTTP discovery 返回的 WS 必须同地址、同端口；多个目标必须明确 `--target`。WS 不压缩、单消息最大 8 MiB，单请求 2 MiB，最多 128 个待处理请求。

`devtools` 用 `App.callFunction` 求值，官方宿主等待其返回的 Promise；表达式中需要多条语句时显式写 IIFE。CDP 方法通过 `App.CDPEnable` / `App.CDPCommand` 桥接，事件从 `App.CDPEvent` 转换。`--devtools-target default|miniProgram|detailPage` 默认 `default`，与官方 SDK 默认路由一致；不会偷偷切换宿主。接口可用性由 IDE、基础库和当前模拟器决定，某个入口存在不代表桥接支持全部域。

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
wxapkg runtime close --project /path/to/authorized-test-project --yes --json
```

`launch` 调官方 `auto --project --auto-port`，只在指定的有效项目内运行，不自动生成/修改 `project.config.json`，不自动信任项目。需自行完成官方登录、服务端口授权和编译。启动等待有上限；正常结束、异常或 Ctrl+C 会尝试官方 `close --project`，不退出其他项目或整个开发者工具。硬杀 CLI、系统故障或官方 close 失败不能保证关闭，应手动检查。

`status` 区分 `automationConnected` 与 `ready`：仅 WS/`Tool.getInfo` 连通不表示小程序代码可以执行。未就绪返回非零与固定脱敏原因，不输出官方原始错误或日志。普通观察最多 300 秒，launch 最多 3600 秒，默认 10 秒；`--timeout` 默认 15 秒。

`discover` 只读进程名和监听端口，不读取进程 argv、会话密钥、账号文件或聊天数据；不修改 debug flags、不 patch/注入微信进程。非 macOS 暂不枚举微信进程。监听端口不是 CDP 证据；**独立 macOS WMPF 宿主和微信真实客户端 CDP 接入尚未实现**。

## CDP 调试

```bash
wxapkg cdp targets --endpoint http://127.0.0.1:9222 --json
wxapkg cdp protocols --endpoint http://127.0.0.1:9222 --target <id> --json
wxapkg cdp console --endpoint ws://127.0.0.1:9222/<id> --seconds 10 --json
wxapkg cdp events --endpoint ws://127.0.0.1:9222/<id> --filter Network.* --seconds 10 --json
wxapkg cdp scripts --endpoint ws://127.0.0.1:9222/<id> --seconds 10 --json
wxapkg cdp source --endpoint ws://127.0.0.1:9222/<id> --script-id <id> -o ./source.js --json
wxapkg cdp breakpoint --endpoint ws://127.0.0.1:9222/<id> --url file:///path/to/app.js --line 10 --seconds 10 --yes --json
wxapkg cdp send --endpoint ws://127.0.0.1:9222/<id> --method Runtime.enable --params-file ./params.json --yes --json
```

`eval` / `send` / `breakpoint` 需要 `--yes`；`--context` 仅用于标准 CDP。明确拒绝 `Page.getFrameTree` 与 crash 方法。断点为临时断点，结束尝试删除。源码仅在指定 script ID 与独占输出文件时写入（最大 4 MiB），不打印源码到 stdout；它不是自动导出全部脚本。事件只观察连接后的事件，报告条数上限与 droppedCount，不恢复历史。console 同样需要 Runtime 桥接支持，不擅自改变官方全局日志开关。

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

不采集请求/响应头。`--bodies` 只返回有界的脱敏 JSON；非 JSON 只列大小和 SHA256。WebSocket 帧也是脱敏 JSON或摘要。通用 CDP 原始 body/postData/payloadData/scriptSource 不回显。输出清除常见凭据字段，但**未知字段或自由文本无法保证完全脱敏，分享前仍须人工复核**。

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
wxapkg userscript remove inspect --yes --json

wxapkg route list ./PROJECT --json
wxapkg route list --endpoint ws://127.0.0.1:9420 --protocol devtools --json
wxapkg route navigate --endpoint ws://127.0.0.1:9420 --protocol devtools --url pages/index/index --yes --json
wxapkg route guard --endpoint ws://127.0.0.1:9420 --protocol devtools --allow pages/index --seconds 10 --yes --json
```

wxapi 只包装已存在的受支持网络与导航方法，cloud 只包装 `wx.cloud.callFunction`。保留 this、callback、Promise 行为，参数在目标侧先脱敏；同 context 的并发 hook 被拒绝。正常结束、异常与 Ctrl+C 尝试还原原函数，结果给出 cleanupConfirmed。进程硬杀、上下文消失或应用自行替换方法时无法保证完全恢复；必要时重新编译临时项目。不是捕获所有 wx API 或所有云端流量。

用户脚本按 ID 本地私有保存、SHA256 校验，最多 20 项，每项 1 MiB，总 JSON 32 MiB。不自动执行、不自动 reload 注入/热重载；run 明确选择目标并需 `--yes`。源码只有 get 指定输出时落盘，其他列表只含元数据。用户脚本本身可有持久副作用，CLI 不替你撤销任意脚本。

离线路由来自 app.json/game.json/app-config.json 声明，不代表实际可访问；运行时 list 获取当前 page stack。导航与临时 allow-prefix guard 需要 `--yes`，不接受 query/fragment 或路径遍历。小游戏可能根本没有页面路由模型。

所有运行时命令目前均输出版本化 JSON（`--json` 可显式标注）；报告默认 stdout，`-o` 独占私有文件，不覆盖已有文件。默认 `--limit 200`，最多 1000；最终报告最大 16 MiB，网络记录预算 8 MiB。不会在后台持续观察。

## 验证范围

- 标准 CDP：已用真实 Node/V8 inspector 验证并发请求和求值；CLI、Network/Fetch、事件、源码、断点、用户脚本、路由及清理另有本地 HTTP/WS/VM 夹具测试。
- 官方开发者工具：只读分析本机 36.6.0 的 CLI/ASAR 与官方 MIT 自动化 SDK 协议；实机临时 tourist 项目（基础库 3.6.6）已验证 CLI launch/close、auto/WS、Tool.getInfo、App.callFunction、当前页面、10 个 wx 方法的临时 hook、导航成功记录与原函数还原。发现并修正外层 async/await 兼容问题。未实机调用云函数或对外业务重放。
- 该基础库的 `App.CDPEnable` 返回 `unimplemented`，因此标准 CDP 桥接的网络、源码和断点功能**未在此官方宿主实测通过**；夹具通过不能替代宿主支持。
- 不将开发者工具测试等同于微信客户端实机调试，也不宣称已覆盖 macOS arm64、Windows、Linux 或所有基础库版本。

尚未实现：独立 macOS WMPF 宿主、微信客户端 CDP 自动开启、非 Cocos/动态资源全量恢复、应用宝上架校验、文件级解包进度、网络 diff/完整历史检索、用户脚本自动热重载。
