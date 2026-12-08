# 构建说明（my-wxreader 2.0.7 / Windows x64）

## 前置环境

- Windows 11 x64（Windows 10 未验证）
- Node.js 20+ 与 npm
- Rust 1.77+（rustup）
- WebView2 Runtime（Windows 11 通常已自带）
- C 工具链：推荐 MSVC Build Tools（含 Windows SDK）；也可使用 GNU 工具链（MSYS2 MinGW64）

## 构建命令

```powershell
npm install
npm run build
```

`npm run build` 调用 Tauri CLI：把 `ui/` 作为前端静态资源，编译 `src-tauri` 的 release 二进制，并生成 NSIS 安装包。

产物：

```
src-tauri/target/release/my-wxreader.exe
src-tauri/target/release/bundle/nsis/my-wxreader_2.0.7_x64-setup.exe
```

只重新编译 Rust 部分：

```powershell
cargo build --release --manifest-path src-tauri/Cargo.toml
```

## 测试

```powershell
npm install
npm test
```

`npm test` 用 Node 内置 test runner + jsdom 运行注入脚本的翻页回归测试（`tests/page-turn.test.mjs`）：直接加载 `inject_core.js` + `inject_canvas.js` + `inject_tail.js` 这三个生产文件，验证上一页/下一页的选择器命中、点击目标、方向排除以及禁用/隐藏处理。它只能证明注入逻辑本身的匹配规则，**不代表真实微信读书页面已验证**；真实页面需要登录后手工验证。

## 使用 GNU 工具链构建

当使用 `x86_64-pc-windows-gnu` 时，需要把 Rust 与 MinGW64 的 bin 目录加入 `PATH`，并指定链接器：

```powershell
# 把 rustup 与 MinGW64 的 bin 目录加入 PATH 后：
$env:CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER = '<MinGW64>\bin\gcc.exe'
$env:RUSTUP_TOOLCHAIN = 'stable-x86_64-pc-windows-gnu'
npm run build
```

两点说明：

1. `src-tauri/Cargo.toml` 的 `crate-type` 为 `["rlib"]`。GNU 链接器生成 cdylib 时会报 `export ordinal too large`，而本应用只需要可执行文件。
2. `webview2-com-sys` 在非 MSVC 目标下动态链接 `WebView2Loader.dll`。安装包会自动把它放到程序目录；直接运行 `target/release/my-wxreader.exe` 时，需要把仓库内的 `src-tauri/WebView2Loader.dll` 复制到 exe 同目录。

## 开发运行

```powershell
npm run dev
```

开发模式同样默认隐藏窗口启动，可从托盘显示阅读窗口或打开设置。

## 安装包内容

NSIS 安装包按当前用户安装（`currentUser`），包含：

- `my-wxreader.exe`
- `WebView2Loader.dll`
- `LICENSE`
- `THIRD_PARTY_NOTICES.md`
- `README.md`
- `BUILD.md`

安装包未签名，SmartScreen 可能提示“未知发布者”。用户配置保存在 `%APPDATA%\com.niangjh.mywxreader`，卸载默认保留。
