# 第三方声明

本项目的许可证为 MIT（见 `LICENSE`）。以下第三方项目/依赖按其各自许可证使用。

## 参考与复用

| 项目 | 许可证 | 使用方式 |
|---|---|---|
| [Pake](https://github.com/tw93/pake) | MIT，`Copyright (c) 2024 Tw93` | 技术路线与部分实现思路；Tauri 桌面壳、托盘/快捷键/窗口注入模式 |
| [WxReader-fish](https://github.com/AprDeci/WxReader-fish) | MIT（继承 Pake 的 MIT 文本） | 微信读书页面适配思路、老板键/透明窗口/设置项参考 |

本项目保留 MIT 全文与 `Copyright (c) 2024 Tw93`，并增加 `Copyright (c) 2026 NiangJH`。未删除或替换原许可证。

## 运行时与构建依赖

| 依赖 | 许可证 |
|---|---|
| Tauri 2 / WRY / TAO | MIT 或 Apache-2.0 |
| tauri-plugin-global-shortcut | MIT 或 Apache-2.0 |
| tauri-plugin-single-instance | MIT 或 Apache-2.0 |
| tauri-plugin-dialog | MIT 或 Apache-2.0 |
| tauri-plugin-notification | MIT 或 Apache-2.0 |
| serde / serde_json | MIT 或 Apache-2.0 |
| windows-sys | MIT 或 Apache-2.0 |
| Microsoft Edge WebView2 Runtime | Microsoft 许可（系统组件，不随包分发） |

完整依赖及版本以 `Cargo.lock`、`package-lock.json` 为准；各依赖的许可证文本可在其发布包中查阅。
