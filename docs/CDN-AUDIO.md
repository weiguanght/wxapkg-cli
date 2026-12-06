# 独立 CDN 音频恢复

> 后续已扩展为[通用 CDN 下载](CDN-RESOURCES.md)，不限音频；旧音频参数兼容。本文的 BGM 排查和失败结论仍保留。

小游戏可能通过 `wx.createInnerAudioContext` 或适配器拼接 CDN 音乐地址，绕过 Cocos bundle 清单。此前只下载 Cocos import/native，会漏掉这种音乐。新实现仍是纯 TypeScript CLI，不执行游戏脚本、不新增 Go/GUI/服务。

## 用法

```bash
wxapkg resources ./GAME --dry-run --json
wxapkg resources ./GAME --allow-origin https://music.example.com --json
wxapkg resources ./GAME --media-only --media-manifest ./audio.json \
  --allow-origin https://music.example.com -o ./AUDIO --progress --json
wxapkg download wx1234567890abcdef -o ./NEW --resources \
  --media-manifest ./audio.json --allow-origin https://music.example.com --json
```

```json
{
  "schemaVersion": 1,
  "files": [
    {"url": "https://music.example.com/themes/home.mp3"},
    {"url": "https://music.example.com/themes/battle.ogg", "path": "music/battle.ogg"}
  ]
}
```

每项可选 `sha256`（64 位十六进制）验证明确预期的字节。默认写入 `remote-media/<host[-port]>/<CDN path>`；有 query 的不同文件以 query 摘要区分，不保存其明文到报告。自定义 path 必须安全相对路径，扩展名与 URL 相同，不允许路径穿越、符号链接或硬链接写入。

默认检查脚本中的完整音频 URL、局部常量、字符串拼接、模板和有限条件分支；最多 64 MiB/5000 脚本、单文件 8 MiB、1000 音频候选。Babel 项目配置禁用，不 eval/require 游戏代码。可变对象、未知函数、跨模块值与无限运行时 themeId 不推断。目录前缀只表示待解析引用，不是文件目录；未知部分进入 `unresolved`，不会枚举 CDN、遍历主题 ID 或把 404 页面写成 MP3。

新 origin 必须显式允许；禁止自动跨 origin 重定向、HTTPS 降级或失败后偷偷换 CDN。`--media-only --media-manifest` 仅处理这份明确清单，不读取/下载 Cocos bundles，也不验证完整游戏。`--no-media` 显式只做旧 Cocos 流程。

报告的 `media.knownFilesComplete` 只证明本次已知音频文件成功/已校验；`dynamicInventoryComplete` 描述静态发现范围，未扫描时为 `null`。media-only 的 `projectComplete=false`，不冒充整个游戏齐全。音频检查包括 MP3/ID3+MPEG 帧、WAV、OGG、M4A、AAC、FLAC 的签名/容器基础检查，不是所有帧的解码证明；输出包含音频 bytes/SHA256。保留现有文件会先校验，损坏/空内容/SHA256 不符不会当成功。

音频落盘不会改写源码、URL、AppID 或账号。缓存恢复与 CDN 下载须分别标注来源；只有名字相同，不能证明同版本/同内容。缓存本身可能已淘汰、从未下载或不归 Cocos cache manager 管理。

## 《咸鱼要战斗》检查（2026-12-06，Asia/Shanghai）

- 源码存在两个独立音乐目录，通过主题 ID/音频名称动态拼接，不能只按 bundle 清单确认全量。
- 从已有 `cc.AudioClip` 元数据得到 `bgmHome1/2` 候选名称；访问独立 CDN 时出现 TLS 连接中断，另一个源码中的 CDN 对该名称返回 404。用户亦确认 404。没有伪造下载成功或悄悄降级 HTTP。
- 微信默认扫描找到该 AppID 的 `usr/gamecaches`：234 资源、16 MP3；这 16 个音频均与原游戏中对应文件字节一致。还检查了该目录全部 235 个物理文件（含索引），没有未被索引的 MP3。只读检查 22 个本地包，共 91 个音频条目，没有原游戏尚未保存的新音频内容。
- 微信的相关 game HTTP cache 为空；按已知音乐域名/目录筛选 1710 个正常 IDE 项目 HTTP cache 文件，并检查同 AppID 的临时文件和 `gamecaches`，没有命中的独立音乐条目。没有读取账号凭据、聊天媒体或其他应用的存储；不证明整台设备永远不存在其他缓存。
- 原游戏包内已有 `bgmHome1/2`，ffprobe 可读为 MP3，时长约 16.992/7.992 秒；没有以这两份现有音频冒充缺失 CDN 音乐。
- 新增 6 项音频/CLI 测试，完整回归 95/95 通过。真实 CDN 取回未成功，因此没有新增伪造音频；仅保存候选清单和来源/失败记录。既有游戏文件及登录凭据的摘要/权限保留。

下一次恢复应提供实际播放时记录的完整音乐文件 URL，或在微信正常播放该曲目后重新检查缓存；缓存里不存在的音频无法凭空还原。公开日志和清单分享前仍需检查路径及自由文本。
