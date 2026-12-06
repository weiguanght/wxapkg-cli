# wxapkg-cli

一个纯命令行的微信小程序 `.wxapkg` 解包、源码还原与授权下载工具。

## 功能

- 自动识别并解密 PC 微信 `V1MMWX` 加密包
- 支持单包、多包和目录批量处理
- 支持主包、分包、独立分包和插件包
- 支持小程序和小游戏
- 支持 `APP_V1`、`APP_V2`、`APP_V3`、`APP_V4`、`APP_SUBPACKAGE_V2`
- 支持应用插件、小游戏、分包和运行框架包
- 还原 JS、WXML、WXSS、WXS、JSON、Worker 和资源文件
- 可选代码格式化
- 支持从本机微信缓存目录扫描 wxapkg
- 同时扫描小游戏 `usr/gamecaches`，按 `cacheList.json` 恢复远程资源的原始目录和文件名
- 解包时自动关联同一 AppID 的资源缓存，包括桌面微信的 `applet/packages` / `applet/local` 布局
- 通过可选 `wx-dump` CLI 组件扫码授权、查询账号状态、按 AppID 下载平台包并衔接本工具解包
- 根据 Cocos 配置补齐远程 bundle 的配置、import、native 与资源 ZIP；支持离线预览、重试和完整性报告
- 支持独立 CDN 的图片、音视频、字体、配置、模型、压缩包、脚本/样式、WASM 和二进制资源；JS/JSON/CSS 静态发现、显式清单与格式/预期 SHA256/大小校验，动态库存不冒充全量
- 可对还原目录提取 API / 云函数候选并扫描疑似密钥
- 支持本地应用索引、关键词搜索、授权应用宝搜索、macOS 原生微信搜索及应用详情查询
- 支持账号列表 / 切换 / 显式删除、环境诊断、前台任务历史和脱敏实时进度
- 支持自定义扫描规则、超时保护、脱敏 HTML 报告及已有 Chromium NetLog 离线分析
- 支持校验式包级下载恢复、显式目标批量下载和脱敏诊断 ZIP
- 支持本地 CDP 调试、临时网络 / wx API / 云函数观察、用户脚本管理和路由操作
- 可通过官方开发者工具 CLI 启动指定项目作为外部运行宿主；不内置 GUI 或 Go 组件
- 可连接隔离 macOS 开发者工具的原生 CDP，获取游戏日志/异常、上下文、网络与源码，设置临时条件断点
- 支持隔离原生 IDE 前台生命周期、只读 CDP 重连、托管脚本热重载/卸载、动态路由观察、文件级解包进度和应用宝上架校验
- 命令支持机器可读 JSON，便于 Agent 组合调用
- 不包含 Electron、Web UI 或远程信息服务

## 环境

- Node.js 18 或更高版本
- 离线工具兼容 macOS、Windows 和 Linux；`scan` 可扫描指定的本机缓存目录。运行时入口另需受支持宿主，实机验证范围见运行时文档

## 安装

```bash
npm install
```

源码安装后可使用 `npm start -- ...`。打包或全局安装后，使用 `wxapkg ...` 即可从任意工作目录运行。

## 使用

直接解包并还原源码，结果默认写入输入包同级目录：

```bash
npm start -- /path/to/__APP__.wxapkg
```

指定输出目录并提供加密包 AppID：

```bash
npm start -- unpack \
  --appid wx1234567890abcdef \
  --format \
  --output ./OUTPUT \
  /path/to/__APP__.wxapkg
```

也可以使用 `wx` 作为 `unpack` 的兼容别名：

```bash
npm start -- wx --appid wx1234567890abcdef /path/to/packages
```

只提取包内文件，不做源码还原：

```bash
npm start -- unpack --no-parse /path/to/package.wxapkg
```

只提取时也可使用 `-o`，并且不会改变包内文件内容。与 `--format` 同时使用时，以只提取为准。

扫描本机微信缓存中的主包：

```bash
npm start -- scan --main-only
```

扫描指定目录并输出 JSON：

```bash
npm start -- scan --json /path/to/cache
```

`scan` 不指定目录时，也会扫描系统微信缓存下的 `usr/gamecaches`，无需先把缓存复制到工具目录。JSON 中原有 `count` / `packages` 仍表示 `.wxapkg` 包，新增 `gameCacheCount` / `gameCaches` 列出资源缓存目录、AppID、索引路径、可恢复文件数和跳过的记录数；`--main-only` 只过滤包列表，不隐藏资源缓存。

