# 纯 CLI 扩展命令

以下离线与下载命令不启动 GUI、HTTP/MCP 服务或常驻后台进程。源码安装可以将 `wxapkg` 替换成 `npm start --`。运行时工具同样是纯 CLI，但显式 `runtime launch` 会调用外部官方开发者工具，可能打开模拟器窗口，见 [运行时 CLI](RUNTIME-CLI.md)。

## 索引、搜索与应用详情

```bash
# 默认扫描系统微信缓存，不联网、不移动游戏文件
wxapkg index rebuild --json
wxapkg index rebuild /path/to/cache --depth 12 --json
wxapkg index stats --json
wxapkg index browse --limit 100 --json
wxapkg index packages --appid wx1234567890abcdef --json

# 默认使用已建立的本地索引；--directory 临时扫描指定目录
wxapkg search 咸鱼 --json
wxapkg search 咸鱼 --directory /path/to/restored-game --json
wxapkg app wx1234567890abcdef --json

# 明确选择在线来源才联网，使用现有扫码授权
wxapkg search 咸鱼 --source yyb --limit 20 --json
wxapkg search 咸鱼 --source wechat --limit 20 --json
wxapkg app wx1234567890abcdef --remote --json
wxapkg app wx1234567890abcdef --listing --json
wxapkg app gh_originalid@app --remote --json
wxapkg download gh_originalid@app -o ./NEW_DOWNLOAD --resources --json
```

本地索引保存包路径、大小、修改时间、按数字目录推断的版本和资源缓存摘要。还原项目目录名可作本地名称，但不是认证的应用名称；发现文件不代表包完整或运行成功。没有索引时提示先重建，不偷偷扫描整个磁盘。

应用宝搜索、原生微信搜索和多账号管理需要重新应用本工具的 [wx-dump 补丁](../patches/README.md) 并构建。搜索只返回白名单公开字段，卡片可能包含推荐项，不代表穷尽应用目录。`app --remote` 返回公开属性，**不验证应用宝上架状态或实际运行**。

`app --listing` 显式联网调用新增 `catalog-detail`，不拿搜索结果推测上架。只输出 `listing.state/listed/catalogPresent/status/gameType/checkedAt` 等白名单公开字段。`listed` 表示该应用宝渠道详情中身份匹配、status 为 1 且 game_type 为 2/3；合法空目录/无匹配或其他合法状态返回 `not-listed`。响应缺字段、组件不支持、超时或授权失败均非零退出，**不是未上架结论**。`gh_` 身份需同时 `--remote` 解析；它不是微信全局上架、离线完整性或实际运行证明。需增量补丁；`doctor` 的 `application-store-listing` 只检查组件能力，不联网验证授权。

同一账号、来源、关键词、条数、宿主、组件实现和账号目录的搜索结果缓存 10 分钟；不同账号及原生/外部实现不共用缓存。`--refresh` 显式跳过缓存。在线来源使用真实登录态，请按需单次调用，避免连续或批量检索触发风控。

微信来源默认使用 Rust 原生 `wechat-search`，在 macOS 上不依赖 Windows 程序、Wine、运行中的微信或客户端进程注入。它复用本工具独立扫码获得的 iLink 授权，**不导入微信客户端登录态**，与 `yyb` 是不同的业务搜索接口；失败不会偷偷降级到应用宝。

```bash
wxapkg search 咸鱼要战斗 --source wechat --json
# 可选：指定 transfer 应用身份（不是会话密钥）
wxapkg search 咸鱼要战斗 --source wechat --host-appid wx6df5c33680634e7f --json
wxapkg doctor --json
```

旧组件缺少 `wechat-search` 时须应用最新补丁并重新构建。`doctor.capabilities.wechatSearch` 与 `native-wechat-search` 检查显示是否支持，不能据此断言服务端授权有效。

仍保留显式外部适配器，用户自行安装，不内置、不自动下载：

```bash
wxapkg search 记账 --source wechat --wx-search /path/to/wx-search.exe --limit 20 --json
# WXAPKG_SEARCH_BIN 也可显式指定外部组件；不设置则使用原生实现
```

