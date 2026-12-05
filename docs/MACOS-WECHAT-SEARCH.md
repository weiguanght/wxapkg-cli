# macOS 原生微信搜索实现

## 范围与来源

本实现为短生命周期 CLI，不增加 GUI、HTTP/MCP 服务、后台驻留、客户端注入或聊天数据库读取。

- 参考 [WMPFWorkbench-go](https://github.com/yiyihuohuo/WMPFWorkbench-go) 的搜索组件调用方式。
- 只读静态检查本机 `/Applications/WeChat.app`，版本 4.2.1，`wechat.dylib` 包含 x86_64 / arm64 两个架构。确认同一 CGI 和 `micromsg.WxaPcMsgChannelRequest` / `WxaPcMsgChannelResponse` 类型存在。未修改微信程序、读取进程内存或提取客户端会话密钥。
- 只读静态检查官方 [wx-search-dist](https://github.com/yiyihuohuo/wx-search-dist) v0.1.0 的 Windows 发行程序，未执行它，未复制其代码或可执行文件到分发包。发行 ZIP SHA-256：`259f5d2d23eb20b8cd97f9a6dd7ce63c503d2371ff196f371002bc7c86ade48c`，发行包附 Apache-2.0 许可证。
- 传输复用 MIT 授权的 `wx-dump` 原生 iLink/MMTLS 层；搜索业务编码、校验与 CLI 接入由本工具独立实现。

## 协议要点

1. 固定业务 CGI：`/cgi-bin/mmbiz-bin/wxabusiness/pcmsgchannel`，通过已有 `/ilink/ilinkapp/mp/wxaruntime_transfer` 转发。
2. 业务 protobuf field 2 为 JSON 字节；现有传输层在 field 1 注入本工具独立扫码授权的 BaseRequest。
3. 外层 JSON 的 `api_name` 为 `pchomepagesearch`；`req_data` **是 JSON 编码后的字符串**，不是对象。内层含 `search_word`、`client_sessionid`、`searchid` 和 `parent_searchid: "53:::"`。
4. PC 搜索的 opaque 请求标识保留既有 `windows_…` 语法；它不是本机系统、客户端版本或真实微信设备身份。应用转发身份可通过 `--host-appid` 指定，不接受任意 CGI。
5. 校验最多两层 protobuf 响应及其 BaseResponse，再解析完整 JSON；不从任意二进制中搜索 `{` 后勉强拼结果。业务 `errcode` 必须为 0，`data` 支持对象或 JSON 字符串，结果来自 `app_card_list`。

## 安全与兼容性

- 不自动读取/导入微信客户端的授权。会话过期应重新扫码，而不是提取客户端密钥或绕过服务端风控。
- 参数：关键词 1–200 字符、条数 1–50、宿主为合法 AppID。一次操作只有一次业务请求，不自动重试或遍历分页；CLI 进程超时可用 `--timeout` 控制。
- 解码后响应上限 16 MiB，卡片结构与 AppID 校验、去重；只返回 AppID、公开名称、合法原始 ID 与匹配标签。卡片没有可信类型时返回 `unknown`，不猜测小游戏/小程序分类。
- 不返回或持久化 `refer_msg`、图标签名 URL、原始业务对象、错误原文、会话密钥。即使开启 CGI 诊断，搜索正文也不落盘。
- 搜索缓存 10 分钟，按账号、来源、宿主、关键词、条数、组件实现和账号目录隔离。失败不缓存；原生失败不降级成应用宝搜索。
- Windows 外部适配器仍可显式选择，但不是 macOS 实现的依赖。其他平台可以构建同一 Rust 实现；未实际验证的平台不宣称实机通过。

## 测试

离线测试覆盖 field 2 编码、嵌套 JSON 字符串转义、protobuf/JSON 响应、业务拒绝、会话过期、逐字节截断、超大输入、错误卡片、空结果、去重和公开字段白名单。主 CLI 测试覆盖默认原生调用、外部适配器、组件能力探测、缓存隔离、旧组件提示、错误不重试及脱敏。

```bash
npm run check
npm test
# 在应用补丁后的 wx-dump 仓库执行
cargo test --locked -p wx-dump-remote -p wx-dump-cli --lib --bins
```

### 实机验证（2026-12-05）

macOS x86_64 原生 release 组件验证通过，复用已有独立扫码授权，未重新扫码：

- 主 CLI 搜索「咸鱼要战斗」，分别使用显式宿主 `wx6df5c33680634e7f` 和默认宿主，各执行一次网络搜索，均返回 5 个结果，包含「咸鱼要战斗游戏」及正确 AppID `wx6df5c33680634e7f`。
- 相同参数再次调用命中本地缓存，不再搜索；`doctor --require-remote --account` 显示原生微信搜索能力就绪及保存账号状态 `online`。
- 主工具 62 项测试通过，TypeScript/Prettier/打包检查通过；原生组件 84 项库测试与 9 项 CLI 单元测试通过，4 项原有忽略测试仍未运行。
- 可执行组件保留于 `wx-dump/target/release/wx-dump`。游戏文件、原始包、登录凭据、参考仓库和原有分析文档未清理或搬移。

本次在线结果是该账号、该关键词、当前服务端的验证，不保证任意账号或未来协议版本都可用；macOS arm64、Windows/Linux 未在本次实机验证。
