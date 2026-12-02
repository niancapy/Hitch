请先阅读根目录的 `AGENTS.md` 和 `ARCHITECTURE.md`，重点核对第 4 节资产 Schema 与第 6 节 Vault 命令契约。

本次任务为 **Ticket 2.1：实现 Layer 1 核心包 `@hitch/core-assets`**。

### 允许创建/修改的文件范围

- `packages/core-assets/**`、本切片文档、`vault/skills/tdd-self-dev/SKILL.md` 及新增依赖所需锁文件。

### 依赖约束

- 内部依赖限于 `@hitch/shared`；外部依赖限于 `yaml`、`zod`。

### 具体实现要求

1. 读取并校验 MCP、Role、Skill 及 Prompt。核对 ID、文件边界、引用关系、scope 与 ACP 透传要求。
2. 按有效 CLI preset 编译基础提示、仓库规则与 Skill。支持内联、工作区文件、按需索引三种模式。
3. 将 MCP 工具白名单取交集、拒绝名单取并集。运行时解析环境或显式注入的密钥，必填项缺失时报错，可选项缺失时跳过并告警。
4. 用脱敏配置生成确定性哈希并原子写入快照。将工作区文件限制在目标目录内。
5. 为 coder 提供测试驱动自开发 Skill，覆盖四种 CLI 的目标路径。

### 验收标准（DoD）

- 真实 Vault 只读校验通过。Vitest 覆盖密钥隔离、权限收窄、路径与符号链接、配置哈希及快照内容。
- 写入用例使用随机临时目录并清理。根目录 `pnpm verify` 与 `pnpm build` 均成功。
