# 通用 CDN 资源恢复（纯 CLI）

保持 TypeScript CLI，无 Go、工作台或后台服务。`resources` 在既有 Cocos config → import → native/ZIP 下载链之外，支持独立 CDN 文件；`download --resources` 转发同样的能力。旧音频参数和 `media` 结果兼容。

## 使用

```bash
# 静态预览：无网络、无资源写入；缺失权限/动态目录仍列为 unresolved
wxapkg resources ./PROJECT --cdn-only --dry-run --json

# 只处理指定 CDN 清单，不扫描项目、不读取 Cocos settings
wxapkg resources ./PROJECT --cdn-only --cdn-manifest ./cdn-files.json \
  --allow-origin https://cdn.example.com -o ./CDN --progress --json

# Cocos + 静态发现 + 显式 CDN 清单
wxapkg resources ./PROJECT --cdn-manifest ./cdn-files.json \
  --allow-origin https://cdn.example.com --json

# 平台包下载后解包，再补资源；清单在调用下载组件前验证
wxapkg download wx1234567890abcdef --resources --cdn-manifest ./cdn-files.json \
  --allow-origin https://cdn.example.com -o ./NEW --json
```

`--cdn-only` 不需要 Cocos 项目；未指定清单时静态扫描，指定清单后仅处理明确清单。`--media-only` 仍只扫描 JS 音频或处理音频清单。`--no-media` 跳过独立音频，其他类型仍启用；`--no-cdn` 跳过所有独立 CDN 资源，保留 Cocos 下载。互斥参数报错，不默默忽略清单。`download` 的 CDN 参数必须配 `--resources`；批量命令支持白名单及禁用开关，不接受各应用共用的文件清单。

## 清单

```json
{
  "schemaVersion": 1,
  "files": [
    { "url": "https://cdn.example.com/images/home.png" },
    { "url": "https://cdn.example.com/video/intro.mp4" },
    { "url": "https://cdn.example.com/fonts/ui.woff2" },
    { "url": "https://cdn.example.com/config.json", "path": "data/config.json" },
    { "url": "https://cdn.example.com/models/hero.glb" },
    { "url": "https://cdn.example.com/assets.zip" },
    { "url": "https://cdn.example.com/objects/known-id", "path": "data/raw.bin", "type": "binary", "bytes": 4096 }
  ]
}
```

每项可带 `sha256`（64 位十六进制预期摘要）及 `bytes`（正整数预期内容大小）。最多 1000 文件、清单 1 MiB。已知扩展名自动确定类型；未知/无扩展名 URL 必须显式指定 `path`、`type`，不把任意业务 API 当资源。已知文件改名须保留原扩展名。二进制可使用未知目标扩展名，但不能伪装成已知的其他类型。

非音频默认保存到 `cdn/<host[-port]>/<URL路径>`，音频保持 `remote-media/`。query 只用于请求和目标文件名中的摘要，报告去掉 query/fragment，不保存可复用签名；带 fragment 的清单 URL 拒绝。脱敏报告不是可直接重放的下载清单。已有文件重新做本地格式/预期摘要/大小校验，不等于校验远端最新版本；损坏文件报失败，只有 `--overwrite` 才替换。

## 类型与校验范围

| 类型 | 支持扩展名 | 校验 |
| --- | --- | --- |
| 音频 | mp3/ogg/wav/aac/m4a/flac | 签名/最小容器，MP3 至少一个完整声明长度的帧；不支持自由码率 MP3 的自动验证 |
| 图片/纹理 | png/jpg/jpeg/gif/webp/bmp/svg/ico/astc/ktx/ktx2/pvr/pkm | 签名/部分容器边界；PNG 检查块边界与结束块；SVG 仅 UTF-8 和根标记，不渲染 |
| 视频 | mp4/m4v/mov/webm | ISO BMFF 顶层块边界或 WebM 头；不解码音视频 |
| 字体 | woff/woff2/ttf/otf | 字体头、声明长度或表目录边界 |
| 配置 | json | UTF-8 和 JSON 语法，不验证业务 schema |
| 模型 | glb/gltf/obj/mtl/fbx | GLB 头与长度；glTF JSON；其他文本/FBX 基本头检查 |
| 压缩包 | zip/gz/gzip/7z/rar/tar/br | 基本头，ZIP 检查结束记录；br 无通用签名，仅保存字节；不解压 |
| 脚本/样式/着色器 | js/mjs/cjs/css/wxss/glsl/vert/frag | UTF-8，不执行、不声称语法或运行正确 |
| WASM | wasm | magic/version，不实例化 |
| 文本 | txt/csv/xml/yaml/yml | UTF-8，不做 XML/YAML/CSV 语义解析 |
| 二进制 | bin/dat/bundle，或显式 binary | 非空/大小；没有格式签名时标记 `opaque-bytes` |

