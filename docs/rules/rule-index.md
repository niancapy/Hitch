# 规则索引

> 由 `node scripts/rule-index.mjs write` 生成，勿手改。改动前运行 `node scripts/rule-index.mjs for <路径…>`。

| 规则 | 读取时机 | 适用路径 |
| --- | --- | --- |
| [Hitch 架构不变量](../architecture/invariants.md) | 调整依赖、状态归属、桌面桥接、构建或安装流程前 | `packages/**`<br>`apps/**`<br>`vault/**`<br>`scripts/**`<br>`package.json`<br>`pnpm-workspace.yaml`<br>`.github/workflows/release.yml` |
| [Hitch 测试规范](test-standards.md) | 新增或修改测试、夹具、测试配置或验证流程前 | `**/test/**`<br>`**/*.test.*`<br>`vitest.config.ts`<br>`apps/installer/test.mjs`<br>`apps/installer/test-linux.sh`<br>`.github/workflows/release.yml` |
