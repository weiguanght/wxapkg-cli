# 《咸鱼要战斗》真实 CLI 验证

日期：2026-12-05。环境：macOS x64、Node 24.4.0，官方开发者工具 Stable 2.02.2608060、基础库 3.6.6。工具保持 TypeScript + Rust、纯 CLI；显式运行时测试调用外部官方模拟器，不新增 Go、工作台或常驻服务。

后续同一真实游戏的隔离官方 IDE **原生 CDP** 补测通过，见 [原生 CDP 实测](CDP-NATIVE.md)。本报告的旧 App 桥接 blocked 与早期失败记录保留，不将新通道成功回填成旧通道已修复。

## 样本及安全范围

- 真实已下载游戏 `wx6df5c33680634e7f`：2398 文件、206,752,676 bytes，35 个 wxapkg（34 宿主包、1 外部插件），28 个声明分包。6 个主包变体中选择文件数最多的主包进行还原。
- 测试只在独立游戏/缓存/凭据副本内写入。原游戏、原登录凭据、参考仓库、分析文档、用户的报错文档保持不动。
- 经用户允许访问正常资源服务、使用现有独立扫码授权；未重新扫码，未购买、发消息或主动重放游戏业务/云写请求。账号删除仅测第二份凭据副本。
- 本报告与 JSON 仅保留计数、状态及校验摘要，不包含凭据、签名 URL、原始日志或游戏源码。单元夹具通过不算真实游戏通过。

## 真实结果

| 范围            | 结果及边界                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 扫描            | 原目录发现 35 包、主包 6；系统微信缓存扫描发现 48 包与 1 个 game cache，包含目标游戏。修复了下载重命名包按文件名漏识别主包的问题。                                              |
| 包信息/解包     | 35 包共 6764 entries；最大主包 1674 entries。原始提取、主包与 28 分包还原通过；已有输出拒绝覆盖。                                                                               |
| 真实 gamecaches | 从系统微信缓存的隔离副本恢复 234 文件，逐文件 SHA256 全部匹配，0 skipped。                                                                                                      |
| 本地工具        | analyze、API/疑似密钥脱敏、规则 CRUD、索引重建/查询、离线搜索、userscript CRUD、doctor、任务摘要、诊断 ZIP 的哈希/0600/拒绝覆盖通过。                                           |
| 在线搜索/详情   | 微信搜索返回 5 项、应用宝 7 项，两者含目标；搜索缓存命中；真实元信息及 original ID 解析通过。不是穷尽搜索或上架验证。                                                           |
| 默认发布版下载  | 默认 version 0 经服务端清单返回 version 6，36 个宿主 artifacts、原生清单含外部插件共 37 项，失败 0，28 分包无缺失。资源清单 379 项、complete=true；不表示未知动态资源也已穷尽。 |
| 续跑/损坏修复   | 36 宿主 artifacts 全复用、0 新下载；损坏一个包后 35 复用 + 1 重下载，SHA256 恢复原值。错版本 resume 被拒绝。                                                                    |
| 批量下载        | 同一个 AppID 输入两遍，去重为 1 目标并复用 36 项；不是多个不同游戏的批量实测。                                                                                                  |
| 静态资源修复    | 删除副本中一个真实 PNG 后成功下载恢复，SHA256 一致，其余 378 项已有。                                                                                                           |
| 账号管理        | 隔离账号 status/list/select；第二份凭据删除需确认，确认后目标消失。未导入微信客户端/IDE 账号。                                                                                  |
| 小游戏运行时    | `agent start` + GameDriver 求值与用户脚本通过；静态 CDN `wx.request` GET 为 200，观察捕获成功调用且结束还原；cloud 包装/还原通过，真实云调用数为 0。                            |
| 游戏画面        | 初次卡启动页。修复隔离副本依赖、关闭副本开发域名校验并重启后，**用户确认已进入游戏画面**；不是仅凭 ready=true 推断。未验收付费、战斗或线上账号业务。                            |
| 生命周期        | `Tool.close` 得到响应后等待自动化端口释放，有限前台 launch 的真实清理通过；不用全局 quit 或杀 IDE。                                                                             |

原始离线阶段 39 passed / 1 not-applicable；初次在线阶段 14 passed / 2 failed / 1 not-applicable；默认发布版补测 5 passed；修复后运行时阶段 10 passed / 8 blocked / 5 not-applicable。后续插件还原、画面确认、生命周期与原文件校验是独立补测，见 JSON 汇总，不能把不同阶段机械合并成“所有功能通过”。

