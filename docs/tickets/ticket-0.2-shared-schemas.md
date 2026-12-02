请先阅读 `AGENTS.md` 和 `ARCHITECTURE.md`。

本次任务为 **Ticket 0.2：实现 Layer 0 公共契约包 `packages/shared`（`@hitch/shared`）**。

### 允许创建/修改的文件范围
- `packages/shared/**`

### 具体实现要求
1. 初始化 `@hitch/shared`（ESM，配置 `typecheck`、`build`、`test` 脚本，`tsup` 输出 `.js` 与 `.d.ts`）。依赖仅允许 `zod` 和 `ulid`（或使用 Node 原生 `crypto` 实现符合 ULID 字典序规范的 ID 生成器）。
2. **`src/schemas/assets.ts`：** 按 `ARCHITECTURE.md` 第 4 节定义并导出严格的 Zod Schema 及 TypeScript 类型：
   - `SkillFrontmatterSchema`
   - `McpServerSchema` 与 `McpRegistrySchema`
   - `RoleSchema`
3. **`src/schemas/blackboard.ts`：** 按 `ARCHITECTURE.md` 第 5 节定义并导出 5 类实体及状态枚举的 Zod Schema 与 TS 类型：
   - `TaskStatusSchema` / `TaskSchema`
   - `RunStatusSchema` / `RunSchema`
   - `ArtifactKindSchema` / `ArtifactSchema`
   - `ApprovalSourceSchema` / `ApprovalStatusSchema` / `ApprovalSchema`
   - `EventRecordSchema`
4. **`src/utils.ts`：**
   - `generateId(): string`
   - `computeConfigHash(payload: unknown): string`（对 JSON 按 key 递归确定性排序后计算 SHA-256 hex）
   - `isSecretRef(value: string): boolean` 与 `extractSecretName(value: string): string | null`
5. **`src/index.ts`：** 统一出口所有 Schema、类型与工具函数。
6. **单元测试（`test/`）：** 覆盖合法/非法 Schema 校验、`computeConfigHash` 键顺序无关断言、`generateId` 单调递增校验。

### 严格禁止（Out of Scope）
- 禁止引入任何 SQLite、HTTP 框架或 Node 进程调用逻辑；禁止修改 `packages/shared` 以外的任何文件。

### 验收标准（DoD）
- `pnpm verify` 与 `pnpm build` 全部通过（退出码 0）。
