# 安装插件与真宿主烟测

在仓库中使用 Node.js 24 或更高版本，先运行 `npm ci` 安装锁定依赖。

## 安装并启用

运行 `npm run install-plugin` 编译并安装至 `~/.gemini/config/plugins/agy-easy-manager`。安装只复制仓库里已安装的生产依赖，不联网、不修改 `config.json`。在 Antigravity 设置中启用 **AGY Easy Manager** 插件，再启用 `sidecars.agy-easy-manager/gateway`。

只想检查安装产物时，可指定独立目录：

```sh
npm run install-plugin -- --target "./out/plugin-preview"
```

覆盖安装先撤下旧 `sidecar.json`，再替换目标下的 `dist/` 和 `node_modules/`。运行时代码、依赖、清单和规则校验完毕后，才在同目录原子发布新 `sidecar.json`；如果中途失败，修正报错后重新运行安装即可。

## 手动验证真实宿主

在已注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 和 `ANTIGRAVITY_AGENTAPI_EXE` 的 Antigravity 宿主环境中运行 `npm run smoke:real-host`。它使用临时数据目录和一个不绑定 Project 的 `flash_lite` 测试会话，读取 `outline` 和 `turns` 后，经 Dry-Run 和确认令牌删除该会话。若宿主故障导致清理未完成，输出会给出该次烟测的唯一标记，供手工核对。

`npm test` 只使用临时插件和 Fake LS，不运行真宿主烟测。