## 实测发现与修复

1. 下载器重命名的 wxapkg 不能仅按 `__APP__.wxapkg` 判断。扫描现在只读有界 archive index（最多 16 MiB），按实际包类型识别；加密/未知包回退原文件名规则。
2. 小游戏不使用小程序的 `App.callFunction` 页面求值路径。新增 `devtools-game`，通过官方 `Tool.invokeGameMethod` 执行求值，校验返回状态并隐藏原始后台错误。
3. 部分平台生成的插件模块引用 `../@swc/runtime/_instanceof`，辅助模块却恢复在根 `@swc/runtime`。还原器现在为缺失的插件命名空间复制**确实存在且精确匹配**的 SWC/Babel runtime 辅助模块，包含静态传递依赖；不覆盖已有文件、不猜测业务模块、不执行源码。真实主包重新解包后，2 个补齐模块与根模块逐字节一致。
4. 副本 `urlCheck=false` 解决开发阶段域名校验拒绝。此设置只在获许可的测试副本修改，工具不会自动关闭原项目校验，不变更 AppID/服务端权限。统计 SDK 的账号标识警告不通过索取或伪造标识解决。
5. 官方 CLI 的退出码不是关闭证据。新版 v2 close 存在未等待问题，legacy close 又与当前 HTTP 参数不兼容。正常清理优先使用本项目的 `Tool.close`，并检查端口释放；无法确认则失败。

## 未通过 / 无条件实测

- **指定非零 version=6 的下载与 resume 仍失败**：走 identity/batchget 通道时报告 version 0，仅有主包、84 项 network_failed，缺 28 分包；完整性为 false、非零退出。默认发布版通道成功并不等于修复了版本固定通道。本轮未改原生版本协议，未反复重试这批失败请求。
- 官方小游戏 App CDP 桥接超时：protocols、console、scripts、events、Network/Fetch 及无真实 script ID 的源码/断点测试为 blocked。GameDriver 求值成功不解除这些限制。
- 真实小游戏没有页面路由，route navigate/guard 为 not-applicable；不拿临时小程序代替。
- 没有真实 Chromium NetLog 导出，NetLog 为 not-applicable；没有 fetch，不主动找业务接口重放；不执行未知云函数/云写操作。
- 官方 `dumpUI` 未提供可用场景树，不能以它证明完整游戏启动；画面结论来自用户确认。
- 新扫码登录、本机微信客户端 CDP、独立 macOS WMPF 宿主、非 Cocos/未观测动态资源的全量恢复仍未通过本游戏测试。

## 重跑方式（显式 opt-in）

`test/realgame.ts` 不进入 `npm test`，不使用 mock 服务。该脚本针对本报告的游戏样本数量/分包作断言，不能当作任意游戏通用验收器。每轮使用新工作区；同一工作区的独占输出测试不保证重复执行成功。

```bash
npm run build
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --prepare \
  --game /path/to/咸鱼要战斗 --original-account /path/to/authorized-account \
  --appid wx6df5c33680634e7f --game-cache /path/to/actual/usr/gamecaches --yes
# 上一步 JSON 返回私有 workspace；没有真实 cache 时可省略 --game-cache
W=/absolute/new/game-realtest-workspace
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --workspace "$W" --phase offline
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --workspace "$W" --phase online --yes
# online 已包含默认版本下载、resume、损坏修复与去重；无需再重复下载

# prepare 已补齐可精确匹配的辅助模块；检查副本配置/官方登录。
# 只在明确许可后修改副本域名校验。
wxapkg runtime launch --project "$W/runtime-game" --devtools-launcher agent \
  --port 9420 --seconds 300 --trust-project --yes --json
# 另一个终端；必须显式指定刚启动的真实游戏 endpoint
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --workspace "$W" \
  --phase runtime --endpoint ws://127.0.0.1:9420 --yes
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --workspace "$W" --phase verify
```

`--prepare` 复制并记录私有基线，复制时排除 `.platform`/`.DS_Store`，用同一恢复逻辑补齐副本的缺失编译辅助模块；缺项目配置时仅在副本生成小游戏配置。不调用登录或更改原配置。凭据副本私有权限，基线不输出。此准备入口已用原游戏/独立凭据实测，原文件校验通过。runtime 的 CLI readiness 与用户画面确认分别记录。

测试结束先确认观察还原、项目关闭和端口释放，再删除独立工作区及私有日志；留下本报告和脱敏 [JSON 汇总](GAME-REALTEST.json)。不要提交原始 manifest、基线、凭据副本或游戏源码。