### 小游戏资源缓存

对微信包缓存目录解包时，工具会自动寻找同一应用的 `usr/gamecaches`。桌面微信把两者分开存储时，也会按 AppID 关联 `applet/packages/<AppID>/<版本>` 与 `applet/local/<AppID>/usr/gamecaches`：

```bash
npm start -- unpack --json -o ./OUTPUT /path/to/applet/packages/wx1234567890abcdef/6
```

也可单独恢复缓存资源，或显式传入缓存目录 / 索引：

```bash
npm start -- unpack --json -o ./RESOURCES /path/to/usr/gamecaches
npm start -- unpack -o ./OUTPUT /path/to/package.wxapkg /path/to/usr/gamecaches/cacheList.json
```

- 有 `cacheList.json` 时，按原始 URL 恢复路径，例如 `remote/subGameShoot/import/...`、`remote/subGameCommon/native/...`；支持 `wxfile://usr/gamecaches/...` 和原设备的绝对路径映射。
- 已经解压成目录的资源包会保留子目录结构；尚未解压的 ZIP 只复制 ZIP 文件，不额外解压。
- 缺少索引时，保留缓存的物理文件名，写入输出目录的 `gamecaches/`，不猜测原始资源 URL。
- 资源与解包结果写入同一输出目录；只有资源缓存且未指定 `-o` 时，默认写入缓存同级的 `gamecaches-restored/`。
- 缓存资源原样复制，`--format` 不改变其内容。丢失、非法路径或符号链接记录会跳过并在 stderr 提示；不同 AppID、与包文件冲突、危险输出目录会在写入前报错。
- `unpack --json` 新增 `gameCacheCount`、`gameCaches`、`cachedFileCount`。重复指定同一缓存只处理一次。

缓存恢复只处理本地已下载的文件，不联网补齐资源，也不修改游戏的远程服务器配置；恢复资源目录不代表游戏可以直接离线运行。

### 授权下载平台包（仍为纯 CLI）

