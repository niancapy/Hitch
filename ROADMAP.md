# Hitch v2 里程碑

| 阶段 | 交付目标 |
| --- | --- |
| M1 | 工作区、协议与导出，随后实现存储、进程回收、ACP、双形态 Pi 和单机设置 |
| M2 | 控制网关、工作区隔离、Turn 回滚、Web 与桌面审阅 |
| M3 | 节点配对、SSH 发现与部署、跨设备设置和增量同步 |
| M4 | Worker 工种、配额降级、任务交接与编排深度限制 |
| M5 | 跨机挂载、看板门禁、Bot 授权和工程接管 |
| M6 | 双槽升级、自动回退和跨节点追踪 |

当前阶段的协议源在 [hitchd-protocol](crates/hitchd-protocol/src/lib.rs)。后续任务按[子系统边界](docs/architecture/subsystems/README.md)分配。
