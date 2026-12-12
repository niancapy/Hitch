# 9.3 自定义 ACP

可选的 `vault/acps.yaml` 由本机管理员维护，不能覆盖内置预设。缺少程序时沿用 `unavailable`，以兼容旧客户端。密钥仅通过 `env` 的 `secret://` 引用配置，不要写入参数。

```yaml
version: '1'
providers:
  kimi-cli:
    label: Kimi
    command: kimi
    args: [acp]
    env: { KIMI_API_KEY: 'secret://kimi_key' }
    skills_dir: .kimi/skills
```
