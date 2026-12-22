## 行为变化

- 关联任务与影响的包、调用方
- 变更前后的行为、兼容性与失败处理

## 验证证据

- [ ] 记录 `pnpm verify` 的退出码、失败与跳过项，附定向检查结果和未验证风险。
- [ ] 运行 `node scripts/rule-index.mjs check`，确认改动路径命中对应规则。

按改动范围勾选适用项，说明未覆盖的场景。

- [ ] 公开契约与状态变更已同步 `docs/architecture/` 下的对应文档，新增测试在撤回业务改动后变红。
- [ ] 已按 `docs/architecture/invariants.md` 核对依赖方向、保护路径和迁移。
- [ ] 看板或 Bot 写入已验证过期版本返回 409，保留较新的数据。
- [ ] 桌面改动已跑 `dotnet build apps/desktop/Hitch.csproj -c Release` 和 `pnpm --filter @hitch/web test test/desktop-ssh.test.ts`，核对本机消息桥、SSH 同源隔离与旧 Web 兼容性。
