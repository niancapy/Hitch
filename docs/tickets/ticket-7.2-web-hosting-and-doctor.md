# Ticket 7.2 — Web 静态托管与本机体检

执行 `pnpm build` 后启动 Daemon，浏览器可直接打开 Daemon 地址。默认开发端口为 7421，生产端口为 7420。`HITCH_WEB_DIST_DIR` 可指定构建目录，相对路径基于仓库根目录解析。

静态文件支持 GET 和 HEAD。缺失的前端路由回退至 `index.html`，缺失的资源返回 404。首页每次重新验证缓存，带构建哈希的资源可长期缓存。构建目录或入口缺失时返回 503，并提示执行 `pnpm build`。静态托管依赖 Linux `/proc/self/fd` 校验已打开文件的目录归属，非 Linux 平台会拒绝读取并返回 503，提示静态托管需要 Linux 文件描述符校验。配置 Bearer 后，访问 `/api` 与 `/api/*` 需要令牌，浏览器仍可直接加载页面与访问 `/health`。

在仓库根目录执行 `hitch doctor`，或使用 `hitch doctor --json` 读取 `checks` 数组（`name`、`status`、`detail`）。Node.js 低于 22、必需 Vault 文件缺失或为空、在线 Vault 校验失败时退出 1。缺少可选 CLI、Web 未构建或 Daemon 未启动时报告 warn，仅有 pass/warn 时退出 0。

本地检查尊重 `HITCH_VAULT_DIR`、`HITCH_WEB_DIST_DIR` 和 ACP/PTY 命令覆写，仅检查 CLI 文件与可执行权限。Daemon 检查使用 CLI 的 URL 和令牌参数，健康检查成功后访问 `/api/vault/check`。离线验证运行 `pnpm verify`。
