# wxapkg-cli

一个纯命令行的微信小程序 `.wxapkg` 解包与源码还原工具。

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
- 不包含 Electron、Web UI 或远程信息服务

## 环境

- Node.js 18 或更高版本
- 支持 macOS、Windows 和 Linux；`scan` 可扫描指定的本机缓存目录

## 安装

```bash
npm install
```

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

扫描本机微信缓存中的主包：

```bash
npm start -- scan --main-only
```

扫描指定目录并输出 JSON：

```bash
npm start -- scan --json /path/to/cache
```

查看包类型、加密状态和文件数：

```bash
npm start -- info --appid wx1234567890abcdef /path/to/package.wxapkg
npm start -- info --files --json /path/to/package.wxapkg
```

### 命令参数

`unpack`：

- `-i, --appid <appid>`：加密包的 AppID；路径中包含 AppID 时可自动识别
- `-f, --format`：格式化还原后的代码
- `-o, --output <path>`：指定输出目录
- `-p, --no-parse`：只提取文件，不做反编译
- `-d, --depth <number>`：目录扫描深度，默认 `1`
- `--clear-output`：允许清空非空输出目录
- `--no-clear-decompile`：保留中间文件
- `--no-clear-save`：保留旧输出文件

`scan`：

- `[directory]`：扫描目录，省略时使用当前系统常见的微信缓存目录
- `-d, --depth <number>`：最大扫描深度，默认 `12`
- `--main-only`：只显示主包
- `--json`：输出 JSON

`info`：

- `-i, --appid <appid>`：加密包 AppID
- `--files`：输出包内文件列表
- `--json`：输出 JSON

## 说明

源码还原受微信版本、包类型和编译选项影响，无法保证恢复原始变量名、注释或未被打入当前包的分包内容。请只处理自己拥有或明确获授权分析的包。

## 开发检查

```bash
npm run check
npm test
npm run format:check
```

## License

GPL-3.0
