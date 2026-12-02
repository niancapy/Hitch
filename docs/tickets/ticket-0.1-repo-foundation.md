请先阅读根目录的 `AGENTS.md` 和 `ARCHITECTURE.md`。

本次任务为 **Ticket 0.1：初始化 `hitch` Monorepo 地基与蓝绿发布/回滚脚本**。

### 允许创建/修改的文件范围
- `pnpm-workspace.yaml`
- `package.json`
- `tsconfig.base.json`
- `.gitignore`
- `vitest.workspace.ts`（或根 `vitest.config.ts`）
- `scripts/promote.sh`
- `scripts/rollback.sh`
- `vault/memory/.gitkeep`
- `docs/tickets/.gitkeep`

### 具体实现要求
1. **pnpm Monorepo：** 根包名设为 `hitch`（`"private": true`），配置 `packages/*` 和 `apps/*` 为 workspace；Node.js 22+ ESM，TypeScript 5.x 开启 `strict: true`、`noUncheckedIndexedAccess: true`、`moduleResolution: "NodeNext"`。
2. **根 `package.json` 脚本：**
   - `"verify": "pnpm -r --if-present typecheck && pnpm -r --if-present test"`
   - `"build": "pnpm -r --if-present build"`
   - `"start:prod": "node packages/seed/dist/main.js"`
   - `"promote": "bash scripts/promote.sh"`
   - `"rollback": "bash scripts/rollback.sh"`
   - 安装根开发依赖：`typescript`、`tsup`、`vitest`、`@types/node`。
3. **`.gitignore`：** 忽略 `node_modules/`、`dist/`、`.runtime/`、`.worktrees/`、`.hitch/`、`.env`、`*.sqlite*`。
4. **`scripts/promote.sh`（严格 `set -euo pipefail`）：**
   - 接收 1 个参数 `<branch_name>`；未传参时打印用法并退出非 0。
   - 检查当前分支必须为 `main` 且工作区干净（`git status --porcelain` 为空）。
   - 执行 `git tag -f stable/last-good HEAD` 备份当前稳定版本。
   - 执行 `git merge --no-ff "$branch_name"`；合并后自动跑 `pnpm verify && pnpm build`。
   - 若验证或构建失败，自动执行 `git reset --hard stable/last-good` 并报错退出。
5. **`scripts/rollback.sh`（严格 `set -euo pipefail`）：**
   - 确认 `stable/last-good` tag 存在。
   - 执行 `git checkout main && git reset --hard stable/last-good && pnpm build`，并打印回退后的 commit hash。
6. 为两个脚本加上可执行权限（`chmod +x`）。

### 严格禁止（Out of Scope）
- 本次不要创建 `packages/shared`、`packages/seed` 或任何业务源码文件。

### 验收标准（DoD）
- `pnpm install` 与 `pnpm verify` 执行成功（退出码 0）。
- 用 `bash -n scripts/promote.sh && bash -n scripts/rollback.sh` 校验脚本无语法错误。