[wx-search](https://github.com/yiyihuohuo/wx-search-dist) 的发行程序是 Windows x64；外部适配器仍受其平台限制，但不影响本工具的原生实现。微信来源返回条数上限 50，应用宝上限 100；每次只发起一次搜索，不自动翻页、遍历应用或重试风控错误。结果不返回 opaque `refer_msg` 或签名图标 URL，不据名称推测游戏类型。实现研究记录见 [macOS 微信搜索](MACOS-WECHAT-SEARCH.md)。

## 多账号与只读诊断

```bash
wxapkg account --json
wxapkg account list --json
wxapkg account select <public-id> --json
wxapkg account delete <public-id> --yes --json
wxapkg doctor --json
wxapkg doctor --require-remote --account --json
wxapkg doctor --json > diagnostics.json
```

账号操作由原生组件完成，TypeScript 不解析账号文件或协议密钥。删除只针对指定账号；缺少 `--yes` 会在启动组件前拒绝。不要在下载时并发切换或删除账号。

`doctor` 是只读检查：缺少可选组件不影响离线命令，`--require-remote` 要求扩展组件就绪。`--account` 展示的是保存的公开账号状态，**不是联网验证登录有效性**。诊断不包含原始账号或后台日志。

## 前台实时进度与任务摘要

```bash
wxapkg download wx1234567890abcdef -o ./NEW --progress --json
wxapkg resources ./PROJECT --progress --json
wxapkg unpack /path/to/game.wxapkg -o ./NEW_PROJECT --progress --json
wxapkg jobs list --json
wxapkg jobs status --id <job-id> --json
```

`--progress` 向 stderr 输出逐行 JSON，stdout 仍只有最终 JSON；非 JSON 的交互终端默认显示同样的进度。仅接受组件专用的版本化数字计数事件，原始日志和 URL 一律丢弃。平台计数针对当前阶段；资源清单可随配置解析扩展，不伪造全流程百分比或 ETA。旧组件不会产生新的细粒度事件。

`unpack --progress` 的阶段为 `extract/parse/write/cache`：extract 按每个包内条目完成计数，带 `packageIndex/packageTotal`；parse 按解析任务而非文件计数；write/cache 仅在每次实际磁盘写入/缓存复制成功后增加。每阶段从 0 开始，不是统一百分比。事件只包含数字与阶段，不含文件名、源码或 URL。`download --unpack --progress` 同样转发这些解包计数，stdout 仍为一份最终 JSON。输出目录冲突/写入失败不会伪造写入完成。

任务一直在前台执行，`Ctrl+C` 终止子组件，不引入后台服务。摘要只保存 ID、起止时间、终态、输出路径和数量，不存 signed URL 或凭据；`--no-history` 禁止落盘。`jobs` 只查询摘要，不提供后台启动或跨进程 PID 取消。异常退出的运行态记录在发现原进程消失时显示 `interrupted`。

## 可配置扫描与脱敏 HTML 报告

```bash
wxapkg rules list --json
wxapkg rules add --id project-secret --pattern 'my_secret_[A-Za-z0-9]+' --severity high --json
wxapkg rules disable --id project-secret --json
wxapkg rules enable --id project-secret --json
wxapkg rules update --id project-secret --pattern 'new_secret_[A-Za-z0-9]+' --json
wxapkg rules remove --id project-secret --json
wxapkg analyze ./PROJECT --html ./scan-report.html --json
wxapkg analyze ./PROJECT --rules-file ./rules.json --scan-timeout 10 --json
```

支持稳定 ID、增删改、启停和 `high/medium/low/info` 级别。`--flags` 支持按 `i/m/s/u` 顺序组合。规则文件格式：

```json
{
  "schemaVersion": 1,
  "rules": [{ "id": "custom", "pattern": "my_secret_[A-Za-z0-9]+", "flags": "i", "severity": "high", "enabled": true }]
}
```

最多 100 条规则。正则在固定代码的隔离 Worker 内按数据处理，不执行小程序代码；默认 5 秒超时、规则扫描总输入上限 64 MiB、单文件沿用 2 MiB 上限。超时返回非零，不把未完成扫描当成零发现。匹配值始终脱敏；HTML 不含原始片段、脚本或远程资源，必须使用 `.html` 扩展名，并拒绝覆盖已有文件。

## NetLog 离线分析

```bash
wxapkg netlog discover /path/to/logs --json
wxapkg netlog analyze /path/to/netlog.json --limit 100 --json
wxapkg analyze ./PROJECT --netlog /path/to/netlog.json --json
```

只读取已有 Chromium 导出，不抓包、不重放。支持完整导出和标准 `constants` 在前的中断导出；中断时仅分析完整事件并标记 `partialLog`。文件上限 64 MiB，事件上限 250000。

只输出脱敏 URL、方法和同一 NetLog source ID 下观察到的状态码，不输出请求头、响应头、正文或 Cookie。`observed` 是日志证据，不保证请求成功、覆盖所有网络或与某个静态调用精确对应。

## 本地存储与权限

索引、规则、搜索缓存和摘要默认保存在 `~/.wxapkg-cli`，可用 `WXAPKG_CLI_HOME` 改位置；它与组件的 `WXAPKG_REMOTE_HOME` 登录目录是两套存储。新文件使用私有权限和原子替换，拒绝通过符号链接或硬链接覆盖其他文件。建议不要并发修改同一规则文件。

## 下载恢复、批量目标与诊断归档

```bash
wxapkg download wx1234567890abcdef -o ./NEW --resources --json
wxapkg download wx1234567890abcdef -o ./NEW --resources --resume --json
wxapkg download-batch wx1234567890abcdef gh_example@app -o ./BATCH --delay 2 --unpack --json
wxapkg download-batch wx1234567890abcdef gh_example@app -o ./BATCH --resume --fail-fast --json
wxapkg diagnostics -o ./diagnostics.zip --json
wxapkg diagnostics -o ./diagnostics-with-report.zip --report ./download-report.json --account --json
```

`download` 开始时创建 `.wxapkg-download.json`，只有 target、version、version-type 和 all-packages 策略一致才接受 `--resume`。目录锁拒绝同目录并发；恢复前检查保留树，拒绝符号链接、硬链接、特殊文件。不能把任意已有游戏目录当下载目录，也不覆盖已有还原工程：恢复时另写 `project-recovery-*`。

原生组件每个 artifact 的 `*.resume.json` 保存公开包身份与摘要，不保存账号或 CDN URL。续跑重新获取平台清单，核对身份、版本、结构、MD5、SHA256 和当前可用的服务端 MD5 后才复用。版本未知且无当前服务端 MD5 不复用；错误或损坏文件重新下载。`reusedCount` 与 `newlyDownloadedCount` 分开统计。**这是包级校验续跑，不是半文件 HTTP Range 续传**；恢复 `--resources` 会在新还原目录重新处理资源，不自动搬运旧工程的资源。

批量最多 20 个明确目标，去重后串行执行，默认间隔 2 秒；不从搜索结果自动遍历、不后台运行。每个目标单独输出目录，stdout 只有一份汇总；任一失败或中断返回非零。`--fail-fast` 首次失败停止，`--resume` 要求对应目标已具有匹配检查点。复用能力需最新原生补丁；旧组件会拒绝 `--resume`，不会假装复用。

诊断 ZIP 只含公开环境字段、组件能力与文件 SHA256、任务摘要、可选支持报告的白名单计数及 manifest，不收集任意原始日志、源码、请求头/正文、聊天数据库、账号标识或凭据文件；路径脱敏。`--account` 仅保存账号状态，不联网验证授权。归档独占创建、权限 `0600`，拒绝覆盖，最大 64 MiB；manifest 对 payload 列大小与 SHA256，不包含自身哈希。

## 通用 CDN 资源

`resources --cdn-only --cdn-manifest <file>` 支持图片、音视频、字体、配置、模型、压缩包、脚本/样式、着色器、WASM、文本和二进制；不限定音频，也不需要 Cocos settings。默认静态分析 JS/JSON/CSS 的已知文件 URL；额外 origin 明确授权，HTTPS 重定向禁止降级。`download --resources` 转发 `--cdn-manifest`；单独使用 CDN 下载参数而未加 `--resources` 报错，清单在调用组件前校验。

旧音频参数兼容。`--no-media` 仅跳过独立音频，`--no-cdn` 禁用所有独立 CDN 文件。报告区分格式检查、计算摘要与预期 SHA256/大小匹配，不把未知动态库存或未递归的依赖说成全量；独立 scope 的 `projectComplete` 始终 false。格式与实测见 [CDN-RESOURCES.md](CDN-RESOURCES.md)。
