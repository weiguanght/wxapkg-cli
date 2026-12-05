# 可选 wx-dump CLI 组件补丁

`wx-dump-platform-artifacts.patch` 适用于上游提交
`ce784fb87266067e93c754361649017da134f9a5`。仅增强命令行下载路径，不启动 GUI、HTTP 或 MCP 服务。

新增实际字节验证的 Source Map / protobuf 配置 / 空配置桩分类、MD5 验证、原子写入、v1 包头、外部插件所属 AppID 保留、去重及声明依赖补下载。未知格式不会被忽略为成功。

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