在线平台包下载参考 [WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go) 的分层方式，复用 [wx-dump](https://github.com/yiyihuohuo/wx-dump) 的授权协议实现，但**只调用其短生命周期命令行进程**。不启动 GUI、MCP、HTTP 服务或常驻后台进程；原有 `scan` / `info` / `unpack` / `analyze` 不需要这个可选组件，也不会自动联网。

先安装支持远程下载的 `wx-dump` CLI 到 PATH，或用 `--wx-dump /absolute/path/to/wx-dump` / `WXAPKG_DUMP_BIN` 指定可执行文件。如果从源码构建（需要 Rust 1.88+ 及该组件的平台构建依赖）：

```bash
git clone https://github.com/yiyihuohuo/wx-dump.git
cd wx-dump
git checkout ce784fb87266067e93c754361649017da134f9a5
git apply /absolute/path/to/wxapkg-cli/patches/wx-dump-platform-artifacts.patch
git apply /absolute/path/to/wxapkg-cli/patches/wx-dump-catalog-detail.patch
cargo build --release --locked -p wx-dump-cli
export WXAPKG_DUMP_BIN="$PWD/target/release/wx-dump"
# Windows 使用 target/release/wx-dump.exe，并设置相应环境变量
```

本工具附带可分发的[组件补丁](patches/README.md)，用于本次实测的 protobuf 文件分类和外部插件补下载。请在新克隆的上述提交应用；旧组件仍可用于原有授权下载，但不认识的格式、无法确认的所属 AppID 会保守报告不完整，不假定它们可以忽略。

回到 `wxapkg-cli` 目录，分步扫码授权：

```bash
npm start -- login --json
# 打开返回的 qrUrl，使用微信扫码并确认；再用同一组件检查返回的 session
npm start -- login --session <session> --json
npm start -- account --json
```

账号与协议凭据仍由下载组件保存在本机，工具只输出白名单中的公开状态，不输出完整账号对象或原始组件日志。`WXAPKG_REMOTE_HOME` 可指定下载组件的账号存储目录；不自动读取或导入微信客户端的登录态。

按 AppID 下载，再用现有工具还原，或连带补齐 Cocos 远程资源：

```bash
npm start -- download wx1234567890abcdef -o ./DOWNLOADS --unpack --json
npm start -- download wx1234567890abcdef -o ./FULL --resources --json
```

- 默认请求 `--all-packages`，包含平台清单中的额外资源 widget 和外部插件依赖；`--no-all-packages` 不补下载额外 widget / 外部插件，只要求主应用代码清单，预获取接口已经列出的其他包仍可能保存。
- `--version <number>` 默认 `0`（最新）；`--version-type` 支持 `0` 正式、`1` 体验、`2` 开发、`999` 预览，但可访问性取决于账号授权及服务端。
  `wxapkg --version` 查看工具版本；`wxapkg download <appid> --version <number>` 指定平台包版本。
- `--concurrency` 范围 `1–10`、默认 `3`；`--timeout` 是组件进程超时秒数，默认 `600`。
- 输出目录必须为空，避免下载组件覆盖旧项目。原始包写在组件返回的子目录，恢复项目写入 `<输出目录>/project/`。
- `--unpack` 先还原可识别的代码包，再原样提取资产包；`--no-parse` 可只提取，`--format` 可格式化还原后的代码。
- 平台清单可能同时返回瘦主包、完整主包和运行时变体。下载时保留所有原始包；还原时选取文件最多、同数量时内容最大的主包，避免“多个主包”错误。JSON 的 `selectedMainPackage` / `alternateMainPackages` 明确列出选择；主包配置冲突时拒绝合并。
- `--resources` 隐含解包，并对恢复项目执行下面的资源补齐流程。
- 本工具再次验证包索引、路径与已提供的预期 MD5；支持 v0 与 v1 双段 wxapkg，非法段选择器会拒绝。
  组件补丁同时修正 v1 包头检查；未经补丁的旧组件仍可能拒绝此类在线包，本工具不会隐藏下载失败。
- JSON 逐包返回成功、失败、跳过、缺失分包及完整性状态。组件返回非零退出码、包校验失败、未下载的外部包或资源补齐不完整，均不会被报告为全量成功。
- 固定版本 / 非正式渠道的组件下载分支不提供同样的完整资源 widget 清单。请求全部包时会保守返回 `inventoryComplete: false` 和非零退出码，而不是宣称该版本资源已全量获取；`--no-all-packages` 只要求已声明的代码分包。

下载需要用户扫码授权以及服务端存在可访问的包。不能保证任意 AppID / 任意版本都可下载，也不绕过授权或服务端风控。请仅下载自己拥有或明确获授权处理的小程序；平台资源包与开发者 CDN 资源是两套清单。

#### 平台文件分类与分层完整性

- 根据实际字节独立验证 `artifactKind`，不信任类型编号或组件声称的类型。type 8 实测为 protobuf Source Map 容器，type 28 为 protobuf 应用配置；它们并非固定的“0 字节配置桩”。空配置桩必须同时满足响应确实为空、属于已支持类型且清单提供空内容 MD5；未知、截断、错误页面或 MD5 不符仍失败。
- 主包、分包和资源 `.wxapkg` 保持原有校验。Source Map / 配置分别保留 `.sourcemaps.pb` / `.config.pb` 原始文件；解包时额外保存到项目的 `.platform/sourcemaps` / `.platform/config`。同名 Source Map 变体按内容 SHA-256 分别保留，不覆盖当前源码，不自动执行或展开 `sourcesContent`。
- 外部插件按所属 AppID、模块、类型、版本去重。补丁下载微信接口已列出或配置明确声明的插件，并验证所提供的 MD5。外部代码另存并还原到 `.platform/dependencies/<AppID>`，不覆盖主项目中已有模块。仅存在嵌入模块或目录时标记 `embedded-unverified`，不据此宣称整个依赖齐全；版本无法确认时标记 `unresolved-version`。
- JSON 保留原来的 `complete` / `ok` / `failedCount`，增加 `wxapkgCount`、`supplementalArtifactCount`、`externalPackageCount`、`externalDuplicateCount`、`externalFailedCount`、`dependencies`、`supplementalFiles` 和 `completeness`。`otherPackageCount` 保留原始外部记录数量，`externalPackageCount` 表示去重后的数量。
- 分别报告 `platformComplete`、`codeComplete`、`dependenciesComplete`、`restorationComplete`、`resourcesComplete`、`projectComplete`。未执行的阶段返回 `null` / `not-checked`；只下载或只解包不表示远程资源已补齐。`projectComplete` 只有执行 `--resources` 且代码、依赖、还原及已声明资源均通过时才为真；这仍不是游戏离线运行或运行时行为验证。
- `complete` / 退出码针对本次请求的整个流程，部分失败仍非零。平台资源失败可以与 `codeComplete: true` 同时出现，便于精确定位，而不会被包装成全量成功。

### Cocos 远程资源补齐

```bash
# 离线预览：不联网、不写文件；配置缺失或 native 扩展名暂时未知会明确列出
npm start -- resources ./PROJECT --dry-run --json

# 按清单补齐到原项目，保留并校验已有文件
npm start -- resources ./PROJECT --json
```

支持 Cocos `src/settings*.json` / 根目录 `settings*.json` 中的 `assets.server`、`remoteBundles`、`bundleVers`，或相应的顶层配置。依次读取或下载 bundle config → 版本表中的 import（包括 pack）→ 从 import 元数据确定 native 文件扩展名；处理压缩 UUID，以及微信适配器的 `.ccon` → `.json`、`.cconb` → `.bin` 转换。纹理元数据明确列出的多种格式会分别列入清单，不以当前缓存覆盖率推断全部资源。

- `-o` 指定资源输出目录，默认原项目；不会复制整个源码项目。
- `--server` 显式覆盖资源服务器；默认只访问配置服务器的 origin，跨 origin 重定向须用 `--allow-origin <origin...>` 明确允许。
- `--overwrite` 替换已有资源；否则校验后跳过，空文件 / 非法 JSON / 可识别的错误图片签名不会被当作已有成功资源。
- 每个文件最多重试三次；`--timeout` 默认 `60` 秒，`--max-file-mib` 默认 `128` MiB；使用临时文件与原子重命名，失败不留下半个文件。
- JSON 返回 `files`、`failedCount`、`unresolved`、`missingSubpackages`、`resourcesComplete` 和 `projectComplete`。实际执行发生失败、无法确定的资源或缺失平台分包时返回非零退出码；离线预览只表示清单解析完成，不表示项目已经完整。
- binary import 元数据无法解析、native 元数据在未支持的 pack 格式中、动态生成 URL 等情况会列为 `unresolved`，不会猜测地址或宣称全部下载成功。
- 声明为 ZIP 的 bundle 下载完整 ZIP 并保留，不额外解压或执行其中内容；本工具也不修改服务器配置，因此补齐资源不等于游戏可直接离线运行。

`wx-dump` 是可选外部 MIT 组件，本 npm 包不内置其二进制或工作台界面。引用、分发或修改该组件时应保留其许可和版权声明。

#### 通用独立 CDN 资源

不限于音乐：图片、视频、字体、JSON、模型、压缩包、脚本/样式、着色器、WASM 和二进制均可下载。`resources` 默认静态扫描本地 JS/JSON/CSS，不执行游戏代码；额外 CDN 需要显式 `--allow-origin`。未知动态路径不枚举、猜 ID，也不宣称全量。

```bash
# 独立资源静态预览，无需 Cocos settings
wxapkg resources ./PROJECT --cdn-only --dry-run --json
# 仅下载明确清单，不扫描或重新下载 Cocos bundles
wxapkg resources ./PROJECT --cdn-only --cdn-manifest ./cdn-files.json \
  --allow-origin https://cdn.example.com -o ./CDN --json
```

清单支持 `url/path/type/sha256/bytes`；完整格式、验证级别和实测见 [通用 CDN 资源恢复](docs/CDN-RESOURCES.md)。旧 `--media-only/--media-manifest` 保留；`--no-media` 只跳过独立音频，`--no-cdn` 跳过所有独立 CDN 文件。恢复不自动改写 CDN 引用，不等于离线可运行。历史 BGM 排查见 [音频恢复记录](docs/CDN-AUDIO.md)。

### 索引、搜索、账号、扫描与诊断

新增 `search`、`app`、`index`、`rules`、`doctor`、`netlog`、`jobs`，并扩展 `account` / `analyze` / `download`。完整用法、安全边界与本地存储说明见 [纯 CLI 扩展命令](docs/CLI-EXTENSIONS.md)。在线搜索仍需扫码授权，不启动工作台服务。

### 下载恢复与运行时工具

```bash
npm start -- download wx1234567890abcdef -o ./NEW --unpack --json
# 只续跑本工具创建的相同下载；重新校验已有包，不是 HTTP Range 续传
npm start -- download wx1234567890abcdef -o ./NEW --resume --unpack --json
npm start -- download-batch wx1234567890abcdef wxabcdef1234567890 -o ./BATCH --json
npm start -- diagnostics -o ./diagnostics.zip --json

# 只读发现，不修改微信客户端或自动开启调试
npm start -- runtime discover --json
# 外部官方模拟器，前台运行结束只关闭此项目；需要有效项目与官方授权
npm start -- runtime launch --project /path/to/test-project --port 9420 --seconds 300 --yes --json
# 另一个终端连接明确的自动化目标
npm start -- cdp eval --endpoint ws://127.0.0.1:9420 --protocol devtools --expression '6*7' --yes --json
```

运行时入口的协议、安全约束和实机验证范围见 [运行时 CLI](docs/RUNTIME-CLI.md)。官方自动化 WebSocket **不是裸 CDP**，基础库不支持的桥接域会明确失败；这不等于已实现独立 macOS WMPF 宿主或微信客户端调试。

本轮 2/4/5 的实现、验证与剩余边界见 [功能补齐记录](docs/LIFECYCLE-245.md)。

已下载《咸鱼要战斗》的隔离全功能实测结果见 [真实游戏测试报告](docs/GAME-REALTEST.md)，包含成功项、宿主限制与指定版本下载的失败记录。小游戏可显式使用 `runtime launch --devtools-launcher agent` 与 `--protocol devtools-game`；不新增 GUI 或 Go 依赖。

旧 App 桥接不可用时，已在同一真实游戏验证隔离官方 IDE 的**原生 Chromium CDP**，包含日志/异常、Network/Fetch、源码和条件断点。启动与连接步骤见 [原生 CDP 实测](docs/CDP-NATIVE.md)；仍为 CLI，不改安装文件、原 AppID 或既有 IDE 配置。

查看包类型、加密状态和文件数：

```bash
npm start -- info --appid wx1234567890abcdef /path/to/package.wxapkg
npm start -- info --files --json /path/to/package.wxapkg
```

面向 Agent 的离线分析：先还原，再对输出目录提取静态 API/云函数候选并检查疑似密钥：

```bash
npm start -- unpack --json /path/to/__APP__.wxapkg
npm start -- analyze --json /path/to/__APP__
npm start -- analyze --apis-only --json /path/to/__APP__
npm start -- analyze --secrets-only --json --limit 200 /path/to/__APP__
```

`analyze` 只读本地还原目录，不联网、不执行小程序代码。API 和云函数结果只是**静态候选**，不代表运行时实际调用；疑似密钥始终脱敏，URL 中疑似凭据参数也会脱敏。默认跳过隐藏目录、`node_modules`、`.git`、`vendor`、`dist`、`build`，以及大于 2 MiB 的文件。

### 命令参数

`unpack`：

- `-i, --appid <appid>`：加密包的 AppID；路径中包含 AppID 时可自动识别
- `-f, --format`：格式化还原后的代码
- `-o, --output <path>`：指定输出目录
- `-p, --no-parse`：只提取文件，不做反编译
- `-d, --depth <number>`：目录扫描深度，默认 `1`；`0` 和 `1` 都只检查输入目录这一层
- `--clear-output`：允许先清空非空输出目录；默认遇到非空目录会报错
- `--json`：stdout 输出版本化 JSON 摘要；诊断日志写入 stderr
- `--no-clear-decompile`：保留中间文件
- `--no-clear-save`：不清空旧目录，同名文件仍可被新结果覆盖；与 `--clear-output` 同时使用时保留旧目录

`scan`：

- `[directory]`：扫描目录，省略时使用当前系统常见的微信缓存目录
- `-d, --depth <number>`：最大扫描深度，默认 `12`；`0` 只检查指定目录这一层
- `--main-only`：只显示主包
- `--json`：输出 JSON

机器调用时优先使用 `--json` 并只解析 stdout；JSON 模式的解包诊断写入 stderr。参数或输入有误时返回非零退出码。

`info`：

- `-i, --appid <appid>`：加密包 AppID
- `--files`：输出包内文件列表
- `--json`：输出 JSON

`analyze`：

- `<directory>`：已还原的小程序源码目录
- `--apis-only`：只提取 URL、常见 `wx` 网络 API、云函数名、云环境和关联 AppID 候选
- `--secrets-only`：只扫描疑似密钥；匹配内容只返回 `[REDACTED]`
- `-l, --limit <number>`：每个结果分区最多返回条数，范围 `1–1000`，默认 `100`
- `--json`：输出带 `schemaVersion` 的 JSON；API 结果包含候选种类、值、出现次数和源码位置；超出条数时提供 `truncated`

## 说明

源码还原受微信版本、包类型和编译选项影响，无法保证恢复原始变量名、注释或未被打入当前包的分包内容。请只处理自己拥有或明确获授权分析的包。

## 开发检查

```bash
npm run check
npm test
npm run format:check
npm pack --dry-run
```

## License

GPL-3.0
