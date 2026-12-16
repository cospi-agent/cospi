# 外部集成联调记录（issue#58）

真实外部服务联调的命令、配置骨架（凭据一律隐去）与结论。**凭据只放本地或 CI Secrets，绝不入库**；外部服务可用性不进默认 CI 必跑路径（可自动化的切片沉淀在 `tools/external-integration-test.mjs`，CI 中 `continue-on-error` 可选运行）。

| # | 链路 | 状态 | 证据/入口 |
| --- | --- | --- | --- |
| 1 | OIDC 资源服务器 | **切片已自动化**（假 IdP RS256 签发 → `verifyJwt` 通/篡改/错 iss/过期/alg=none 全路径）；真 IdP（Auth0/Keycloak 测试租户）待联调 | `node tools/external-integration-test.mjs` ① |
| 2 | OTLP 遥测导出 | **切片已自动化**（本地接收端收 traces/metrics/logs 三流、鉴权头原样带、user/channel/purpose 属性）；真 OTel Collector 容器待联调 | 同上 ③；`tools/otlp-test.mjs`（协议面） |
| 3 | GitHub 同步/MR 进化流 | **webhook 验签切片已自动化**（HMAC 有效 200 / 篡改 401 / 未配 secret 跳过）；真实仓库标签派单→执行→评论/MR 全链路待联调 | 同上 ② |
| 4 | Router 真实对话 | **假网关链路已覆盖**（`tools/release-smoke.mjs`：`cospi chat` 两轮过本地假上游；会话折叠/账本见 `tools/router-fold-test.mjs`）；真实模型网关 3 轮待联调 | `node tools/release-smoke.mjs` |
| 5 | 面板端到端 | **API 面已覆盖**（`/panel`、`/panel/events` SSE、`/v1/admin/tickets`、`/v1/usage` 在 release-smoke 核对）；真实浏览器人工点检待联调 | `node tools/release-smoke.mjs` |

## 配置骨架（凭据隐去）

```jsonc
// oauth.json（假 IdP 同形;真实 IdP 换 issuer/audience 与 JWKS 对应的 public_key_pem/secret）
{ "issuer": "https://idp.test/", "audience": "cospi", "secret": "env:OIDC_CLIENT_SECRET" }

// otlp.json（真实 collector:换 endpoint/OTLP_EXPORTER_OTLP_HEADERS）
{ "enabled": true, "endpoint": "env:OTLP_ENDPOINT", "headers": { "authorization": "env:OTLP_TOKEN" }, "service_name": "cospi", "traces": true, "metrics": true, "logs": true }

// gw.json（真实模型网关:换 base/key/model;router 与 worker 两个 alias 都要配——缺 router 则 cospi chat 报 router alias not configured）
{ "port": 3470, "default_alias": "worker", "aliases": { "router": { "provider": "openai-compatible", "base": "http://127.0.0.1:3425/v1", "key": "env:OPENAI_API_KEY", "model": "auto/deepseek-flash", "class": "l", "transport": "gateway" }, "worker": { "…": "…" } } }

// github-sync 插件（真实仓库:换 repo/token;webhook_secret 与 GitHub webhook 配置一致,验签失败=401 fail-closed）
{ "repo": "your-org/your-repo", "bot_login": "your-bot", "token": "env:GITHUB_TOKEN", "webhook_secret": "env:GITHUB_WEBHOOK_SECRET", "dispatch_label": "cospi" }
```

## 待联调项（需真实外部资源/凭据，逐项开子任务）

1. **真 IdP**：Auth0/Keycloak 测试租户发 id_token，`/panel` 登录与 scope→身份映射实测（产出：截图 + claims 对照）。
2. **真 OTel Collector**（docker/otelcol 二进制）：`otlp.json` 指向它，验证三流入库与属性（产出：collector 侧查询语句）。
3. **真 GitHub 测试仓库**：标签派单 → 工单执行 → 评论回写/MR 创建；HMAC 验签失败 401 复测（产出：链接）。
4. **真实模型网关**：`cospi chat` 3 轮（直接回答/派单/查询状态），核对会话折叠与台账。
5. **真实浏览器面板**：登录、任务流转、SSE 实时、用量表、审批交互（产出：录屏/截图）。

发现的真实集成缺陷单独开 issue（勿混入本记录）。
