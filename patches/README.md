# 可选 wx-dump CLI 组件补丁

`wx-dump-platform-artifacts.patch` 适用于上游提交
`ce784fb87266067e93c754361649017da134f9a5`。增强命令行下载、搜索和账号管理路径，不启动 GUI、HTTP 或 MCP 服务。

新增实际字节验证的 Source Map / protobuf 配置 / 空配置桩分类、MD5 验证、原子写入、v1 包头、外部插件所属 AppID 保留、去重及声明依赖补下载。未知格式不会被忽略为成功。

新增 CLI `download --resume`：按 artifact 身份、版本、结构、MD5、SHA256 与当前可用服务端 MD5 重新验证后复用；检查点不保存 URL 或账号，未知版本且无当前服务端 MD5 不复用。每包输出 `reused`。这是包级续跑，不是 HTTP Range 字节续传。补丁包含 11 个文件，其中 server/MCP 仅显式设置 `resume:false` 维持结构兼容，不启用新服务功能。

另提供 `accounts list/select/delete`、授权应用宝 `catalog-search` 以及只含数字计数的 `WXAPKG_CLI_PROGRESS=1` stderr 协议。账号列表不序列化会话、设备密钥或完整账号对象；应用宝查询只访问固定 HTTPS 接口、不跟随重定向，响应上限 16 MiB。查询字段和卡片约束参考 WMPFWorkbench-go，未引入其宿主 / GUI / 服务代码。

新增 Rust 原生 `wechat-search --keyword <关键词> --limit <1..50> [--appid <宿主>]`，复用本工具扫码授权。在 macOS 上无需 `wx-search.exe` 或微信进程注入；固定使用 PC 首页搜索业务 CGI，检查传输/业务错误并仅输出公开应用身份、名称。解码后的响应上限 16 MiB；不会自动翻页、绕过风控或重试失败搜索。搜索请求/响应不写入 CGI 原始诊断日志。协议研究记录见 [MACOS-WECHAT-SEARCH.md](../docs/MACOS-WECHAT-SEARCH.md)。

```bash
git clone https://github.com/yiyihuohuo/wx-dump.git
cd wx-dump
git checkout ce784fb87266067e93c754361649017da134f9a5
git apply /absolute/path/to/wxapkg-cli/patches/wx-dump-platform-artifacts.patch
cargo build --release --locked -p wx-dump-cli
export WXAPKG_DUMP_BIN="$PWD/target/release/wx-dump"
```

需要 Rust 1.88+ 和组件的平台构建依赖。Windows 可用相同 Git / Cargo 命令，二进制为 `wx-dump.exe`。

补丁派生自外部 MIT 项目；使用、修改、分发时保留 `LICENSE.wx-dump` 和源码版权声明。npm 包包含补丁，但不包含 Rust 二进制。
