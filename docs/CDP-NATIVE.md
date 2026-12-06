# macOS 官方开发者工具原生 CDP 实测

日期：2026-12-05。真实样本为已下载《咸鱼要战斗》`wx6df5c33680634e7f` 的隔离副本。macOS x64、Node 24.4.0，官方 IDE Stable 2.02.2608060、基础库 3.6.6，Chromium 136.0.7103.177 / CDP 1.3。

## 连接结论

- 旧官方自动化 WS：`Tool.getInfo` 成功，`App.CDPListProtocol`、三个 target 的 `App.CDPEnable`、`App.enableLog` 仍超时。**旧 App 桥接没有修复**。
- 已安装的官方 Electron 支持独立 `--user-data-dir` 和 loopback `--remote-debugging-port`；无需 patch 安装文件或微信客户端。
- 用户在全新临时 IDE profile 扫码登录。经正常的**打开已有本地项目**路径运行游戏，不创建/绑定/上传应用，不改 AppID、不绕过开发者权限校验。创建表单曾提示非开发者，已取消，不作为测试入口。
- 原生 `/json/list` 暴露真实 `gamePage.html` Webview，可直接使用现有标准 `--protocol cdp`。不需要新建 Go 宿主或专用工作台协议。
- 只读发现新增 `runtime discover --include-devtools --probe`，实测找到只绑定 `127.0.0.1` 的原生 CDP；不探测其他任意 Electron，也不自动启用端口。

## 12 项真实 CLI 测试

所有操作通过真实 CLI 子进程连接真实游戏；不是本地 mock、tourist 小程序或 IDE entrance 的替代测试。

| 范围           | 实测结果                                                                          |
| -------------- | --------------------------------------------------------------------------------- |
| 游戏身份与求值 | `wx` 存在、AppID 与真实副本一致；`6*7=42`                                         |
| 协议域         | `Schema.getDomains` 返回 35 个域，包含 Runtime、Debugger、Network、Log            |
| 上下文         | 4 个 execution contexts；发现窗口结束 disable Runtime                             |
| 加载脚本       | 156 个 `Debugger.scriptParsed`，0 dropped                                         |
| 源码           | 导出真实加载的游戏脚本 1,454,422 bytes；SHA256 校验、0600、已有输出拒绝覆盖       |
| 条件断点       | 真实脚本解析出 1 个 location；`condition=false` 不暂停，删除断点并 disable 成功   |
| 日志/错误      | 8 秒捕获 91 条事件，含 2 条错误；Runtime/Log 清理成功，不展开对象属性             |
| Network        | 共 3 条请求，含真实游戏清单 PNG GET（200），全部 finished、无失败；结束 disable   |
| Fetch          | 仅匹配另一张真实清单 PNG，1 条 requestPaused 自动放行；图片加载成功，结束 disable |

本轮真实错误来自 `Runtime.consoleAPICalled`；未人为触发 exception 或 Log 错误。`Runtime.exceptionThrown` / `Log.entryAdded` 的采集与脱敏另有夹具验证，不能声称本轮真实游戏也出现了这两类事件。

源码 SHA256：`7ec2bf5647949e89a1b6a476b9344606d83f3d36a1326bed117f5f40274e6421`。只保留摘要，不在文档/报告中保存游戏源码、凭据、原始日志或签名 URL。逐项结果见 [脱敏 JSON](CDP-NATIVE.json)。

## 改进与边界

1. `cdp console` 同时接收 console、异常、Log 资源错误；仅在明确不支持 Log 域时回退。输出有界，常见凭据标签/序列化字段脱敏，省略 RemoteObject previews/properties 和内嵌 source map。
2. 新增 `cdp contexts`、`cdp breakpoint --condition`；源码及断点显式 disable，删除失败仍尝试 disable，不把清理失败当成功。
3. 初次直接 `Page.reload` 导致游戏调试目标断开，观察/拦截随后失败（8 passed / 4 failed），并非证明 Network/Log/Fetch 不支持。已保留该失败摘要；退出并重启**同一个隔离 profile**，重新信任副本后，以实际资源清单中的正常匿名 PNG GET 验证，最终 12 passed / 0 failed。不自动重载或猜选新 target。
4. Network/Fetch 只证实该 Webview 的浏览器流量，不等于全部后台 `wx.request`。游戏上下文没有 fetch；Electron preload 中的 fetch 不计作游戏能力，未用它重放业务请求。
5. 条件断点仅验证安装、定位和清理；没有验证命中、暂停、单步。日志读取成功不代表修复了游戏原有 404 / spriteFrame 业务错误。
6. 未购买、发消息、主动重放业务/云写调用。原游戏和原下载凭据只读；仅测试副本补辅助模块、关闭开发阶段域名校验。自由文本不能保证完全脱敏，分享前须复核。
7. 不是微信客户端实机 CDP、独立 macOS WMPF 宿主或全平台兼容验收。工具仍是 TypeScript + Rust、纯 CLI；IDE 是用户明确启动的外部可见宿主。

## 显式重跑

先按 [原真实测试](GAME-REALTEST.md) 的 `test/realgame.ts --prepare` 创建新工作区，保持原 AppID。必要的副本修改与资源访问需明确授权。按 [运行时 CLI](RUNTIME-CLI.md#macos-官方-ide-原生-cdp已用真实游戏验证) 启动全新 profile、手动登录并打开已有项目，然后：

```bash
W=/absolute/new/game-realtest-workspace
npm run build
# 清单仅离线推导，不执行资源下载；私有文件勿提交
(umask 077; wxapkg resources "$W/runtime-game" --dry-run --json > "$W/resource-plan-private.json")
wxapkg cdp targets --endpoint http://127.0.0.1:19532 --json
node -r tsx/cjs -r tsconfig-paths/register test/cdp-realgame.ts \
  --workspace "$W" --endpoint http://127.0.0.1:19532 \
  --target <actual-game-webview-id> --yes
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --workspace "$W" --phase verify
```

测试入口不进入 `npm test`；需要实际游戏、已运行授权目标及至少两张真实 PNG 清单。只观察日志，不人为伪造 console/error；资源请求不改原游戏、不执行云函数、不走创建/上传流程。源码独占输出测试同一工作区不能直接重复覆盖。

测试结束只关闭本轮项目/独立 IDE，确认端口释放及原文件基线一致后删除临时 profile、凭据副本和私有日志/源码；保留本报告与脱敏 JSON。

## 最终回归与清理

- `npm run check`、格式检查、`git diff --check` 通过；`npm test` **78 passed / 0 failed**，其中真实 Node inspector 验证 Log 不支持时的 Runtime 回退，其余协议夹具不计作游戏验收。生产依赖 audit 为 0 漏洞。
- 重建后的真实游戏补测 **12 passed / 0 failed**；另一次针对旧 bundle 的脚本清理字段断言曾失败，重建后已用真实游戏重新验证，不以夹具替代。
- 原游戏及原凭据的 SHA256、文件大小和权限基线一致。原自动化测试端口已释放。
- `Browser.close` 关闭了游戏窗口，但 macOS 仍保留隔离入口进程；再次核验该进程属于本轮临时 profile 后，仅向自己启动的隔离 PID 发送 SIGTERM，确认进程退出和原生端口释放。未退出或终止常规 IDE/微信客户端。
- 确认退出和基线一致后，已删除本轮隔离游戏、临时 IDE 登录态、凭据副本、私有源码及日志；原游戏、原登录凭据和用户文档保留。打包预览不包含私有测试文件。
