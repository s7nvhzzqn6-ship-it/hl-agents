// OpenUI 开发环境会自动从 CDN 拉取 Inspect 挂件；离线环境禁用它。
globalThis[Symbol.for("openui.devtools.autoMount")] = true;
