# Ticket 8.3 · Web 设置与 Daemon 运行时

在主导航选择「设置」，也可点击顶栏或侧栏底部的运行时名称。窄屏使用底部导航。

## Daemon 运行时

「本机 Daemon」通过同源代理访问，可重命名并设置凭据。添加其他运行时时，填写名称及 HTTP(S) Base URL 或同源路径前缀。每张卡片并发读取 `/health` 和 `/api/main-agent/runtime`，显示连接状态、主机、引擎及已就绪的预设。「全部刷新」重试探测。网络异常时，跨源卡片会列出需在目标 Daemon 的 `HITCH_CORS_ORIGINS` 中允许的页面 origin。

点击「切换」后，对话、任务、审批、事件、节点和引擎操作均使用目标档案。删除活跃远端档案后返回本机。`hitch.runtimes` 保存档案和活跃 ID；Bearer Token 保存在 `hitch.token.<origin>`。同一 origin 的路径前缀共享凭据，编辑到另一 origin 时清空输入框，可在「编辑 → 清除凭据」中即时撤销目标 origin 的本地凭据。首次加载时，旧 `hitch.connection` 的自定义地址迁移为活跃档案。

## ACP 与主 Agent

「重新探测 ACP」向 `/api/main-agent/runtime/detect` 提交 `{ "autoConnect": false }`，「自动连接首选 ACP」提交 `{ "autoConnect": true }`。卡片列出原生 ACP、CLI 回退或未安装状态，以及命令、路径、配置来源和诊断。选择就绪预设可手动连接。Pi 表单和顶栏弹窗使用同一请求校验、脱敏响应和刷新状态。忙碌、配置错误与驱动故障均保留服务端诊断。

## 计算节点与外观

此分区显示活跃 Daemon 的健康详情和 `/api/nodes` 上报的负载、标签与状态。亮暗主题切换与工作台同步。

## 专项验证

运行 `pnpm --filter @hitch/web typecheck && pnpm --filter @hitch/web test && pnpm --filter @hitch/web build`。前端测试使用离线 HTTP 响应，覆盖档案迁移与增删改切、凭据隔离、并发探测与取消、引擎诊断、双向同步和 Pi 密钥处理。
