# 安装插件与真宿主烟测

在仓库中使用 Node.js 24 或更高版本，先运行 `npm ci` 安装锁定依赖。

## 安装并启用

运行 `npm run install-plugin` 编译并安装至 `~/.gemini/config/plugins/agy-easy-manager`。安装只复制仓库里已安装的生产依赖，不联网、不修改 `config.json`。在 Antigravity 设置中启用 **AGY Easy Manager** 插件，再启用 `sidecars.agy-easy-manager/gateway`。

只想检查安装产物时，可指定独立目录：

```sh
npm run install-plugin -- --target "./out/plugin-preview"
```

安装目标必须不存在、为空，或已有 `name` 为 `agy-easy-manager` 的 `plugin.json`。同一目标一次只允许一个进程安装，安装锁覆盖构建到发布的全过程。默认编译到本次安装的临时目录，不写仓库的 `dist/`；已有完整构建产物时可传 `--skip-build`，直接使用仓库的 `dist/`。覆盖安装先验证新产物，再撤下旧 `sidecar.json`、替换运行时与清单，校验后原子发布新的 `sidecar.json`。如果进程异常退出留下锁，核实父目录中的锁文件所记录的 PID 和启动时间，确认安装进程已结束后再清理该锁并重试。

## 手动验证真实宿主

优先复用已运行的托管 Sidecar。启用插件和 Sidecar 后，把 `--plugin-dir` 指向已安装插件，把 `--plugin-data` 指向 Sidecar 的 `PLUGIN_DATA`（包含 `gateway.json`，不需要打开或复制该文件）：

```sh
npm run smoke:real-host -- --plugin-dir "<插件目录>" --plugin-data "<PLUGIN_DATA>" --project-a "<Project A ID>" --project-b "<Project B ID>"
```

已在宿主环境中设置 `PLUGIN_ROOT` 和 `PLUGIN_DATA` 时，可以省略这两个目录参数。没有托管握手时，脚本会从已注入 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 和 `ANTIGRAVITY_AGENTAPI_EXE` 的宿主环境启动独立沙盒；也可以传入 `--sandbox` 强制使用临时数据目录。

省略 Project 参数时，脚本优先选择两个不同的 Project。如果可用项目不足，则退回双会话验证，并明确提示这次未验证跨项目路由。脚本创建两个带各自唯一 `metadata.tags` 的 `flash_lite` 会话，从 A 派发信封唤醒 B，等到对应回执，再读完整 `outline`、定位 L1 `turns` 的最终回复并拼接 L2 `step` 分片。L1 回复和 L2 完整正文都须包含本次唤醒的唯一标记。最后逐一核对精确 ID、Project 和创建标签，经 Dry-Run 与确认令牌清理。

创建响应丢失时，脚本会在 10 秒内按创建标签反复核对，包括归档会话。若仍不能确认，stderr 会列出 Project、`metadata.tags` 和已知的精确 ID。按这些信息查询；只有核对到同一次烟测的会话，才手工执行 Dry-Run 和确认删除。

`npm test` 只使用临时插件和 Fake LS，不运行真宿主烟测。
