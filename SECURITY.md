# Security Policy

## 报告渠道

- **首选**：GitHub Security Advisory（Private vulnerability reporting，仓库 Security → Report a vulnerability），免公开、可全程私密沟通。
- 备选：提 [issue](https://github.com/cospi-agent/cospi/issues) 并标题写明 `[security]`（勿在正文放利用细节），维护者会转私密渠道。
- **不要**在公开 issue / PR / commit 中披露未修复的漏洞细节或真实凭据。

## 响应预期

| 阶段 | 目标 |
| --- | --- |
| 确认收到 | 48 小时内 |
| 初步分级（Critical / High / Medium / Low） | 5 个工作日内 |
| 修复或缓解方案 | Critical 7 天内出补丁；High 14 天内；Medium/Low 随下个版本 |
| 披露 | 补丁发布后公开致谢（是否署名由报告者决定） |

支持范围：最新 minor 版本系列（当前 0.2.x）。旧版本请先升级再报告。

## cospi 自身的凭据安全设计（摘要）

cospi 的主打面就是「凭据安全」，以下不变量是安全模型的骨架，改动需在 issue 里显式论证：

- **凭据不落明文**：配置一律 `env:VAR` 引用（未设置=加载即拒）；`env_kv` 加密落盘、`daemon.secret` 独立隔离；`.env`/`*.secret`/`*.pem`/`cospi.db*` 既不入 git 也不入模板。
- **单一脱敏出口**：任何对外/跨节点文本（导出、日志、遥测、同步 delta）必须过 `vault.redact`（已知值含派生形式打码 + 特征密钥规则兜底）。
- **权限白名单硬闸**：插件能力（`submit`/`exec`/`http`/`sync`/…）全部显式声明，未声明即抛；`DEFAULT_PLUGIN_PERMISSIONS` 不含 `pi_extension`、`sync` 等敏感面。
- **最小文件权限**：含凭据的派生文件（如 `cospi-ext-config.json`）强制 `0600`；预检子进程环境白名单隔离 daemon 环境变量。
- **全程可审计**：fail-closed 路径都落审计事件（如 `ticket.hop_limit_exceeded`、`assignment.pi_ext_failed`），删除/回收走 ledger 不静默丢。
- **发布产物自检**：CI 跑 gitleaks 密钥扫描与 `pnpm audit --prod`（见 CONTRIBUTING.md「CI 自检」阈值）。

漏洞面评估请优先看这些边界是否被绕过：模板/插件的路径穿越与符号链接逃逸、预检/子进程的环境泄流、跨节点导出面的脱敏缺口、权限词表的越权引用。
