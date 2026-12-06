# 2 / 4 / 5 功能补齐

本轮保持纯 CLI、TypeScript + 可选 Rust；不加入 Go、工作台 GUI、常驻 HTTP/MCP 服务，不修改官方 IDE 安装文件。

## 已实现

| 项目 | CLI 能力 | 边界 |
|---|---|---|
| 2：隔离运行时生命周期 | `runtime launch --devtools-launcher native`，新 profile、真实 AppID 验证、前台目标重新发现、期限/Ctrl+C 清理 | 登录、打开已有本地项目仍需用户；不是独立 WMPF 或微信客户端宿主 |
| 2：观察重连 | `cdp console/events/scripts`、`network capture --reconnect` | 精确 URL/可选 AppID，只读、有界分段；不重放业务/脚本，不补全历史 |
| 4：托管 Userscript | `userscript install/unload/watch`，文件/store 热重载、托管资源还原 | 只恢复 `api` 托管修改，不保证任意副作用；不跨目标重放 |
| 4：动态路由 | `route map`，页面栈确认关系和导航请求分开 | 没有页面模型的小游戏不可用；不能穷尽所有路线 |
| 5：文件级进度 | `unpack --progress`，逐条目提取、实际写入/复制计数；下载衔接转发 | parse 按任务；各阶段独立，不伪造全流程百分比 |
| 5：应用宝上架 | `app <AppID> --listing`，固定详情接口、精确身份/status/type 校验 | 仅该应用宝渠道；未知/错误非零，不当未上架；不证明运行 |

用法与恢复边界见 [运行时 CLI](RUNTIME-CLI.md) 和 [扩展命令](CLI-EXTENSIONS.md)。新增原生组件需按顺序应用 [基础与增量补丁](../patches/README.md)。

## 验证分层（2026-12-06，Asia/Shanghai）

- TypeScript 类型检查、构建、Prettier 全量检查通过。
- 完整回归 **89/89 通过**；本轮新增 11 项协议/VM/子进程夹具测试。覆盖脚本恢复/热重载、属性外部改写拒绝覆盖且继续其他清理、路由请求与确认分离、只读目标重建重连（包括脱敏前 query 的精确身份）、错误 AppID 在执行前拒绝、文件进度、上架详情成功/失败/未知、原生进程与 profile 清理。
- 两份 Rust 补丁在独立临时 Git index 上按顺序干净应用，三份 listing 文件与本机实现一致。Release CLI 构建成功；catalog 搜索归一化 2 项测试、listing 归一化 1 项测试通过，三个 listing 文件 rustfmt 检查通过。外部仓库全量格式检查仍有既有文件差异，不为本轮功能改写其他模块。
- 真实《咸鱼要战斗》主包：**1,674 个 archive entries**；只提取落盘 **1,674 文件**，逐一与解密后的包内字节比对一致。解析还原实际落盘 **1,810 文件**，write 计数与磁盘一致。两种流程均拒绝已有输出，未产生写入完成进度；stdout 为单份 JSON。
- 独立凭据副本单次真实应用宝详情查询：`state=listed`、`catalogPresent=true`、`status=1`、`gameType=2`。没有启动或申请游戏登录票据；不发布账号、原始响应或日志。
- 本轮原生 IDE 共启动三次，均在等待已验证游戏目标时超时；每次均确认只关闭自有实例、端口释放、临时 profile 删除。第二轮的本地项目 AppID 与原游戏不一致，未向错误目标注入脚本；不能把“看到窗口/已登录”当作原游戏验收。用户随后允许辅助功能/自动化操作并在第三个新实例登录。通过正常菜单/可见“导入”入口和原生目录选择器操作测试副本，界面提示 **“登录用户不是该小程序的开发者”**。副本恢复原 AppID，没有改身份、点击创建、上传应用或绕过校验；没有得到已验证的 Game Webview。

本轮真实托管脚本热重载/卸载、真实目标重建重连、真实小程序动态路由验收仍需身份匹配且可运行的授权项目（或明确批准使用自己有权限的沙箱项目，另行标注非原 AppID 验收）。旧版的 [真实游戏测试](GAME-REALTEST.md) 和 [原生 CDP 12 项测试](CDP-NATIVE.md) 是历史证据，不自动算作本轮新版全部通过。原始游戏/凭据 SHA256 与权限基线核对通过；本轮临时副本在保存脱敏结果后清理。

## 复测

`test/lifecycle-realgame.ts` 不计入 `npm test`，必须显式 `--yes`；使用 `test/realgame.ts --prepare` 创建的独立工作区，不用替代项目或 mock 冒充真实数据。

```bash
# 先准备独立游戏/账号副本，真实账号文件只在副本内使用
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --prepare \
  --game /path/to/authorized-game --original-account /path/to/account \
  --appid wx1234567890abcdef --yes

# 将上一步返回的 workspace 设为 W；仅在副本按需配置开发阶段域名校验
node -r tsx/cjs -r tsconfig-paths/register test/lifecycle-realgame.ts \
  --workspace "$W" --phase progress --yes
wxapkg runtime launch --devtools-launcher native --project "$W/runtime-game" \
  --port 19542 --startup-timeout 600 --seconds 300 --yes --json
# 用户登录并打开已有项目；不要更改 AppID。另一个终端取得已验证的游戏 target
node -r tsx/cjs -r tsconfig-paths/register test/lifecycle-realgame.ts \
  --workspace "$W" --phase native --endpoint http://127.0.0.1:19542 --target <game-id> --yes
# 收尾时让 launch 自行关闭，再核对原始输入基线
node -r tsx/cjs -r tsconfig-paths/register test/realgame.ts --workspace "$W" --phase verify
```

原游戏、原凭据、参考仓库和用户文档均保留。脱敏结果保存后清理本轮临时输出及凭据副本；不自动提交或推送。
