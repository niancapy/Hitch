---
name: repo-hygiene
description: Hitch 阶段复盘或工具、测试、性能退化时按需运行单项检查，支持 tool-speed、test-purge、slop-audit、deep-perf。
---

# Hitch 仓库体检

每次只运行指定的一种模式。先确认范围、提交与工作树状态，按[量化护栏](../../../docs/architecture/invariants.md)记录平台、工具链、缓存和负载。未指定模式时先问清目标。

## 四种模式

- **`tool-speed`**　分段计时 `pnpm verify` 的 Cargo 检查、测试、Clippy、pnpm 类型检查和规则检查，对照 CI 慢步骤，分别复测冷、热缓存。优化构建重复工作，保持门禁与失败语义。
- **`test-purge`**　记录全量基线，按 crate 或 pnpm 包独立、乱序及多 worktree 并发复跑。按[测试规范](../../../docs/rules/test-standards.md)定位端口、全局状态或时间依赖。用撤回实现的反例证明断言有效，保留等价覆盖，禁止跳过或弱化测试。
- **`slop-audit`**　按 [REVIEW.md](../../../REVIEW.md) 核对调用方，识别死代码、空壳封装、复述代码的注释、无效兜底和灌水测试。保留边界校验、错误传播与有依据的兼容分支。
- **`deep-perf`**　限定一个核心路径，提出可证伪的假设，例如事件回放随条数重复查库。固定脱敏样本，对比操作次数、字节数或耗时，附源码位置和复现命令，证据不足时保留未决结论。

## 交付

按收益和风险（Low / Medium / High）排序。仅在授权范围内直接处理低风险项，中高风险项只交证据和方案，等人工确认。每项优化交付同条件实测前后值、验证命令、退出码及残余风险。提交前实跑 `pnpm verify`。
