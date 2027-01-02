# ihub New Tab Extension / ihub 新标签页扩展模板

A zero-dependency Manifest V3 browser extension that turns every new tab in Chrome, Edge, Arc, or Brave into your local `ihub` Information Wall (with dark-mode anti-flash and graceful fallback when `ihub` is offline).

零依赖 Manifest V3 浏览器扩展：让 Chrome / Edge / Arc / Brave 的每个新标签页直达本地 `ihub` 信息墙（防白屏闪烁，本机未启动时支持一键自定义局域网/自托管地址）。

## Install / 安装方式

1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**（开启「开发者模式」）.
2. Click **Load unpacked**（加载已解压的扩展程序）and select this `examples/newtab-extension/` folder.
3. Open a new tab — it opens `http://127.0.0.1:8790/` directly.