所有独立 CDN 成功文件记录 `bytes`、计算的 `sha256` 和 `validation`。**计算摘要不是预期摘要验证**：只有提供预期值且匹配，`expectedSha256Verified` / `expectedBytesVerified` 才为 true。`format` 区分 `signature-container/json-syntax/utf8-only/opaque-bytes`，`fullDecodePerformed` 始终为 false。不做完整解码、CRC/所有内部结构验证，不能保证文件内容正确或安全。

空响应、已识别的 HTML 错误页、格式/预期摘要/大小不符，不计为成功；不落盘失败响应或半文件。

## 静态发现与完整性

扫描本地 JS/JSON/CSS/WXSS，发现已知文件扩展的 HTTP(S) 直链。JS 使用禁用项目 Babel 配置的 AST 分析，支持局部不变绑定、有限拼接/模板/条件分支；不 eval、require 或执行游戏代码。JSON 遍历字符串，CSS 解析 `url()`。跳过链接及 `.git/node_modules/.platform`；深度/文件数/字节/表达式预算超限明确报告。单源文件 8 MiB，总源输入 64 MiB、最多 5000 源文件/100000 树条目。

业务路径如 `/api/`、`/cgi-bin/`、登录/支付/OAuth 不自动请求；显式清单可指定你确认是静态资源且有权下载的 URL。已识别的资源目录、无法求值的 HTTP 拼接报告 `unresolved`，不遍历目录、不猜 ID、不补签名、不自动换 CDN 或改用 HTTP。

`cdn.knownFilesComplete` 仅表示已列出的文件完成传输/校验；`dynamicInventoryComplete` 仅针对本次扫描检测到的动态路径和扫描失败。`fullInventoryComplete:null`：不能保证所有 CDN 资源。`dependencyDiscovery:'not-performed'`：不递归联网读取 glTF 外部 buffer/纹理、CSS/JS 依赖或视频播放列表。可手动把这些明确资源加入清单；本地已有的配置/样式可以在下一次静态扫描中被解析。

`--cdn-only` / `--media-only` 的 `projectComplete` 始终 false；普通模式的完成范围是声明的 Cocos + 已知 CDN 文件，不代表整个游戏所有动态/业务资源。`--dry-run` 的成功退出仅代表完成预览，需检查 `unresolved`，不是下载完成。

## 网络与文件安全

只做无账号头/Cookie的 HTTP(S) GET。Cocos 默认信任其配置 server origin；独立模式忽略 Cocos settings，需明确 `--allow-origin`。额外 origin 和每一跳重定向都受白名单限制；即使 HTTP origin 已列入白名单，也禁止 HTTPS 重定向降级。4xx 不重试，暂时网络/5xx 最多三次，每文件超时/大小和并发有界。

拒绝穿越、链接/硬链接、大小写冲突及文件/目录冲突。先验证清单再联网，成功后原子写入。没有 HTTP Range 半文件续传，也不修改原脚本 CDN 引用，因此下载完成不等于游戏离线可运行。

## 本轮真实验证

使用《咸鱼要战斗》原配置/版本表中的确定地址，下载到临时目录：

- bundle 配置 JSON：3109 bytes；PNG：72 bytes。
- 2/2 GET 成功，预期 SHA256 和大小均与原已恢复文件一致。
- 再执行：2 个 existing、0 个重新下载。
- 只读静态预览扫描 1303 个源文件、11443922 bytes，发现 4 个候选、2 个动态前缀；13 项 unresolved，不宣称游戏资源全量。
- 未读取凭据、执行游戏代码或改原游戏；临时输出已清理。此前独立 BGM 的 404/TLS 失败仍是失败，没有新增音乐。

结果：[CDN-RESOURCES.json](CDN-RESOURCES.json)。本地各资源类型和失败路径由 `test/cdn.test.ts` 覆盖；真实 CDN 本轮仅验证 PNG 与 JSON，不把模拟服务测试当成视频/字体/模型的实网证据。

本轮 `npm test` 106/106 通过，`check/build/format:check` 与 `git diff --check` 均通过。

经授权可复测（会访问上述正常资源 origin）：

```bash
npm run build
node -r tsx/cjs -r tsconfig-paths/register test/cdn-realgame.ts /absolute/path/to/咸鱼要战斗
```
