# 自托管 Hitch 盲中继

一台主机运行一个 `hitchd relay`。Caddy 在公网终止 TLS，容器内网转发到 8787。中继只处理注册、流控制和不透明记录。端点负责端到端加密与身份验证。路径中的路由令牌、请求来源和流量大小对 TLS 终止点可见。

## 部署

将域名解析到主机，开放 TCP 80、443。在仓库根目录执行下列命令。密钥放在构建上下文之外，容器 UID 65532 需要只读权限。

```sh
export RELAY_DOMAIN=relay.example.com
export RELAY_SECRET_PATH=/etc/hitch-relay/signing-key
sudo install -d -m 0700 /etc/hitch-relay
# 仅在首次部署时生成，轮换前请先安排 Agent 更新凭据。
head -c 32 /dev/urandom | base64 | sudo install -m 0400 -o 65532 /dev/stdin "$RELAY_SECRET_PATH"
docker compose -f deploy/relay/docker-compose.yml up -d --build
docker compose -f deploy/relay/docker-compose.yml ps
curl -fsS "https://$RELAY_DOMAIN/healthz"
curl -sS -o /dev/null -w '%{http_code}\n' "https://$RELAY_DOMAIN/c/invalid/session"
```

预期健康响应只有 `ok=true`、程序版本 `version` 和 `protocol=hitch-relay.v1`。普通 HTTP 请求应返回 403。证书保存在独立卷中。中继以非 root 用户运行，根文件系统只读。Caddy 关闭访问日志并丢弃运行日志。上游负载均衡器也应关闭 URI 和头部记录。

## 凭据

- 默认挂载的文件用于 `RELAY_TOKEN_SECRET_FILE`。离线签发端使用同一份密钥，去掉文件末尾 CR/LF，调用 `hitchd_relay::auth::issue_token(&secret, sub, &th, now, now + 3600)?`。时间单位为 Unix 秒，`sub` 为稳定的非空节点标识。只把签发结果交给 Agent。固定 HS256，载荷为 `aud="hitch-relay"`、`sub`、`th`、`iat`、`nbf`、`exp`，时钟容差 30 秒。
- 使用共享注册密钥时，在启动 Compose 前设置 `export RELAY_SECRET_ENV=RELAY_REGISTRATION_KEY_FILE`，将 `RELAY_SECRET_PATH` 指向共享密钥文件。持有者能注册任意空闲路由。签名密钥与共享密钥应各自独立。
- 直接运行 `hitchd relay` 时，支持 `RELAY_TOKEN_SECRET`、`RELAY_REGISTRATION_KEY` 或各自的 `_FILE`。文件优先，签名模式优先。空值、文件读取失败或缺少密钥会终止启动。重启后所有连接、票据与缓冲都会丢失。部署请保持单实例。

| 选项 | 环境变量 | 默认值 |
| --- | --- | --- |
| `--listen` | `RELAY_LISTEN` | `127.0.0.1:8787` |
| `--flow-stream-window-kb` | `FLOW_STREAM_WINDOW_KB` | 1024 KiB，最小 64 |
| `--resume-grace-s` | `RESUME_GRACE_S` | 30 秒，0 禁用 |
| | `MAX_AGENTS` | 1024 |
| | `MAX_SOCKETS_PER_AGENT` | 128 |
| | `MAX_BUFFERED_MB` | 全局 256 MiB，含记录头和队列记账 |
| | `STALL_TIMEOUT_S` | 60 秒 |

命令行选项覆盖对应环境变量。容器内使用 `0.0.0.0:8787`，宿主机只发布 Caddy 端口。

## hitch-relay.v1 接入

两端都协商 WebSocket 子协议 `hitch-relay.v1`。文本帧为带 `type` 的 JSON，最大 64 KiB。使用 `hitchd_relay::protocol` 的编解码函数。

1. 端点从 32 个随机字节生成无填充 base64url 路由令牌，以其 ASCII 字节的 SHA-256 小写十六进制串作为 `th`。Agent 连接 `/agent?th=<th>`，10 秒内发送 `{"type":"register","v":1,"th":"…","credential":"…"}`。保存 `registered` 的 `epoch`、字节窗口 `window` 和一次性 `resume_ticket`。活连接冲突 4000，注册格式或哈希错误 4002，密钥错误 4003，签名或票据错误 4401。
2. 客户端连接 `/c/<token>/session`，可带 `?kid=...`（默认空，最多 256 字节）。中继生成 32 位小写十六进制流 ID，向 Agent 发送 `open{id,kid}`。Agent 回复 `opened{id}` 后客户端收到 `opened` 和 `ack{through:"0",epoch,id}`。客户端在这条连接上始终使用该 epoch，Agent 使用最近一次注册的 epoch。
3. 二进制帧为 `03 20 | 32 字节 ASCII id | 8 字节大端 offset | 1..65535 字节密文`。双向独立从 0 计数，只计密文。完整消费后以十进制字符串确认下一个字节偏移 `through`，中继按 64 KiB 或 10 ms 合并 ACK。越窗、错位、倒退或停滞关闭对应流。未发现路由返回 404，升级头错误返回 426，等待续接返回 502，达到容量上限返回 503。
4. Agent 断线后在宽限期内以同一主体重新注册，附加 `"resume":{"ticket":"…","streams":[{"id":"…","recv_through":"0","send_through":"0"}]}`。`recv_through` 是 Agent 已消费的记录末端，`send_through` 是 Agent 已发送的记录末端，须与中继已收末端一致。中继轮换票据与 epoch，从确认边界补发客户端发往 Agent 的原始密文，保留客户端连接及反向队列，向新 Agent 重申已收的客户端 ACK。缺失、偏移冲突、溢出或超时的流以 1012 关闭，客户端重新握手。
