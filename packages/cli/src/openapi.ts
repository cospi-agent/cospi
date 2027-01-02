// daemon HTTP 面的 OpenAPI 3.1 描述(纯数据对象,零逻辑零依赖):
//  - /v1/*:packages/cli/src/routes.ts adminRouter 的路由面(含 /v1/admin/* 与新增 /v1/admin/logs/tail);
//  - /v1/auth、/v1/auth/check:票面交换面(Bearer ↔ httpOnly cookie,modelgw auth);
//  - /v1/plugin/{name}/{path}:插件 HTTP 入站面(方法/形制由插件声明);
//  - /panel/*:面板只读面(webview;/panel/events 为 SSE);
//  - /openapi.json:本文档自身。
// #77 权限分级(全文档统一口径):admin 票=全量;普通票(chat/panel/worker)=仅本人资源;
// 他票资源(foreign)=403,查无=404。admin 票面语义见 components.securitySchemes。
// #119 对外控制面 scope 标注(全端点,tools/openapi-test.mjs ⑤⑥ 校验):
//  - x-scope:operation 必填;"public"=零鉴权;否则按固定序 admin|panel|chat|worker 列允许档,
//    档后 :self=仅本人资源(缺列=deny)。例:"admin|chat:self"=admin 全量、chat 仅本人、panel/worker 拒。
//  - x-scope-note:可选,收窄语义的自然语言补充(白名单/仅 manual/残影面等)。
//  - x-scope-matrix:顶层准入矩阵,行 cells(full/self/deny)与各 operation 的 x-scope 逐格一致;
//    external=true 行即对外最小开放集;mcp_tools 行只登记 MCP 工具面(另一实现)。
// 序列化收口:tools/openapi-gen.mjs 生成 docs/openapi.json,tools/openapi-test.mjs 校验漂移与覆盖。
export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "cospi daemon API",
    version: "1.1.0",
    description:
      "cospi 个人数字员工底座 daemon 的 HTTP 只读/命令面(Event → Trigger → Ticket → Executor → Report(+ledger))。" +
      "本文档版本独立于包版本。覆盖 cli 路由面(/v1/*)、票面交换(/v1/auth)、插件入站(/v1/plugin/{name}/{path})与面板只读面(/panel/*)。" +
      "模型网关口(/v1/models、/v1/chat/completions、/admin/health、/admin/reload)不在此文档内。" +
      "鉴权口径(#77):daemon 启动生成 0600 本地凭据 daemon.secret,同机 CLI/MCP 自动携带;" +
      "admin 档(含受信共享票)全量读写、其余档(含**无身份**)仅本人资源、他票资源(foreign)一律 403(查无 404)。" +
      "准入矩阵(#119 对外控制面):全端点 scope 标注见各 operation 的 x-scope/x-scope-note 与顶层 x-scope-matrix," +
      "两者逐格一致(缺标注=红);对外最小开放集=矩阵中 external=true 的行(chat/建票/人回合/token 自管/usage/执行体任务面/看板面/MCP 工具面),其余为本机 admin 运维面。" +
      "错误码统一表(#119):400=坏入参、401=无票/过期/已撤销、403=scope 不够或越权(含 foreign)、404=不存在(或对该票不可见)," +
      "四档同形 {\"error\": string}(个别口附加 ok/hint 字段,见各口描述);405/406/409/410/413/499/5xx 语义见各口。" +
      "版本策略:info.version 独立演进——minor 只加不减(新增端点/字段/示例),删除或改语义先以 x-deprecated 标记废弃一个发布周期再移除,patch 只改描述/示例。" +
      "票面时效(#101 §6):principals.json 票面可带 expires_ts,到点即 401(fail-closed,过期票不复活)。" +
      "SDK 生成潜力:本 spec 为纯 JSON 契约(x-scope 标注机器可读),可直接喂 OpenAPI 生成器产多语言 SDK;暂不实施。",
  },
  servers: [{ url: "http://127.0.0.1:3470", description: "本机 daemon(gw.json 的 port;`cospi daemon` 默认 3470)" }],
  security: [{ bearerAuth: [] }],
  // ---- #119 准入矩阵(权威):cells full=✓全量 / self=✓仅本人 / deny=✗;与各 operation 的 x-scope 逐格一致 ----
  // REST 门=rank 闸(档位表在 @cospi/core 的 access.ts:ACCESS_FACES + rankOfPath — /panel/*=panel 及以上,
  // /admin/reload=仅 admin,其余 /v1/*=chat 及以上;worker 票仅任务面白名单 WORKER_FACES)+ 路由二道闸
  // (管理档门 isAdmin / 票主闸 ticketOwnerGate)。二道闸只卡**档位**,不再把「没带票面」当成全量。
  "x-scope-matrix": {
    legend: {
      full: "✓ 全量(含他人资源,或该口无他人资源维度)",
      self: "✓ 仅本人资源(user/person、本人票/租约相符;他票 403、查无 404)",
      deny: "✗ 拒绝(rank 闸 403 或二道闸 403;worker 仅任务面白名单)",
    },
    note:
      "行与 x-scope 标注逐格一致(tools/openapi-test.mjs ⑥:op x-scope 串 ⇄ cells,缺列=deny,:self=self,其余=full;public 行无 cells)。" +
      "external=true 行=对外最小开放集;mcp_tools 行只登记 MCP 工具面(窄门四工具,另一实现),不挂 spec operation。",
    rows: [
      {
        capability: "零鉴权面(凭证自证/契约文档/面板壳)",
        external: true,
        public: true,
        ops: ["GET /openapi.json", "POST /v1/auth", "POST /v1/auth/exchange", "POST /v1/auth/pair", "POST /v1/auth/claim", "POST /v1/auth/passkey/login/options", "POST /v1/auth/passkey/login/verify", "GET /v1/auth/check", "GET /panel", "GET /panel/login", "GET /v1/oidc/login", "GET /v1/oidc/callback"],
        note: "POST /v1/auth* 请求本体就是凭据(坏票/一次性票重放/过期=401);/v1/auth/check 回登录态不回显票;/panel 静态壳零数据;/panel/login 只答「这台部署开了哪些登录入口」(一个布尔,零数据,登录页据此渲染);passkey 登录两口仅 localhost(challenge 一次性+2min TTL,origin/RP 绑定);OIDC 登录两口是「还没登录」时才走的两条,故零票可达,但 state 一次性 + 绑浏览器侧的一次性 tx cookie(回跳的 state 与本浏览器自己发起的那次对不上=401,不给 Login CSRF / 会话固定留口子)+ PKCE + 认人 fail-closed,认不出人不发票",
      },
      {
        capability: "passkey 注册/凭据管理(/v1/auth/passkey/register/*、/v1/admin/passkeys)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/auth/passkey/register/options", "POST /v1/auth/passkey/register/verify", "GET /v1/admin/passkeys", "DELETE /v1/admin/passkeys"],
        note: "本地 passkey 注册/吊销仅 admin/legacy;RP ID=localhost,Origin 校验拒非 localhost(跨源写一律 403);只存公钥",
      },
      {
        capability: "对话/派单(chat 面)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["POST /v1/chat", "POST /v1/chat/cancel"],
        note: "归因铁律:identity/user 只来自已验证票面或受信渠道面;在途取消会话级 abort。对话回合默认落 kind=chat 回合票(execInline;chat.json ticket:false 回滚直答)",
      },
      {
        capability: "worker 受控落票口(/v1/tickets,替代读 daemon.secret 的提权歪路)",
        external: true,
        cells: { admin: "deny", panel: "deny", chat: "deny", worker: "full" },
        ops: ["POST /v1/tickets"],
        note: "worker 票面(带 assignment 绑定)专属;user/person 取票面,kind 白名单 task|todo;幂等键 <assignment>:<hash16(text)>;限流 20/60s。非 worker 一律 403(handler 二道闸,fail-closed)",
      },
      {
        capability: "提交任务(建票)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /v1/admin/submit"],
        note: "普通票归因强制=仅本人票(自报作废);admin/legacy 全量",
      },
      {
        capability: "审批人回合(triage/ask、triage/reply;票面读写=本人票)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /v1/triage/ask", "POST /v1/triage/reply"],
        note: "票主 user/person 或 admin/legacy;他票 403、查无 404,零副作用",
      },
      {
        capability: "token 自助申请(/v1/tokens/request)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /v1/tokens/request"],
        note: "档位不得高于自身(单调降权,admin 档仅 admin);自助即发/需批按 config/token-policy.json(缺省 admin=自助、受邀者=需批);事件 token.requested/token.issued",
      },
      {
        capability: "token 申请状态(/v1/tokens/requests/{ticket})",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["GET /v1/tokens/requests/{ticket}"],
        note: "仅申请人本人或 admin;全票仅发放时回一次(再查 masked);事件 token.issued",
      },
      {
        capability: "usage 查询(/v1/usage,仅本人行)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["GET /v1/usage"],
        note: "admin/legacy 可看全量或 ?user= 指定;?person= 恒收窄;chat 仅本人账",
      },
      {
        capability: "执行体任务面(/v1/exec/poll、/v1/exec/claim)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "full", worker: "full" },
        ops: ["GET /v1/exec/poll", "POST /v1/exec/claim"],
        note: "worker 白名单直达;rank≥chat 同(chat/admin)。claim 成功随租约发 worker 票面;executor 身份=票面(body 自报与票面不符=伪造 403)",
      },
      {
        capability: "执行体租约面(/v1/exec/heartbeat、/v1/exec/report)",
        external: true,
        cells: { admin: "self", panel: "deny", chat: "self", worker: "self" },
        ops: ["POST /v1/exec/heartbeat", "POST /v1/exec/report"],
        note: "租约只许其 executor(已验证)心跳/回写;归属不符 403 + exec.lease_forbidden/report_forbidden 留痕",
      },
      {
        capability: "看板只读面(/panel/*,本人裁剪)",
        external: true,
        cells: { admin: "full", panel: "self", chat: "self", worker: "deny" },
        ops: ["GET /panel/state", "GET /panel/audit", "GET /panel/report", "GET /panel/history", "GET /panel/events", "GET /panel/tree", "GET /panel/decisions", "GET /panel/trace"],
        note: "只有管理档(admin 档 ∪ 受信共享票)拿全量;panel/chat 等其余档一律按 user 收敛到本人(归档补丁全文面归管理档)。/panel/events 的 SSE live 流另需管理档,?since= JSON 游标页按 principal 收窄",
      },
      {
        capability: "漂移视图(/panel/drift,无属主维度)",
        external: true,
        cells: { admin: "full", chat: "deny", worker: "deny" },
        ops: ["GET /panel/drift"],
        note: "漂移快照无 per-user 属主维度,不能按 user 收窄 ⇒ 整面对非管理档关闭(403)",
      },
      {
        capability: "注册盘点(/panel/registry,配置面)",
        external: true,
        cells: { admin: "full", chat: "deny", worker: "deny" },
        ops: ["GET /panel/registry"],
        note: "配置聚合面归管理档;其余档 403(无 user 维度可收窄)",
      },
      {
        capability: "问一问(/panel/ask,分析建票并当轮执行)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /panel/ask"],
        note: "派单要已验证身份:匿名 403;panel(只读观察)/worker(任务面)档也不派单=403;结论按提问者可见面裁剪(越权诉求=结构化拒绝)",
      },
      {
        capability: "面板 env 残影读(/panel/env GET)",
        external: true,
        cells: { admin: "full", panel: "full", chat: "full", worker: "deny" },
        ops: ["GET /panel/env"],
        note: "残影/打码面(secret 全打码,值零明文),任何在场票面可读",
      },
      {
        capability: "面板 env 写(/panel/env POST/DELETE)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /panel/env", "DELETE /panel/env"],
        note: "admin/legacy 专属;动作入 env.set 域事件(操作者+键名,不含值)",
      },
      {
        capability: "面板技能清单(/panel/skills GET)",
        external: true,
        cells: { admin: "full", panel: "full", chat: "full", worker: "deny" },
        ops: ["GET /panel/skills"],
        note: "已装清单按票面 .can 结果过滤(scope 档位+grants 两闸,非恒全开);env 需求只给键名与设/未设,值零明文",
      },
      {
        capability: "面板技能市场浏览(/panel/skills/market GET)",
        external: true,
        cells: { admin: "full", chat: "deny", worker: "deny" },
        ops: ["GET /panel/skills/market"],
        note: "市场目录面归管理档;其余档 403;市场不可达=空 entries+error 解释(不 500)",
      },
      {
        capability: "技能安装/更新/卸载(/panel/skills POST)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /panel/skills"],
        note: "admin/legacy 专属;与 cospi skill install/remove 同一套链(安全闸 422 零残留/用户改过 409 拒覆盖)",
      },
      {
        capability: "env 残影读(/v1/admin/env GET)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["GET /v1/admin/env"],
        note: "残影面(键名等非敏感),任何在场票面可读;值不出进程",
      },
      {
        capability: "env KV 写(/v1/admin/env POST/DELETE)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/admin/env", "DELETE /v1/admin/env"],
        note: "admin/legacy 专属(env_kv 写)",
      },
      {
        capability: "员工包导出(/v1/admin/employee/export)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["POST /v1/admin/employee/export"],
        note: "任何在场票面可读;员工包导出(自包含 + sha256 校验)",
      },
      {
        capability: "员工包导入(/v1/admin/employee/import)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["POST /v1/admin/employee/import"],
        note: "任何在场票面可写;员工包导入(sha256 校验 + 安全闸)",
      },
      {
        capability: "触发队列(/v1/trigger)",
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["POST /v1/trigger"],
        note: "具名票仅 source=manual;其余 source 需 admin/legacy",
      },
      {
        capability: "票据读(/v1/admin/tickets、/v1/admin/ticket)",
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["GET /v1/admin/tickets", "GET /v1/admin/ticket"],
        note: "普通票仅本人票;他票不可见→404(查无,不区分存在与否)",
      },
      {
        capability: "wiki 面(/v1/wiki/search、tree、page)",
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["GET /v1/wiki/search", "GET /v1/wiki/tree", "GET /v1/wiki/page"],
        note: "检索/正文同 ACL 闸(viewable);?person= 恒收窄;admin 未收窄=全量",
      },
      {
        capability: "wiki 页 ACL(/v1/admin/wiki-acl)",
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /v1/admin/wiki-acl"],
        note: "页主=workspaces/<本人>/ 仅本人;他人页/_shared/普通仓=403 零副作用",
      },
      {
        capability: "工作区提审/自审(/v1/admin/workspace/*)",
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /v1/admin/workspace/curate", "POST /v1/admin/workspace/review", "GET /v1/admin/workspace/pending"],
        note: "curate 仅以本人 person 提审(admin/legacy 例外);review=本人自审或 admin(写者不能审自己的产出)",
      },
      {
        capability: "插件市场目录读(/v1/admin/plugin GET)",
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["GET /v1/admin/plugin"],
        note: "任何在场票面可读;市场不可达降级 {market:[],market_error}",
      },
      {
        capability: "插件管理写(/v1/admin/plugin POST)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/admin/plugin"],
        note: "admin/legacy 专属(plugins 写)",
      },
      {
        capability: "插件热重载(/v1/plugin/reload,开发期)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/plugin/reload"],
        note: "开发期口(P0-2 止血后加二道闸:仅 admin/legacy,其余带票 403——重载=代码与工具注入面)",
      },
      {
        capability: "插件 HTTP 入站(/v1/plugin/{name}/{path})",
        cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" },
        ops: ["GET /v1/plugin/{name}/{path}", "POST /v1/plugin/{name}/{path}"],
        note: "方法/形制由插件声明(api.http 权限);未挂载的 name/path 落 404",
      },
      {
        capability: "身份管理(/v1/admin/identity)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/admin/identity"],
        note: "admin/legacy 专属;bind 所有权=具名票只许绑本人;op=person 建成员 / op=role 改角色也走这一口(降级当场吊销该人 admin 档票面)",
      },
      {
        capability: "邀请码(/v1/admin/invites)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/invites", "POST /v1/admin/invites"],
        note: "admin/legacy 专属(邀请管理)",
      },
      {
        capability: "票面管理(/v1/admin/tokens)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/tokens", "POST /v1/admin/tokens"],
        note: "admin 专属(凭据即身份);动作入 token.issued/rotated/revoked 域事件",
      },
      {
        capability: "被忽略文件面(/v1/admin/ignored-files*)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/ignored-files", "GET /v1/admin/ignored-files/tail", "GET /v1/admin/ignored-files/download", "POST /v1/admin/ignored-files/clean"],
        note: "admin/legacy 专属;敏感红线一律拒",
      },
      {
        capability: "daemon 日志尾行(/v1/admin/logs/tail)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/logs/tail"],
        note: "admin/legacy 专属;行出进程前过出口脱敏",
      },
      {
        capability: "子 agent 生命周期(/v1/admin/agents/lifecycle)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/admin/agents/lifecycle"],
        note: "admin/legacy 专属(启停/退役)",
      },
      {
        capability: "漂移处置(/v1/admin/drift/*)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/admin/drift/scan", "POST /v1/admin/drift/patch", "POST /v1/admin/drift/propose"],
        note: "admin/legacy 专属;补丁含明文凭据=整段抑制",
      },
      {
        capability: "全链视图(/v1/admin/trace)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/trace"],
        note: "admin/legacy 专属(聚合面对降权主体关闭)",
      },
      {
        capability: "用量聚合面(/v1/admin/usage/attrib、compare、recon)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/usage/attrib", "GET /v1/admin/usage/compare", "GET /v1/admin/usage/recon"],
        note: "admin/legacy 专属(聚合面对降权主体关闭;本人账走 /v1/usage)",
      },
      {
        capability: "effect 队列(/v1/admin/effects)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/effects"],
        note: "admin/legacy 专属(聚合面对降权主体关闭)",
      },
      {
        capability: "OTLP 出库面(/v1/admin/otlp/*)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/otlp/config", "PUT /v1/admin/otlp/config", "GET /v1/admin/otlp/status"],
        note: "admin/legacy 专属(外送端点=数据出口面)",
      },
      {
        capability: "授权面写(/v1/admin/grants)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["POST /v1/admin/grants"],
        note: "admin/legacy 专属(单写者:daemon 持 write.lock 期间的唯一在线写入口;非 admin 403)",
      },
      {
        capability: "跨身份只读权限项(/v1/admin/permissions)",
        external: true,
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/permissions", "POST /v1/admin/permissions"],
        note: "跨身份只读的审计面与写面(两种形状:read.all 全量 / read.person:<id> 按人委托):持有清单(谁持有 / 谁给的 / 何时过期)与授予·撤销都只归管理档,非管理档 403 ⇒ 既看不到别人的持有情况,也不给自己发(自授=没有审计)。授予时给 expires 就到期自动失效,不必谁去撤",
      },
      {
        capability: "按人委托自管面(/v1/delegations)",
        external: true,
        cells: { admin: "full", panel: "self", chat: "self", worker: "deny" },
        ops: ["GET /v1/delegations", "POST /v1/delegations"],
        note: "同一张授权清单的**本人自管面**:非管理档只查得到、只写得出**自己名下**那几条(= 决定谁能读我的票),查/写他人名下 = 403。读者=自己一律 400(自授没有审计意义),所以「给自己发跨身份读」在这条面上也没有口子。授予与撤销各落一条 domain_events(person:<被读者>),审计答得出谁给的、什么时候",
      },
      {
        capability: "全局搜索(/v1/admin/search)",
        cells: { admin: "full", panel: "deny", chat: "deny", worker: "deny" },
        ops: ["GET /v1/admin/search"],
        note: "admin/legacy 专属(聚合面对降权主体关闭)",
      },
      {
        capability: "web MCP 工具面(/v1/mcp,无状态 JSON-RPC/SSE)",
        cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" },
        ops: ["POST /v1/mcp"],
        note: "无状态(#152,对齐 MCP 2026-07-28):无 session、无 GET 流(GET→405)、每 POST 自包含;工具级分权:读工具按票收窄、写工具 admin-only;未登记工具 -32602;回包过出口脱敏",
      },
      // ---- MCP 工具面(HTTP 唯一面 /v1/mcp 的工具级分权;#151 单面化后 worker/panel 在闸层 403,不挂 spec operation) ----
      { capability: "MCP: submit_task", external: true, mcp_tools: ["submit_task"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "admin/panel/chat 可调(HTTP 闸:panel 档 rank 不足 → 403),worker 整面 403;归属=票面 Bearer 主体" },
      { capability: "MCP: wiki_search", external: true, mcp_tools: ["wiki_search"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "按 wiki_acl 主体收窄(admin/legacy 全量,#147)" },
      { capability: "MCP: usage_query(仅本人行)", external: true, mcp_tools: ["usage_query"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "非 admin 收窄到本人账(admin 全量)" },
      { capability: "MCP: skill_list(可见性过滤)", external: true, mcp_tools: ["skill_list"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "scope 档位闸 且 grants 闸(skill:<id> read,#146/#147)" },
      { capability: "MCP: skill_get(技能正文)", external: true, mcp_tools: ["skill_get"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "description+meta+SKILL.md 全文;不可见=404 同形(#147)" },
      { capability: "MCP: skill_run", external: true, mcp_tools: ["skill_run"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "需 grants skill:<id> use;不可见/无权=404 同形(#146/#147)" },
      { capability: "MCP: format_list(输出契约清单)", external: true, mcp_tools: ["format_list"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "按票/渠道收窄,无 schema(#134)" },
      { capability: "MCP: format_get(输出契约+schema)", external: true, mcp_tools: ["format_get"], cells: { admin: "full", panel: "deny", chat: "full", worker: "deny" }, note: "渠道外/未注册同形 404(#134)" },
      { capability: "skill 跨实例只读取数面(/v1/skills + /v1/skills/{id}/{path};#148 A 路)", external: true, cells: { admin: "full", panel: "deny", chat: "self", worker: "deny" }, ops: ["GET /v1/skills", "GET /v1/skills/{id}/{path}"], note: "scope 档位闸 且 grants 闸(skill:<id> read,ResourceResolver);不可见/不存在/越界一律 404 同形(no such skill);清单带 dirHash sha256;符号链接不入包" },
    ],
  },
  paths: {
    "/openapi.json": {
      post: {
        "x-scope": "public",
        summary: "本 OpenAPI 文档",
        description: "纯文档面,端点自身零鉴权(不含任何运行时数据)。内容 = JSON.stringify(OPENAPI_SPEC)。",
        security: [],
        responses: {
          "200": {
            description: "OpenAPI 3.1 文档本体",
            content: { "application/json": { schema: { type: "object", description: "本文件 docs/openapi.json 的同形对象" } } },
          },
        },
      },
    },
    "/v1/auth": {
      post: {
        "x-scope": "public",
        summary: "票面换 httpOnly cookie",
        description:
          "POST {token} 换 cospi_token httpOnly cookie(面板/SSE 的 EventSource 不能带 header)。无鉴权口:请求本体就是凭据。" +
          "载荷上限 64KiB(超过 413)。成功回票面 user/scope,不回显 token。",
        security: [],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["token"], properties: { token: { type: "string", description: "daemon.secret 共享票 / principals.json 具名票 / OAuth JWT" } } } } },
        },
        responses: {
          "200": {
            description: "换 cookie 成功;Set-Cookie: cospi_token=<token>; HttpOnly; SameSite=Strict",
            content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, user: { type: "string" }, scope: { type: "string", enum: ["panel", "chat", "admin", "worker"] } } } } },
          },
          "401": { description: "bad token(票面无效)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "413": { description: "body too large(>64KiB)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/auth/passkey/login/options": {
      post: {
        "x-scope": "public",
        summary: "passkey 登录 options（仅 localhost）",
        description: "issue#161:生成 WebAuthn 登录 options（challenge 一次性+2min TTL，绑定 origin）；匿名豁免。RP ID=localhost，仅 http://localhost:<port> 可用。",
        security: [],
        responses: { "200": { description: "PublicKeyCredentialRequestOptions JSON" }, "401": { description: "no passkey registered for this person" } },
      },
    },
    "/v1/auth/passkey/login/verify": {
      post: {
        "x-scope": "public",
        summary: "passkey 登录 verify（发同形票 + cookie）",
        description: "issue#161:校验断言（challenge 一次性；counter 回退/重放/吊销 → 401），成功发 chat 级设备票 + cospi_token HttpOnly cookie。",
        security: [],
        responses: { "200": { description: "{ok,user,scope}; Set-Cookie cospi_token" }, "401": { description: "challenge/origin/counter/吊销 任一失败" } },
      },
    },
    "/v1/auth/passkey/register/options": {
      post: {
        "x-scope": "admin",
        summary: "passkey 注册 options（admin/legacy）",
        description: "issue#161:admin/legacy 给 person 注册 passkey 生成 creation options（challenge 一次性+5min TTL）；非 admin 403，跨源 Origin 403。",
        responses: { "200": { description: "PublicKeyCredentialCreationOptions JSON（rp.id=localhost）" }, "403": { $ref: "#/components/responses/Forbidden" } },
      },
    },
    "/v1/auth/passkey/register/verify": {
      post: {
        "x-scope": "admin",
        summary: "passkey 注册 verify（admin/legacy）",
        description: "issue#161:校验 attestation 并只存公钥（credential_id/person/public_key/counter/transports）；重放/伪 origin → 401。",
        responses: { "200": { description: "{ok,person,credentialId}" }, "401": { description: "challenge/attestation 校验失败" } },
      },
    },
    "/v1/admin/grants": {
      post: {
        "x-scope": "admin",
        summary: "grants 授权面读写(单写者例外面)",
        description: "issue#204 单写者:daemon 全程持 write.lock ⇒ daemon 活着时这是唯一能改授权面的路(CLI 那侧取不到锁即拒写)。action=list 为纯读(答真源并把「真源 ⇄ 派生索引」分叉标成 drift,不回填);action=add|remove 先在事件循环内把派生索引整表对回真源(坏真源 = 拒这一笔,不猜),再重建 catalog,最后才动那一行;未登记资源 404(不给悬空 grant)。",
        security: [{ adminAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["action"], properties: { action: { type: "string", enum: ["list", "add", "remove"] }, subject: { type: "string" }, resource_id: { type: "string" }, level: { type: "string", enum: ["read", "use"] }, note: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok,source,drift,grants[]}(list)或 {ok,grant}(add)/{ok}(remove)", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, source: { type: "string" }, drift: { type: "boolean" } } } } } },
          "400": { description: "JSON 坏 / 真源文件坏 / 缺 subject|resource_id / action 非 list|add|remove", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "grant write denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "非 POST" },
          "500": { description: "授权面写失败(抛错即整笔拒,不落半行)" },
        },
      },
    },
    "/v1/delegations": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "非管理档只回自己名下的委托(被读者=自己);管理档全量",
        summary: "按人委托清单(谁可以读 / 谁可以动我的票与账)",
        description: "一条委托 = 一行 resource_grant(subject=读者 → 某个人的权限项),真源仍是 config/grants.json 那一张授权清单,不另建第二份名单。两种形状都在这条面上:**level=read** → perm:read.person:<被读者> = 放开「看」(跨身份只读),**level=use** → perm:op.person:<被读者> = 放开「动手」(流转 / 审批回复 / 派单);只持 read 只许读,要动手必须另持 use。非管理档只能看见**自己名下**的(即「谁能读 / 谁能动我的东西」),看不见别人名下的;管理档全量。每行给 subject(读者)/ person(被读者)/ level(档位)/ granted_by(谁给的)/ granted_ts / expires_ts(null=不过期)/ active(过期即 false)。",
        security: [{ bearerAuth: [] }],
        responses: {
          "200": { description: "{ok,delegations[]}", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, delegations: { type: "array", items: { type: "object" } } } } } } },
          "403": { description: "无身份(没有可收窄的「自己」)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "非管理档只可写自己名下(person 缺省即自己,写别人名字=403);读者=自己一律 400",
        summary: "授予 / 撤销按人委托(只读档与写档)",
        description: "action=grant 把某个人的数据放开给某个具名读者;action=revoke 收回。body:subject=读者(必填,person:<名> / group:@<组>,`*` 拒),person=被读者(缺省=调用方自己;写别人的名字要管理档,否则 403),level=read|use(缺省 read;read 放开只读,use 放开动手),expires=ISO 过期时刻(缺省不过期),note=说明。subject 与 person 相同 ⇒ 400(自授没有审计意义)。**revoke 按人收回,不按形状收回**:一次把这个人手上的 read 与 use 两档一起收回(少收一档 = 以为关了其实还开着)。写前先把派生索引对回真源(坏真源=拒这一笔,不猜);授予与撤销各落一条 domain_events。",
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["action", "subject"], properties: { action: { type: "string", enum: ["grant", "revoke"] }, subject: { type: "string" }, person: { type: "string" }, level: { type: "string", enum: ["read", "use"] }, expires: { type: "string" }, note: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok,delegation}(grant)或 {ok,revoked[]}(revoke:收回了哪几档)", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } },
          "400": { description: "JSON 坏 / action 非 grant|revoke / subject 缺省或为 `*` / subject=person(自授)/ expires 不是未来的 ISO 时刻", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "delegation write denied: 非管理档写他人名下", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "revoke 一条不存在的委托", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "非 GET|POST" },
          "500": { description: "授权面写失败(抛错即整笔拒,不落半行)" },
        },
      },
    },
    "/v1/admin/permissions": {
      get: {
        "x-scope": "admin",
        "x-scope-note": "持有清单只归管理档(非管理档 403:非管理档看不到别人的持有情况)",
        summary: "跨身份只读权限项持有清单(read.all 全量 + read.person:<id> 按人委托)",
        description: "一条权限项 = 一行 resource_grant(subject → 权限项,level=read),真源与技能/MCP 授权同一张清单(config/grants.json),不另建第二份。两种形状都在这条面上查得到:holders[]=持有 perm:read.all 的(全量),delegations[]=持有 perm:read.person:<id> 的(按人委托,person=被委托只读的那个人)。本面答**此刻真的在效**的持有情况:每行给 subject / granted_by(谁给的)/ granted_ts / expires_ts(何时过期,null=不过期)/ active(过期即 false)。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "{ok,permission,holders[],delegations[]}", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, permission: { type: "string" }, holders: { type: "array", items: { type: "object" } }, delegations: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      post: {
        "x-scope": "admin",
        "x-scope-note": "授予/撤销只归管理档(非管理档 403:不给「自己给自己发跨身份读」留口子)",
        summary: "授予 / 撤销跨身份只读权限项",
        description: "action=grant 给某个具名主体发一条跨身份只读权限项(可带 expires=ISO 过期时刻与 note);action=revoke 收回。resource 缺省=perm:read.all(全量),要按人开洞就写 perm:read.person:<personId>(只放开那个人的票,不给全量);其余值一律 400。subject 只认具名主体(person:<名> / group:@<组>),`*` 一律 400 —— 它等于「任意主体」,拿来当跨身份通行证就是把默认关闭翻成默认打开。写前先把派生索引对回真源(坏真源=拒这一笔,不猜)。",
        security: [{ adminAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["action", "subject"], properties: { action: { type: "string", enum: ["grant", "revoke"] }, subject: { type: "string" }, resource: { type: "string", enum: ["perm:read.all", "perm:read.person:<personId>"] }, expires: { type: "string" }, note: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok,grant}(grant)或 {ok}(revoke)", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } },
          "400": { description: "JSON 坏 / action 非 grant|revoke / subject 缺省或为 `*` / resource 不是那两种形状之一 / expires 不是未来的 ISO 时刻", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "read.all denied: admin/legacy required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "revoke 一条不存在的 grant", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "非 GET|POST" },
          "500": { description: "授权面写失败(抛错即整笔拒,不落半行)" },
        },
      },
    },
    "/v1/admin/passkeys": {
      get: {
        "x-scope": "admin",
        summary: "passkey 凭据清单（admin/legacy；不回公钥）",
        responses: { "200": { description: "{passkeys:[{credential_id,person,counter,transports,created_ts,last_used_ts,revoked_ts}]}" }, "403": { $ref: "#/components/responses/Forbidden" } },
      },
      delete: {
        "x-scope": "admin",
        summary: "吊销 passkey 凭据（admin/legacy）",
        description: "issue#161:?id=<credential_id> 置 revoked_ts；吊销后登录 options/verify 拒。",
        responses: { "200": { description: "{ok:true}" }, "404": { description: "no such active passkey" } },
      },
    },
    "/v1/auth/exchange": {
      post: {
        "x-scope": "public",
        summary: "魔法链接一次性票兑换(issue#112)",
        description:
          "POST {code} 兑换 `cospi panel` 打印的魔法链接票(一次性+默认 2 分钟短命):成功=发设备票(principals.json,label=魔法链接设备)" +
          "并落 cospi_token httpOnly cookie,票即焚(SPA 侧同步清洗 URL hash)。一次性/过期/伪造一律 401(fail-closed);无鉴权口(请求本体就是凭据)。",
        security: [],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string", description: "魔法链接 #ticket= 的一次性票" } } } } },
        },
        responses: {
          "200": {
            description: "兑换成功;Set-Cookie: cospi_token=<设备票>; HttpOnly; SameSite=Strict",
            content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, user: { type: "string" }, scope: { type: "string", enum: ["panel", "chat", "admin", "worker"] } } } } },
          },
          "401": { description: "登录票不存在/已使用(一次性)/已过期", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/auth/pair": {
      post: {
        "x-scope": "public",
        summary: "配对码兑换(issue#112)",
        description: "POST {code} 兑换 `cospi panel pair` 的 6 位配对码(一次性+默认 5 分钟短命,手机/无键盘场景):同 exchange 语义,设备票 label=配对设备。重用/过期 401。",
        security: [],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["code"], properties: { code: { type: "string", description: "6 位配对码" } } } } },
        },
        responses: {
          "200": { description: "兑换成功;Set-Cookie 同 exchange", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, user: { type: "string" }, scope: { type: "string" } } } } } },
          "401": { description: "配对码不存在/已使用/已过期", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/auth/claim": {
      post: {
        "x-scope": "public",
        summary: "受邀认领(issue#112)",
        description:
          "POST {code, person} 认领 owner 面板生成的邀请码(claim_code 语义,一次性+10 分钟):绑定 person 身份后发 chat 级设备票(§33.6 按人收窄面)。" +
          "重放拒(一次性);登录票(login:*)不是认领码,混用拒。",
        security: [],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["code", "person"], properties: { code: { type: "string" }, person: { type: "string", description: "认领人 id(小写字母开头,[a-z0-9._-],≤32)" } } } } },
        },
        responses: {
          "200": { description: "认领成功;Set-Cookie: cospi_token=<chat 级设备票>", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, user: { type: "string" }, scope: { type: "string" } } } } } },
          "401": { description: "认领码不存在/已使用/已过期", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/invites": {
      get: {
        "x-scope": "admin",
        summary: "邀请码列表(issue#112)",
        description: "owner(admin 票面)查看在效未用的 panel 认领码(含受邀者标识与过期时间)。",
        responses: {
          "200": {
            description: "邀请码数组",
            content: { "application/json": { schema: { type: "array", items: { type: "object", properties: { code: { type: "string" }, external_id: { type: "string" }, expires_ts: { type: "string" } } } } } },
          },
          "403": { description: "非 admin 票面", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        "x-scope": "admin",
        summary: "生成邀请码(issue#112)",
        description: "owner(admin 票面)为受邀者生成一次性认领码:同身份重发即废旧码;返回 /panel#claim=<code> 邀请链接。",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", required: ["external_id"], properties: { external_id: { type: "string", description: "受邀者标识" } } } } },
        },
        responses: {
          "201": {
            description: "邀请码(一次性,10 分钟)",
            content: { "application/json": { schema: { type: "object", properties: { code: { type: "string" }, expires_ts: { type: "string" }, link: { type: "string" } } } } },
          },
          "403": { description: "非 admin 票面", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/auth/check": {
      get: {
        "x-scope": "public",
        summary: "bootstrap 登录态探测",
        description: "无鉴权(bootstrap 用,不回显 token):报告闸是否开启(required)与当前凭据是否有效(ok)。",
        security: [],
        responses: {
          "200": {
            description: "登录态",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: { required: { type: "boolean" }, ok: { type: "boolean" }, user: { type: "string" } },
                  required: ["required", "ok"],
                },
              },
            },
          },
        },
      },
    },
    "/v1/chat": {
      post: {
        "x-scope": "admin|chat",
        "x-curl":
          "curl -X POST http://127.0.0.1:3470/v1/chat \\\n" +
          "  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \\\n" +
          "  -d '{\"message\":\"总结一下今天的工作\",\"session\":\"cli-1\"}'",
        summary: "对话/派单(chat 面)",
        description:
          "Router 对话入口。归因铁律:identity/user 只来自已验证票面(principalOf)或受信渠道面(legacy 共享票自报照旧),其余自报一概不采信。" +
          "在途取消见 /v1/chat/cancel。#77:普通票仅本人派单。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["message"],
                properties: {
                  message: { type: "string" },
                  user: { type: "string", description: "仅 legacy 共享票的自报生效" },
                  person: { type: "string", description: "受信面声明/本人票面,否则不采信" },
                  channel: { type: "string" },
                  session: { type: "string", description: "会话键(取消粒度),缺省 default" },
                  identity: { type: "object", description: "受信渠道 resolveSender 入站:{provider,external_id}", properties: { provider: { type: "string" }, external_id: { type: "string" } } },
                },
              },
              example: { message: "总结一下今天的工作", session: "cli-1" },
            },
          },
        },
        responses: {
          "200": {
            description: "Router 回复(ChatReply 形)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["session", "reply"],
                  properties: {
                    session: { type: "string" },
                    reply: { type: "string" },
                    tickets: { type: "array", items: { type: "string" } },
                    toolCalls: { type: "array", items: { type: "object" } },
                    turn: { type: "string", description: "本回合关联键(usage_ledger.turn_ref 对账「调用↔回合」)" },
                    ticket_id: { type: "string", description: "对话回合票 id(kind=chat;config/chat.json ticket 开=默认时存在,可供台账/审计反查)" },
                    assignment_id: { type: "string", description: "本回合绑定的派遣 id(与 ticket_id 成对;回滚直答模式缺省)" },
                  },
                },
                example: { session: "cli-1", reply: "今天共推进 3 张票:…", tickets: ["t-8f2c…"], toolCalls: [], turn: "as-2026…", ticket_id: "tkt_c3a1…", assignment_id: "asg_9e12…" },
              },
            },
          },
          "400": { description: "invalid JSON body / message required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "499": { description: "cancelled(会话被 /v1/chat/cancel 取消)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "502": { description: "上游模型调用失败", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "503": { description: "router alias not configured in gw.json", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/chat/cancel": {
      post: {
        "x-scope": "admin|chat",
        "x-scope-note": "会话级 abort 按主体收窄(#155):admin/legacy 可按会话串清场;其余票面只掐得动自己的在途回合,打别人的串=403",
        summary: "取消在途 chat",
        description: "会话级 abort:命中即中断对应上游调用(不只断客户端连接)。session 缺省 default。在途表按「会话串+归属主体」索引(#155)——会话串可猜,故普通票面跨人取消=403(与 #77 分权口径同形)。",
        requestBody: { content: { "application/json": { schema: { type: "object", properties: { session: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok:true,cancelled:是否真有在途会话被取消}", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, cancelled: { type: "boolean" } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/tickets": {
      post: {
        "x-scope": "worker",
        "x-scope-note": "worker 受控落票口(仅 worker 票面且带 assignment 绑定可用;其余带票 403):user/person 强制取票面,kind 只接 task|todo",
        "x-curl":
          "curl -X POST http://127.0.0.1:3470/v1/tickets \\\n" +
          "  -H 'authorization: Bearer <worker 票面>' -H 'content-type: application/json' \\\n" +
          "  -d '{\"text\":\"把运行仓库的 CI 缓存脚本收拾干净\",\"kind\":\"task\"}'",
        summary: "worker 受控落票(派生票)",
        description:
          "执行体内环境的合法落票口(落票整改:替代「读 daemon.secret 落票」的提权歪路,与「绝不下发执行体」口径对齐)。" +
          "身份=assignment 绑定的 worker 票面(无票 401;非 worker 或无绑定 403);user/person 强制取 assignment 绑定票面,body 自报一律忽略;" +
          "kind 白名单 task|todo,不接 destructive/public/onBehalfOf(worker 不可自升档,fail-closed)。" +
          "幂等键=<assignment>:<sha256(text) 前16位> 记入 ticket.turn_ref(重放=200 deduped,不重复建票);限流每票面 60s ≤20 票(超限 429)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["text"],
                properties: {
                  text: { type: "string", description: "派生任务正文(幂等键=assignment+hash16(text))" },
                  kind: { type: "string", enum: ["task", "todo"], description: "票种标签白名单(缺省 task;白名单外 400)" },
                },
              },
              example: { text: "把运行仓库的 CI 缓存脚本收拾干净", kind: "task" },
            },
          },
        },
        responses: {
          "200": { description: "幂等重放:命中已有票(200 {ok,ticket_id,deduped:true})", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, ticket_id: { type: "string" }, deduped: { type: "boolean" } } } } } },
          "201": { description: "新建派生票(201 {ok,ticket_id,assignment_id})", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" }, ticket_id: { type: "string" }, assignment_id: { type: "string" } } } } } },
          "400": { description: "invalid JSON / text 缺失 / kind 白名单外 / 建票被引擎拒(fail-closed)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { description: "unauthorized(无票面)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "非 worker 票面 / 无 assignment 绑定 / 绑定派遣已不存在(worker 不可自升档)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "429": { description: "限流:每票面 60s 窗口 ≤20 票", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/submit": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "普通票归因强制=仅本人票(自报作废);admin/legacy 全量",
        "x-curl":
          "curl -X POST http://127.0.0.1:3470/v1/admin/submit \\\n" +
          "  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \\\n" +
          "  -d '{\"text\":\"巡检仓库并整理 TODO\",\"lane\":\"cli\",\"maxCalls\":8}'",
        summary: "提交任务(建票)",
        description:
          "建 Ticket 的命令面。归因:已验证票面 user 强制(自报作废);legacy 受信渠道面自报照旧;identity 命中映射才换 person。" +
          "#321:票面主体=trigger(整串 `@<instance>/<lane>/<identity>`,调用方给;给不出用 lane/user 兜底拼)+ consumer(为谁)。" +
          "#77:普通票仅本人;admin 全量。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["text"],
                properties: {
                  text: { type: "string" },
                  trigger: { type: "string", description: "整串来源 `@<instance>/<lane>/<identity>`(调用方拼好);缺省用 lane/user 兜底" },
                  lane: { type: "string", description: "传输道/来源系统(trigger 中段;仅未给 trigger 时兜底用)" },
                  replyTo: { type: "string", description: "回推投递地址 `adapter:target`(落 trigger_msg.channel)" },
                  alias: { type: "string" },
                  user: { type: "string", description: "仅 legacy 自报生效" },
                  consumer: { type: "string", description: "这张票为谁做(waiting_human 收件人)" },
                  person: { type: "string", description: "已移除:用 consumer(传了即 400)" },
                  identity: { type: "object", properties: { provider: { type: "string" }, external_id: { type: "string" } } },
                  envTier: { type: "string", enum: ["l1"] },
                  repo: { type: "string" },
                  execHint: { type: "string", enum: ["external", "human"] },
                  caps: { type: "array", items: { type: "string" } },
                  kind: { type: "string", enum: ["triage"] },
                  maxCalls: { type: "number" },
                  maxTokens: { type: "number" },
                  public: { type: "boolean" },
                  destructive: { type: "string", enum: ["artifact", "reversible", "irreversible"] },
                  reviewOf: { type: "string" },
                },
              },
              example: { text: "巡检仓库并整理 TODO", lane: "cli", maxCalls: 8 },
            },
          },
        },
        responses: {
          "201": {
            description: "建票成功 {ok:true,ticketId,triggerId,assignmentId}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok", "ticketId"],
                  properties: {
                    ok: { type: "boolean" },
                    ticketId: { type: "string" },
                    triggerId: { type: "string" },
                    assignmentId: { type: "string" },
                  },
                },
                example: { ok: true, ticketId: "t-8f2c…", triggerId: "tr-31a…", assignmentId: "as-9d4…" },
              },
            },
          },
          "400": { description: "invalid JSON body / text required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/identity": {
      post: {
        "x-scope": "admin",
        summary: "身份管理(list/issue/bind/revoke/person/role)",
        description: "admin/legacy 专属(chat/降权票连认领码都发不了)。bind 所有权:具名票只许绑本人(不符 403 + identity.bind_forbidden 留痕)。person/role 两 op 建成员与改角色:重名建人不产生第二份档案,降级当场吊销该人 admin 档票面并留 person.role_changed(答得出谁降的、什么时候)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["op"],
                properties: {
                  op: { type: "string", enum: ["list", "issue", "bind", "revoke"] },
                  provider: { type: "string" },
                  external_id: { type: "string" },
                  code: { type: "string" },
                  person: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "op 结果(persons/identities/pending、认领码、绑定/解绑结果)", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / 参数缺失 / 未知 op", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "identity admin requires admin scope / 绑定他人的身份(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/trigger": {
      post: {
        "x-scope": "admin|chat",
        "x-scope-note": "具名票仅 source=manual;其余 source 需 admin/legacy",
        summary: "入触发队列",
        description:
          "事件入 trigger_queue(source ∈ manual|webhook|cron|domain|watchdog|channel)。具名票仅允许 source=manual;其余 source 需 admin/legacy。" +
          "过滤只决定进不进 Router,ignore 一定留痕计数。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["kind", "text"],
                properties: { kind: { type: "string" }, text: { type: "string" }, source: { type: "string", enum: ["manual", "webhook", "cron", "domain", "watchdog", "channel"] }, key: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "入队成功 {ok:true,...}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / kind 和 text 必填 / 未知 source", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "trigger source denied: 全局触发队列(具名票仅允许 manual)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/exec/poll": {
      get: {
        "x-scope": "admin|chat|worker",
        "x-scope-note": "worker 白名单直达(/v1/exec/* 任务面);rank≥chat 同(chat/admin)",
        summary: "执行体拉任务",
        description: "拉取协议第一步(中心永不主动连执行体):空数组=正常。executor 出身=已验证票面优先,legacy 自报照旧。worker 票面可达。",
        parameters: [
          { name: "caps", in: "query", description: "逗号分隔能力表", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 5 } },
          { name: "executor", in: "query", description: "仅 legacy 共享票的自报生效", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{tasks:[...]}", content: { "application/json": { schema: { type: "object", properties: { tasks: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/exec/claim": {
      post: {
        "x-scope": "admin|chat|worker",
        "x-scope-note": "worker 白名单直达;executor 身份=票面(body 自报与票面不符=伪造 403);成功随租约发 worker 票面",
        summary: "认领任务(单行 CAS,冲突 409)",
        description:
          "issue#18:executor 身份=token 票面,不接受 body 覆盖(具名票自报名与票面不符=伪造 403 零副作用)。成功随租约发 worker 票面(任务面)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ticket_id"],
                properties: { ticket_id: { type: "string" }, caps: { type: "array", items: { type: "string" } }, executor: { type: "string" }, ttl_ms: { type: "number" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "认领成功 {ok,leaseId,token(worker 票面)}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "executor forgery refused: executor 身份=token 票面", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "CAS 冲突(已被他人认领)", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/v1/exec/heartbeat": {
      post: {
        "x-scope": "admin:self|chat:self|worker:self",
        "x-scope-note": "租约只许其 executor(已验证)心跳;归属不符 403 + exec.lease_forbidden 留痕",
        summary: "租约心跳(续租,失效 410)",
        description: "P0-3:租约只许其 executor(已验证)心跳;归属不符 403 + exec.lease_forbidden 留痕。",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["lease_id"], properties: { lease_id: { type: "string" } } } } } },
        responses: {
          "200": { description: "续租成功", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "lease ownership mismatch (see exec.lease_forbidden event)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "410": { description: "租约已失效(过期被 watchdog 回收)", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/v1/exec/report": {
      post: {
        "x-scope": "admin:self|chat:self|worker:self",
        "x-scope-note": "回写必须来自该租约的 executor(已验证);不符 403 + exec.report_forbidden 留痕",
        summary: "回写执行结果 + 用量",
        description: "P0-3:回写必须来自该租约的 executor(已验证),不符 403 + exec.report_forbidden 留痕;迟到回执 409 并写 exec.late_report。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["lease_id"],
                properties: {
                  lease_id: { type: "string" },
                  ok: { type: "boolean" },
                  result: { type: "string" },
                  error: { type: "string" },
                  usage: { type: "object", properties: { tokens_in: { type: "number" }, tokens_out: { type: "number" }, cost: { type: "number" } } },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "回执成功", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "lease ownership mismatch (see exec.report_forbidden event)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "late report rejected (see exec.late_report event)", content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
    "/v1/usage": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "chat 仅本人账;admin/legacy 可 ?user= 指定;?person= 恒收窄",
        summary: "用量台账汇总",
        description:
          "#77:chat 级票只见本人与被委托只读的那几个人;admin/legacy 可看全量或指定 user;?person= 收窄到该人(admin/legacy 也照此收口)。汇总按 basis(settled / reported_external)分列,unreported 单独计数。",
        parameters: [
          { name: "user", in: "query", description: "非管理档只可指定自己,或显式持有 perm:read.person:<id> 的那个人;其余夹回本人", schema: { type: "string" } },
          { name: "person", in: "query", description: "查看视角收窄(门面每请求带人)", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{rows:[...]}", content: { "application/json": { schema: { type: "object", properties: { rows: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/sessions/{assignment}": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "会话是执行上下文,不是可授权资源 ⇒ 按 assignment 归属收窄;他人名下与查无**同形 404**(不给枚举他人 assignment 的口子)",
        summary: "执行会话读面(工具台账 + 工具耗时 p50/p95)",
        description:
          "#284:一条 assignment 的工具调用台账与耗时分位数。真源 = `tool_history` 一份(与 `logTool`/`toolHistory` 同一份),不另立第二份工具台账。" +
          "p50/p95 用最近秩口径(口径真源 = `engine.ts` 的 `nearestRankPercentile`):样本 < 2 或 `durationMs` 未知 ⇒ `null`,不给「看起来有数」的假数。" +
          "非管理档只可读到**票面绑定**在自己名下的 assignment;他人名下与不存在的 assignment 一律 404 同形。",
        parameters: [{ name: "assignment", in: "path", required: true, description: "assignment id(非 ticket id)", schema: { type: "string" } }],
        responses: {
          "200": {
            description: "{assignmentId,ticketId,status,tools[],p50Ms,p95Ms,latencySamples}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    assignmentId: { type: "string" },
                    ticketId: { type: ["string", "null"] },
                    status: { type: ["string", "null"] },
                    tools: { type: "array", items: { type: "object" } },
                    p50Ms: { type: ["number", "null"] },
                    p95Ms: { type: ["number", "null"] },
                    latencySamples: { type: "number" },
                  },
                },
              },
            },
          },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/triage/ask": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "票主 user/person、admin/legacy,或**持有该成员的 perm:op.person:<id> 委托**者;其余他票 403、查无 404——零副作用",
        summary: "人工反问(带候选选项)",
        description: "issue#18 票据归属闸 + #256 按人委托写:admin/legacy、票主(user/person 相符),或**被委托操作这个人**的持有 perm:op.person:<id> 者,才可动人回合;其余他票 403、查无 404——零副作用。只持 perm:read.person:<id>(委托只读)在这里仍 403:读与写两条判定各答一次。反问必须给候选选项。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["ticket_id", "question"],
                properties: {
                  ticket_id: { type: "string" },
                  question: { type: "string" },
                  options: { type: "array", items: { type: "string" } },
                  default_option: { type: "string" },
                  deadline_hours: { type: "number" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "反问已挂上 {ok:true,...}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / 回执不在候选等", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ticket write denied: ticket(仅票主 user/person 或 admin)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/triage/reply": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "票主 user/person、admin/legacy,或**持有该成员的 perm:op.person:<id> 委托**者;其余他票 403、查无 404——零副作用",
        "x-curl":
          "curl -X POST http://127.0.0.1:3470/v1/triage/reply \\\n" +
          "  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \\\n" +
          "  -d '{\"ticket_id\":\"t-8f2c…\",\"choice\":\"按方案 A 继续\"}'",
        summary: "人工回执(必须属于候选)",
        description: "与 /v1/triage/ask 同闸(票主、admin/legacy,或持有该成员 perm:op.person:<id> 委托的人;其余他票 403、查无 404)。超时按默认选项继续并标 assumed。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["ticket_id", "choice"], properties: { ticket_id: { type: "string" }, choice: { type: "string", description: "必须属于候选" } } },
              example: { ticket_id: "t-8f2c…", choice: "按方案 A 继续" },
            },
          },
        },
        responses: {
          "200": {
            description: "回执成功 {ok:true}",
            content: {
              "application/json": {
                schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" }, error: { type: "string", description: "失败原因(400 时)" } } },
                example: { ok: true },
              },
            },
          },
          "400": { description: "invalid JSON body / choice 不在候选", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ticket write denied: ticket(仅票主 user/person 或 admin)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/tokens/request": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "档位不得高于自身(单调降权,admin 档仅 admin);自助即发/需批按 config/token-policy.json(缺省 admin=自助、受邀者=需批)",
        summary: "token 自助申请(面板自助 + TTL + 需批模式)",
        description:
          "issue#119 token 自助:POST {scope, ttl_hours?, note?} 申请一张本人 scoped 票——档位不得高于自身(单调降权;非 admin 申请 admin 档=403)," +
          "ttl_hours 缺省 72、上限 720(30 天,#101 §6 时效哲学)。发放两模式走 config/token-policy.json(缺省:admin=自助即发,受邀者=需批):" +
          "自助即发=回 {ok, token, user, scope, expires_ts};需批=进 Inbox 审批链(kind=token-request,role=approval,选项 批准/拒绝),回 {ok:true, pending:true, ticket}。" +
          "需批结果经 GET /v1/tokens/requests/{ticket} 领取(全票仅发放时回一次)。" +
          "事件 token.requested / token.issued(token.* 家族,入 domain_events 可审计;作废见 token.revoked)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["scope"],
                properties: {
                  scope: { type: "string", enum: ["admin", "panel", "chat", "worker"], description: "申请档位(≤ 自身档位;admin 档仅 admin 可申请)" },
                  ttl_hours: { type: "number", minimum: 1, maximum: 720, default: 72, description: "有效期(小时;缺省 72)" },
                  note: { type: "string", maxLength: 200, description: "用途备注(入审批票面)" },
                },
              },
              example: { scope: "chat", ttl_hours: 72, note: "CI 流水线" },
            },
          },
        },
        responses: {
          "200": {
            description: "自助即发 {ok,token,user,scope,expires_ts} / 需批 {ok:true,pending:true,ticket}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ok"],
                  properties: {
                    ok: { type: "boolean" },
                    token: { type: "string", description: "新票(自助即发模式;掩码红线见 /v1/admin/tokens)" },
                    user: { type: "string" },
                    scope: { type: "string", enum: ["admin", "panel", "chat", "worker"] },
                    expires_ts: { type: ["string", "null"], description: "有效截止(ISO;null=不过期)" },
                    pending: { type: "boolean", description: "true=需批模式" },
                    ticket: { type: "string", description: "审批票 id(需批模式)" },
                  },
                },
                examples: {
                  self: { summary: "自助即发", value: { ok: true, token: "cst_ab12…", user: "alice", scope: "chat", expires_ts: "2026-12-21T08:00:00.000Z" } },
                  approval: { summary: "需批模式", value: { ok: true, pending: true, ticket: "t-8f2c…" } },
                },
              },
            },
          },
          "400": { description: "invalid JSON body / bad scope(许 admin/panel/chat/worker)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { description: "无票/过期/已撤销(统一 {error} 信封)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "越权申请:scope 不得高于自身(单调降权,fail-closed);事件 token.requested(mode=denied)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
        "x-curl":
          "curl -X POST http://127.0.0.1:3470/v1/tokens/request \\\n" +
          "  -H 'authorization: Bearer <token>' -H 'content-type: application/json' \\\n" +
          "  -d '{\"scope\":\"chat\",\"ttl_hours\":72,\"note\":\"CI 流水线\"}'",
      },
    },
    "/v1/tokens/requests/{ticket}": {
      parameters: [{ name: "ticket", in: "path", required: true, description: "审批票 id(POST /v1/tokens/request 需批模式回传)", schema: { type: "string" } }],
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "仅申请人本人或 admin(票主闸);全票仅发放时回一次(再查 masked)",
        summary: "token 申请状态查询(发放仅一次交付)",
        description:
          "issue#119:查审批票的 token 申请状态。pending=待批;rejected=拒(不发);issued=批准已发——" +
          "首次查询完成发放并回全票(仅此一次),此后同票再查回掩码 {token: <masked>, masked: true}。" +
          "admin/legacy 或申请人本人(票主闸:他票 403、查无 404)。事件 token.issued(via=approval)。",
        responses: {
          "200": {
            description: "{status,ticket?,scope,token?,expires_ts?,masked?}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: {
                    status: { type: "string", enum: ["pending", "issued", "rejected"] },
                    ticket: { type: "string" },
                    scope: { type: "string", enum: ["admin", "panel", "chat", "worker"] },
                    token: { type: "string", description: "issued 首查=全票(仅一次);再查=掩码" },
                    expires_ts: { type: ["string", "null"] },
                    masked: { type: "boolean", description: "true=非首查,token 为掩码" },
                  },
                },
                examples: {
                  pending: { summary: "待批", value: { status: "pending", ticket: "t-8f2c…", scope: "chat" } },
                  issued: { summary: "批准并发放(首查)", value: { status: "issued", token: "cst_ab12…", scope: "chat", expires_ts: "2026-12-21T08:00:00.000Z" } },
                  issued_masked: { summary: "已发放(再查脱敏)", value: { status: "issued", token: "cst_…9f3c", scope: "chat", masked: true } },
                  rejected: { summary: "已拒", value: { status: "rejected", ticket: "t-8f2c…", scope: "chat" } },
                },
              },
            },
          },
          "401": { description: "无票/过期/已撤销(统一 {error} 信封)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ticket write denied: 仅申请人本人或 admin(他票 403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such token request / no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/wiki-acl": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "页主=workspaces/<本人>/ 仅本人;他人页/_shared/普通仓=403 零副作用",
        summary: "wiki 页 ACL 单写者入口",
        description: "CLI wiki --acl 的单写者入口(CLI 不直写 SQLite)。#77:admin/legacy 或页主(workspaces/<caller>/ 本人页);他人页/_shared/普通仓=403 零副作用。无行视为 public,坏值 fail-closed。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["target", "acl"],
                properties: { target: { type: "string", description: "<repo>/<path.md>" }, acl: { description: "public 或非空名单", oneOf: [{ type: "string", enum: ["public"] }, { type: "array", items: { type: "string" } }] } },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true,target,acl}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / target 或 acl 形不合法", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "wiki-acl denied: wiki 页(workspaces/<person>/ 仅本人;其余仓与 _shared 仅 admin)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/env": {
      get: {
        "x-scope": "admin|chat",
        "x-scope-note": "残影面(键名等非敏感),任何在场票面可读;值不出进程",
        summary: "env KV 列表(残影)",
        description: "只能设不能读:GET 只回键名残影等非敏感面;值不出进程(出口脱敏口径)。任何在场票面可读。",
        responses: {
          "200": { description: "{rows:[...]}", content: { "application/json": { schema: { type: "object", properties: { rows: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      post: {
        "x-scope": "admin",
        summary: "env KV 写",
        description: "admin/legacy 专属(env_kv 写)。key 需为环境变量名形([A-Za-z_][A-Za-z0-9_]*)。",
        security: [{ adminAuth: [] }],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["key", "value"], properties: { key: { type: "string" }, value: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok:true,hint}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / key 形不合法", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "admin scope required(env_kv 写)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      delete: {
        "x-scope": "admin",
        summary: "env KV 删",
        description: "admin/legacy 专属。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "key", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "{ok:true}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "admin scope required(env_kv 删)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "method not allowed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/employee/export": {
      post: {
        "x-scope": "admin|chat",
        "x-scope-note": "任何在场票面可读;员工包导出(自包含 + sha256 校验)",
        summary: "员工包导出",
        description: "任何在场票面可读。导出员工清单 + 能力包 + sha256 校验,自包含格式。",
        responses: {
          "200": { description: "{ok:true,manifest:EmployeePackage}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/employee/import": {
      post: {
        "x-scope": "admin|chat",
        "x-scope-note": "任何在场票面可写;员工包导入(sha256 校验 + 安全闸)",
        summary: "员工包导入",
        description: "任何在场票面可写。导入员工包,sha256 校验 + 安全闸(同 template.ts 口径)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["manifest"], properties: { manifest: { type: "object" } } },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true,imported:EmployeeImportResult}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid manifest / sha256 mismatch", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/plugin": {
      get: {
        "x-scope": "admin|chat",
        "x-scope-note": "任何在场票面可读;市场不可达降级 {market:[],market_error}",
        summary: "插件市场目录 + 已装清单",
        description: "任何在场票面可读;市场不可达时降级回 {market:[],market_error}。",
        responses: {
          "200": { description: "{market_url,market_is_default,market,installed}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      post: {
        "x-scope": "admin",
        summary: "插件管理(install/enable/disable/remove/market/source-*)",
        description: "admin/legacy 专属(plugins 写)。op ∈ install|enable|disable|remove|market|source-add|source-remove|source-use。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["op"],
                properties: { op: { type: "string", enum: ["install", "enable", "disable", "remove", "market", "source-add", "source-remove", "source-use"] }, name: { type: "string" }, from: { type: "string" }, url: { type: ["string", "null"], description: "market: null/default=回官方市场" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "op 结果", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / unknown op / 参数缺失", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "admin scope required(plugins 写)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "没有插件: <name>", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/tickets": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "普通票仅本人票(user/person 相符);?person= 恒收窄;public 票恒可见",
        summary: "票据列表",
        description: "#77:admin/legacy 全量;普通票仅本人(user/person 相符);?person= 收窄(admin/legacy 也照收);public 票恒可见。",
        parameters: [
          { name: "stage", in: "query", schema: { type: "string" } },
          { name: "person", in: "query", description: "查看视角收窄", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{tickets:[...]}", content: { "application/json": { schema: { type: "object", properties: { tickets: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/ticket": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "可见性同列表;他票不可见→404(查无,不区分存在与否)",
        summary: "票据详情",
        description: "#77:可见性同列表;他票不可见 → 404(查无,不区分存在与否)。issue#236 &track=N:回包加 data.tool_trace(跨派遣逐工具轨迹,每派遣 ≤N 条)。",
        parameters: [
          { name: "id", in: "query", required: true, schema: { type: "string" } },
          { name: "track", in: "query", description: "issue#236:每派遣 ≤N 条工具轨迹(1..1024 clamp);带此参回包加 data.tool_trace,缺省=形状不变", schema: { type: "integer", minimum: 1, maximum: 1024 } },
        ],
        responses: {
          "200": { description: "票 + 阶段/分派等详情", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "no such ticket (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/wiki/search": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "检索 SQL 带 principal 谓词;?person= 恒收窄;admin 未收窄=全量",
        summary: "wiki 检索",
        description: "检索 SQL 带 principal 谓词;?person= 即收窄(含 admin/legacy);admin/legacy 且未收窄时全量(all)。",
        parameters: [
          { name: "q", in: "query", required: true, schema: { type: "string" } },
          { name: "repo", in: "query", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 20 } },
          { name: "person", in: "query", schema: { type: "string" } },
          { name: "source", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{query,hits:[...]}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "q required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/wiki/tree": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "收窄口径同 /v1/wiki/search",
        summary: "wiki 目录树",
        description: "收窄口径同 /v1/wiki/search。",
        parameters: [{ name: "person", in: "query", schema: { type: "string" } }],
        responses: {
          "200": { description: "{repos:[...]}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/wiki/page": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "ACL 闸 viewable(repo,path,person);?person= 恒收窄",
        summary: "wiki 页正文",
        description: "ACL 闸:清单收窄了正文照给=泄漏原样在,故正文同闸 viewable(repo,path,person)。",
        parameters: [
          { name: "repo", in: "query", required: true, schema: { type: "string" } },
          { name: "path", in: "query", required: true, schema: { type: "string" } },
          { name: "person", in: "query", schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "页内容", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "acl: page not viewable by this principal", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "page not found", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/tokens": {
      get: {
        "x-scope": "admin",
        summary: "票面清单(掩码)",
        description: "issue#77 凭据即身份:admin 专属。token 永远掩码回显(maskToken),动作入 domain_events(token.issued|rotated|revoked)可审计。#261 起一并回显 last_used_ts(最近一次鉴权命中)与 created_by(谁签发的)。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "[{token(掩码),user,scope,label,created_ts,created_by,last_used_ts,expires_ts}]", content: { "application/json": { schema: { type: "array", items: { type: "object" } } } } },
          "403": { description: "token 管理仅 admin(凭据即身份:admin token=管理员)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
      post: {
        "x-scope": "admin",
        summary: "票面签发/轮换/作废",
        description: "admin 专属(fail-closed);单写者=daemon 命令面。#77:admin token=管理员(全量);普通票仅本人;foreign 403。#261:rotate/revoke 必须显式带 match —— key 只动 who 给的那一把,user 动该人全部(缺省 key = 最小口径,绝不静默只删一把)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                properties: { action: { type: "string", enum: ["issue", "rotate", "revoke"], default: "issue" }, who: { type: "string", description: "action=issue/rotate/revoke 的定位对象:match=key 时是完整票面,match=user 时是用户名" }, match: { type: "string", enum: ["key", "user"], default: "key", description: "#261 一人多 key:按把还是按人。缺省 key(最多只影响一把)" }, scope: { type: "string", enum: ["admin", "panel", "chat", "worker"] }, hard_cny: { type: "number" }, soft_cny: { type: "number" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "新票/轮换结果", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "token 管理仅 admin", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "无匹配凭据(who=用户名或旧票)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/workspace/curate": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "curate 仅以本人 person 提审(admin/legacy 例外)",
        summary: "工作区内容提审",
        description: "issue#26(a) 工作区写收口 daemon 命令面(单写者)。curate 只以本人 person 提审(admin/legacy 例外;缺 person 400/403)。knowledge/memory 两态。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["path", "content"],
                properties: { kind: { type: "string", enum: ["knowledge", "memory"] }, path: { type: "string" }, content: { type: "string" }, summary: { type: "string" }, tags: { type: "string" }, person: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "201": { description: "{ok:true,id}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / admin 缺 person", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "curate 只能以本人 person(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "workspace store unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/workspace/review": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "本人自审或 admin/legacy;写者不能审自己的产出(互审换执行体)",
        summary: "工作区内容审(approve/reject)",
        description: "review=本人自审或 admin/legacy(审他人 pending=403)。写者不能审自己的产出(互审换执行体)。卡壳状态可重试,已拒/查无 409。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["id", "decision"], properties: { id: { type: "string" }, decision: { type: "string", enum: ["approve", "reject"] }, by: { type: "string" } } },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / id 与 decision 必填", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "review 只能审本人 pending(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "409": { description: "不可审(已拒/查无;卡壳状态可重试)", content: { "application/json": { schema: { type: "object" } } } },
          "503": { description: "workspace store unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/workspace/pending": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "admin 全量;普通票仅本人 person 条目;?person= 恒收窄",
        summary: "工作区待审/卡壳清单",
        description: "#77:admin 全量;普通票仅本人 person 条目;?person= 收窄。",
        parameters: [{ name: "person", in: "query", schema: { type: "string" } }],
        responses: {
          "200": { description: "{rows:[pending...,stuck...]}", content: { "application/json": { schema: { type: "object", properties: { rows: { type: "array", items: { type: "object" } } } } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "workspace store unavailable", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files": {
      get: {
        "x-scope": "admin",
        summary: "被忽略文件枚举",
        description: "issue#34:枚举工程目录被忽略文件清单(分类/可删性/原因)。admin 门与 /v1/admin/logs/tail 同口径(admin/legacy required)。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "{files:[...]}", content: { "application/json": { schema: { type: "object", properties: { files: { type: "array", items: { type: "object" } } } } } } },
          "403": { description: "ignored-files denied: admin/legacy required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "method not allowed", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files/tail": {
      get: {
        "x-scope": "admin",
        summary: "被忽略文本日志尾行(尾部窗口 + 行分页)",
        description:
          "tailText 游标形:offset=从尾部跳过的行数;windowed=文件超出 4MiB 尾部窗口(totalLines 只数窗口内行)。" +
          "敏感红线(daemon.secret/*.secret/principals.json/oauth.json/私钥/库原始文件)一律拒;模板类含明文凭据特征同样拒。行不脱敏(文件内容原样;日志脱敏口径见 /v1/admin/logs/tail)。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "path", in: "query", required: true, description: "清单内逻辑路径", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 200, minimum: 1, maximum: 500 } },
          { name: "offset", in: "query", schema: { type: "integer", default: 0, minimum: 0 } },
        ],
        responses: {
          "200": { description: "尾行窗口(见 schemas/TailWindow)", content: { "application/json": { schema: { $ref: "#/components/schemas/TailWindow" } } } },
          "400": { description: "非文本文件,尾行查看拒绝", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "敏感红线文件 / 路径不可读(形状不合法或经符号链接出根) / admin 门", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "不在被忽略文件清单内", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files/download": {
      get: {
        "x-scope": "admin",
        summary: "下载被忽略文件(仅非敏感制品)",
        description: "只放分类 artifacts;敏感红线/模板类含凭据特征一律 403;attachment 下载。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "path", in: "query", required: true, schema: { type: "string" } }],
        responses: {
          "200": { description: "application/octet-stream 附件", content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
          "403": { description: "敏感红线 / 非 artifacts 分类 / admin 门", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "不在被忽略文件清单内", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/ignored-files/clean": {
      post: {
        "x-scope": "admin",
        summary: "清理被忽略文件",
        description: "只删清单内安全可删项(cache/、已终态 tmp/、过期日志、孤立无主);敏感红线与业务文件一律拒(入 rejected)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } } } } },
        },
        responses: {
          "200": { description: "{ok:true,deleted,rejected,freed_bytes}", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "ignored-files clean denied: 被忽略文件清理(仅 cache/、已终态 tmp/、过期日志、孤立无主)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
        },
      },
    },
    "/v1/admin/drift/scan": {
      post: {
        "x-scope": "admin",
        summary: "工程目录漂移巡检",
        description: "issue#34 运行期零变更守卫:巡检发 asset.drift,回漂移清单/diff 摘要。admin 门。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "{ok:true,drift,files,diff,...}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "drift op denied: 工程目录漂移处置(保底/清理/转 MR)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "drift guard 未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/drift/patch": {
      post: {
        "x-scope": "admin",
        summary: "漂移补丁导出(入档保底)",
        description: "导出漂移补丁。issue#46:补丁含明文凭据=整段抑制,不给全文。admin 门。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "补丁内容(抑制时不含明文)", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "drift op denied: 漂移补丁导出(入档保底)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "drift guard 未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/drift/propose": {
      post: {
        "x-scope": "admin",
        summary: "漂移转 MR(调 onPropose)",
        description: "漂移处置提议(进化票 + create_mr 六字段票面)。admin 门。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": { description: "提议结果", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "drift op denied: 漂移转 MR(调 onPropose)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "503": { description: "drift guard 未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/logs/tail": {
      get: {
        "x-scope": "admin",
        summary: "daemon 日志尾行(daemon.log,出口脱敏)",
        description:
          "只读 tail:<stateDir>/daemon.log。游标形与 /v1/admin/ignored-files/tail 同形(tailText):offset=从尾部跳过的行数," +
          "windowed=文件超出 4MiB 尾部窗口(totalLines 只数窗口内行),limit 1..500(缺省 200)。" +
          "每行出进程前过出口脱敏收口(core redactSecrets/SecretVault#redact:已知凭据值 + 派生形式 + 特征规则),明文密钥绝不流出。" +
          "日志文件缺失 → 200 空窗(不 500)。admin 门与 ignored-files 同口径(#77:admin 全量,普通票 403)。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "limit", in: "query", description: "本窗行数(1..500,缺省 200)", schema: { type: "integer", default: 200, minimum: 1, maximum: 500 } },
          { name: "offset", in: "query", description: "从尾部跳过的行数(缺省 0)", schema: { type: "integer", default: 0, minimum: 0 } },
        ],
        responses: {
          "200": { description: "尾行窗口;lines 为出口脱敏后的行(见 schemas/TailWindow,path 恒为 daemon.log)", content: { "application/json": { schema: { $ref: "#/components/schemas/TailWindow" } } } },
          "403": { description: "logs tail denied: admin/legacy required(#77:普通票/foreign 一律 403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "405": { description: "method not allowed(GET required)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/agents/lifecycle": {
      post: {
        "x-scope": "admin",
        summary: "子 agent 生命周期(启停/退役)",
        description:
          "issue#117 子 agent 管理面:生命周期写口——action ∈ pause|resume|retire(retire=摘牌+活跃租约释放+存量票迁移)。" +
          "admin/legacy 专属(SENSITIVE_WRITE_PORTS 显式声明);动作白名单校验后转 engine。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["id", "action"],
                properties: { id: { type: "string", description: "子 agent id" }, action: { type: "string", enum: ["pause", "resume", "retire"] } },
              },
              example: { id: "worker-1", action: "pause" },
            },
          },
        },
        responses: {
          "200": {
            description: "{ok,error?,migrated?}",
            content: {
              "application/json": {
                schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" }, error: { type: "string" }, migrated: { description: "retire 的存量票迁移结果" } } },
              },
            },
          },
          "400": { description: "invalid JSON body / id 与 action(pause/resume/retire)必填", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "agents lifecycle denied: admin/legacy required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/trace": {
      get: {
        "x-scope": "admin",
        summary: "全链关联视图(五词链 + 出站环)",
        description:
          "issue#87 P0 A1:一条时间线串起 Event→Trigger→Ticket→Assignment→Report(+ledger)→出站(im_notify/effects)," +
          "从任一环节点顺藤摸瓜。数据源=auditBundle 同源(domain_events 按 subject 收口 + stage_history)+ trigger_msg / im_notify / effects 现成行,只读聚合零新表。" +
          "回包 {ticket, chain:[{kind,id,ts,summary,detail?}]},chain 按 ts 升序;kind=event/trigger/ticket/assignment/report/ledger/im_notify/effect。" +
          "回包整体过 vault.redact 出口脱敏。admin 门与 ignored-files 同口径(#77:聚合面对降权主体关闭,普通/降权票一律 403)。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "ticket", in: "query", required: true, description: "票 id", schema: { type: "string" } },
          { name: "trace", in: "query", description: "issue#236:每个 assignment 节点带 trace 数组(每派遣 N 条,1..1024 clamp);缺省(不带)=链形制不变", schema: { type: "integer", minimum: 1, maximum: 1024 } },
        ],
        responses: {
          "200": {
            description: "{ticket, chain};chain 节点 detail 形制随 kind(trigger=来源、ticket=stage_history、ledger=归因、effect=队列行)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket", "chain"],
                  properties: {
                    ticket: { type: "object", description: "票面原始行" },
                    chain: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["kind", "id", "ts", "summary"],
                        properties: {
                          kind: { type: "string", enum: ["event", "trigger", "ticket", "assignment", "report", "ledger", "im_notify", "effect"] },
                          id: { type: "string", description: "环节点来源行 id(event=domain_events.id,im_notify=ticket:assignment)" },
                          ts: { type: "string", description: "ISO 时间;chain 按 ts 升序" },
                          summary: { type: "string", description: "一行摘要(长文本截断;出口脱敏)" },
                          detail: { type: "object", description: "环节点明细(出口脱敏)" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "ticket required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "trace denied: admin/legacy required(#77 聚合面对降权主体关闭)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket: <id> {error}", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/usage/attrib": {
      get: {
        "x-scope": "admin",
        summary: "模型调用归因(usage_ledger 按环节)",
        description:
          "issue#87 P0 A2:一笔模型开销回答「花在哪个环节、什么目的」——purpose 直答(router/过滤/摘要/执行等),alias/class 为模型档位," +
          "gw_request_id ↔ turn(assignment) ↔ ticket ↔ purpose 全链可对。ticket 与 gw_request_id 至少给一个(都给=与条件)。" +
          "entries 为 usage_ledger 行:原始列 + 语义别名(turn=assignment、alias=票面 model_alias(无票行回退 model_id)、class=model_class、amount=cost)。" +
          "admin 门同口径;回包出口脱敏。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "ticket", in: "query", description: "按票过滤", schema: { type: "string" } },
          { name: "gw_request_id", in: "query", description: "按网关请求 id 过滤", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "{entries:[{gw_request_id,turn,ticket,purpose,alias,user,class,channel,basis,amount,ts,tokens_in,tokens_out,...}]}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["entries"],
                  properties: {
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["gw_request_id", "purpose", "basis", "amount"],
                        properties: {
                          gw_request_id: { type: "string" },
                          turn: { type: "string", nullable: true, description: "回合(=usage_ledger.assignment)" },
                          ticket: { type: "string", nullable: true },
                          purpose: { type: "string", nullable: true, description: "环节直答:router/过滤/摘要/执行…" },
                          alias: { type: "string", nullable: true, description: "票面 model_alias(无票行回退 model_id)" },
                          user: { type: "string", nullable: true },
                          class: { type: "string", nullable: true, description: "=model_class" },
                          channel: { type: "string", nullable: true },
                          basis: { type: "string", description: "settled / reported_external / unreported(两本账口径)" },
                          amount: { type: "number", description: "=cost(元)" },
                          tokens_in: { type: "integer", nullable: true },
                          tokens_out: { type: "integer", nullable: true },
                          status: { type: "string", nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "ticket or gw_request_id required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "usage attrib denied: admin/legacy required(#77 聚合面对降权主体关闭)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/effects": {
      get: {
        "x-scope": "admin",
        summary: "effect 队列面(出站/退避重试/失败态)",
        description:
          "issue#87 P0 C1:effects 表只读暴露——幂等出站、退避重试、失败态一眼可查(「消息到底发了没」)。" +
          "失败/重试行必带 retries 与 attempts(=effects.attempts 留痕,claim 每试 +1,含首试)与 last_error。" +
          "rows 按 id 降序(新→旧),limit 1..200(缺省 50)+ offset 分页,total 为过滤后总数。" +
          "target 出自载荷(ticketId/assignmentId/ref 首个命中);updated_at 恒 null(effects 无更新时间列,不加列)。admin 门同口径;payload/last_error 同过出口脱敏。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "status", in: "query", description: "按状态过滤(pending/running/done/failed)", schema: { type: "string" } },
          { name: "limit", in: "query", schema: { type: "integer", default: 50, minimum: 1, maximum: 200 } },
          { name: "offset", in: "query", schema: { type: "integer", default: 0, minimum: 0 } },
        ],
        responses: {
          "200": {
            description: "{rows:[{id,kind,target,status,retries,next_ts,last_error,updated_at,...}],total,limit,offset}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["rows", "total", "limit", "offset"],
                  properties: {
                    rows: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["id", "kind", "status", "retries", "next_ts"],
                        properties: {
                          id: { type: "integer" },
                          kind: { type: "string" },
                          target: { type: "string", nullable: true },
                          status: { type: "string", description: "pending/running/done/failed" },
                          retries: { type: "integer", description: "重试计数(=attempts 留痕,含首试);失败态必带" },
                          attempts: { type: "integer", description: "=retries 同值(effects.attempts 原名)" },
                          next_ts: { type: "string" },
                          last_error: { type: "string", nullable: true },
                          updated_at: { type: "string", nullable: true, description: "恒 null(effects 无更新时间列)" },
                          once_key: { type: "string", nullable: true },
                          payload: { type: "object", description: "载荷(出口脱敏)" },
                        },
                      },
                    },
                    total: { type: "integer" },
                    limit: { type: "integer" },
                    offset: { type: "integer" },
                  },
                },
              },
            },
          },
          "403": { description: "effects denied: admin/legacy required(#77 聚合面对降权主体关闭)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/plugin/reload": {
      post: {
        "x-scope": "admin",
        "x-scope-note": "开发期口(P0-2 止血:二道闸=管理档门 isAdmin,仅 admin/legacy;rank≥chat 的普通带票 403)",
        summary: "单插件热重载(开发期)",
        description: "issue#68:开发期单插件热重载口;daemon 侧回调由装配点注入,路由只做鉴权转发。name 缺失 400;重载面未接线 400。",
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["name"], properties: { name: { type: "string" } } } } } },
        responses: {
          "200": { description: "{ok:boolean}", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } },
          "400": { description: "缺 name / reload 面未接线", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { description: "重载抛错(错误串截断 160 字符)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/plugin/{name}/{path}": {
      parameters: [
        { name: "name", in: "path", required: true, description: "插件名", schema: { type: "string" } },
        { name: "path", in: "path", required: true, description: "插件声明的入站路径(可含多段;api.http 挂载 /v1/plugin/<name>/<path>)", schema: { type: "string" } },
      ],
      get: {
        "x-scope": "admin|chat",
        "x-scope-note": "方法/形制由插件声明(api.http 权限);未挂载的 name/path 落 404",
        summary: "插件 HTTP 入站面(GET 型,如事件流)",
        description:
          "插件 api.http(权限 \"http\")声明的入站路由(webhook / SSE 等);方法与形制由插件自定,这里给 GET/POST 两个代表形。" +
          "#77:票面分级同其余面;鉴权闸内。未挂载的 name/path 落到 404。",
        responses: {
          "200": { description: "插件自定(GET 型可能为 text/event-stream)", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "no route / 未挂载的插件路径", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      post: {
        "x-scope": "admin|chat",
        "x-scope-note": "方法/形制由插件声明(api.http 权限);未挂载的 name/path 落 404",
        summary: "插件 HTTP 入站面(POST 型,如 webhook)",
        description: "同 GET 型;入站 webhook(验签逻辑在插件内,如 HMAC)。请求体形制由插件自定。",
        requestBody: { content: { "application/json": { schema: { type: "object" } } } },
        responses: {
          "200": { description: "插件自定", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "no route / 未挂载的插件路径", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/oidc/login": {
      get: {
        "x-scope": "public",
        "x-scope-note": "「还没登录」时才走的两条之一 ⇒ 零票可达;但 state 一次性 + PKCE + 认人 fail-closed,认不出人不发票",
        summary: "OIDC 授权跳转入口",
        description: "读 `<stateDir>/oidc.json` 后 302 到 IdP 授权端点(缺文件 / 读不进 / 缺 issuer / 缺 client_id = 503,不给「以为开了其实没开」的口子)。query:`next`=回来后落点(只收站内绝对路径,`//host` 与 `/\\host` 回落 `/panel`),`login_hint`=已登录时预填的 IdP 账号。",
        security: [],
        parameters: [{ name: "next", in: "query", description: "认证完成后的站内落点路径", schema: { type: "string" } }, { name: "login_hint", in: "query", description: "预填的 IdP 账号(已登录本面板时自动带上)", schema: { type: "string" } }],
        responses: {
          "302": { description: "跳 IdP 授权端点(state 一次性 + PKCE S256 + nonce)" },
          "400": { description: "next 不是站内绝对路径", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "503": { description: "oidc.json 未配置(缺文件 / 读不进 / 缺 issuer / 缺 client_id)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/login": {
      get: {
        "x-scope": "public",
        "x-scope-note": "登录面清单探针:登录框本身在闸内数据面 401 之后才渲染,探针若也压在闸内就永远问不到「这台部署开没开 OIDC」(自锁,与 /panel/assets/* 同一条理由)",
        summary: "登录面清单(这台部署开了哪些登录入口)",
        description: "面板登录页该渲染哪些登录入口由这一处答,UI 只渲染结果、不自己判这条门开没开。每请求现读 `oidc.json` 且响应 `no-store`:热改配置刷新即见,不留「改了但缓存里还写着开过」的口子。`oidc:false` = 这条门不存在(不给按钮);`oidc:true` 才附 `oidc_url`。",
        security: [],
        responses: {
          "200": { description: "{oidc} 一个布尔,`oidc:true` 时才附 `oidc_url`(HEAD 回空体;非 GET|HEAD = 405)", content: { "application/json": { schema: { type: "object", properties: { oidc: { type: "boolean" }, oidc_url: { type: "string" } } } } } },
          "405": { description: "非 GET|HEAD" },
        },
      },
    },
    "/panel": {
      get: {
        "x-scope": "public",
        summary: "面板 HTML 壳",
        description: "任务流面板单页应用入口(零数据静态面,免鉴权;登录层在构建产物里)。数据面 /panel/* 在闸内。",
        security: [],
        responses: {
          "200": { description: "text/html(Vite 构建产物;未构建 503 指路)", content: { "text/html": { schema: { type: "string" } } } },
          "503": { description: "panel assets not built: pnpm --filter @cospi/webview build", content: { "text/plain": { schema: { type: "string" } } } },
        },
      },
    },
    "/panel/state": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "全量读只归管理档(admin 档 ∪ 受信共享票);panel/chat 等其余档=仅本人数据(buildState 裁剪);?ticket= 详情视角",
        summary: "面板状态快照(JSON)",
        description: "#77 权限分级:管理档(admin 档 ∪ 受信共享票)=全量读;其余档(含无身份)=仅本人。?ticket= 指定票详情视角。",
        parameters: [{ name: "ticket", in: "query", description: "票 id(可选,详情视角)", schema: { type: "string" } }],
        responses: {
          "200": { description: "PanelState 快照(按 principal 出数据)", content: { "application/json": { schema: { type: "object" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { $ref: "#/components/responses/NotFound" },
          "500": { description: "状态构建失败 {error}", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/events": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "SSE live 流只归管理档(其余档 403);?since= JSON 游标页按 principal 收窄(非管理档只回本人票事件)",
        summary: "面板实时事件流(SSE)+ JSON 游标页",
        description:
          "text/event-stream 实时事件尾流(EventSource;cookie 换票见 /v1/auth)。#77:live 流仅 panel/admin/legacy(全量);chat 级 403。" +
          "Accept 不含 text/event-stream 时 406。issue#84 事件表「加载更多」:?since=<id>(已加载最早一条 id,不含)且非 event-stream Accept 时" +
          "切 JSON 游标页 {events,nextSince,eof},向更旧翻页(nextSince=下一页游标,无更多原样回带),limit 1..500(缺省 100);" +
          "游标页按 principal 收窄(§33.6:非 full 主体只回本人票事件)。SSE 与 406 语义不变。" +
          "issue#236 &scope=ticket|assign|trigger|actions|all:按 category 聚合 {scope,truncated,groups}(每行带跳票锚点 ticket 字段),format=csv|jsonl 走导出;" +
          "带 scope 才走聚合分支(坏 scope 400),缺省(不带)=SSE/游标页行为完全不变。聚合与游标页同口径按 principal 收窄(§33.6)。",
        parameters: [
          { name: "since", in: "query", description: "游标页模式:已加载最早一条事件 id(不含);缺省走 SSE", schema: { type: "integer" } },
          { name: "scope", in: "query", description: "issue#236 聚合模式:按 category 聚合(与 since 同给 scope 时聚合优先)", schema: { type: "string", enum: ["ticket", "assign", "trigger", "actions", "all"] } },
          { name: "format", in: "query", description: "导出格式(仅与 scope 同给时生效)", schema: { type: "string", enum: ["csv", "jsonl"] } },
          { name: "limit", in: "query", description: "每页/每聚合扫描条数(1..500;游标页缺省 100,聚合缺省 500)", schema: { type: "integer", default: 100, minimum: 1, maximum: 500 } },
        ],
        responses: {
          "200": {
            description: "SSE 事件流(缺省)或 JSON 游标页(?since= 且非 event-stream Accept)",
            content: {
              "text/event-stream": { schema: { type: "string" } },
              "application/json": {
                schema: {
                  type: "object",
                  required: ["events", "nextSince", "eof"],
                  properties: {
                    events: { type: "array", items: { type: "object", description: "EventRow {id,ts,type,subject,data}" } },
                    nextSince: { type: "integer", description: "下一页游标(已加载最早一条 id;无更多原样回带)" },
                    eof: { type: "boolean" },
                  },
                },
              },
            },
          },
          "403": { description: "live event stream requires panel/admin scope(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { $ref: "#/components/responses/NotFound" },
          "406": { description: "expected Accept: text/event-stream", content: { "text/plain": { schema: { type: "string" } } } },
        },
      },
    },
    "/panel/audit": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "非管理档=仅本人票(他票 403);admin/legacy 全量",
        summary: "审计包导出(一票全记录)",
        description: "auditBundle 按 ticket:<id> 收口(assignment/trigger 一并),禁混无关事件。#77:admin/legacy 全量;普通票仅本人票,他票 403。",
        parameters: [
          { name: "ticket", in: "query", required: true, schema: { type: "string" } },
          { name: "format", in: "query", description: "json=整包存档(缺省);jsonl=一行一记录流式", schema: { type: "string", enum: ["json", "jsonl"] } },
        ],
        responses: {
          "200": {
            description: "审计包:application/json 整包或 application/x-ndjson 流(format=jsonl),均带 attachment 文件名",
            content: {
              "application/json": { schema: { type: "object" } },
              "application/x-ndjson": { schema: { type: "string" } },
            },
          },
          "400": { description: "ticket=<id> required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "audit of foreign ticket(#77 foreign=403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket: <id>", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/trace": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "权限面与 /panel/audit 完全同口径:非管理档=仅本人票(他票 403);admin/legacy 全量",
        summary: "面板全链 trace(只读;与 /v1/admin/trace 同形制)",
        description:
          "issue#236:{ticket, chain} 与 /v1/admin/trace 同形制;assignment 节点带 trace 数组(逐工具轨迹,不截 20:limit=每派遣条数上限,1..1024 clamp,缺省 1024)。" +
          "数据源=Engine.toolTrace 跨派遣聚合 + domain_events/stage_history/usage_ledger/im_notify/effects 同源收口,只读零新表。" +
          "查无此票 404(no such ticket: <id>),他票 403(audit of foreign ticket),两形与 /panel/audit 逐字同形。回包过 vault.redact 出口脱敏。",
        parameters: [
          { name: "ticket", in: "query", required: true, schema: { type: "string" } },
          { name: "limit", in: "query", description: "每派遣工具轨迹条数上限(1..1024,缺省 1024)", schema: { type: "integer", default: 1024, minimum: 1, maximum: 1024 } },
        ],
        responses: {
          "200": { description: "{ticket, chain};chain 节点同 /v1/admin/trace 形状(assignment 节点多带 trace 数组)", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "ticket=<id> required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "audit of foreign ticket(与 /panel/audit 同形)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket: <id>(与 /panel/audit 同形)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/tree": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "权限面与 /panel/audit 完全同口径:非管理档=仅本人票(他票 403);admin/legacy 全量",
        summary: "面板票树(父子链,只读)",
        description:
          "issue#241:{ticket, root, depth, members[], truncated} — 沿 ticket.parent_id 取锚点票所在的整棵父子链(含根与锚点自身)。" +
          "每个成员带 depth(距根层深,根=0)/stage/两本账成本(cost=settled,cost_external=reported_external 单列不并账)/逐 stage 耗时 steps 与 total_ms。" +
          "成员 ≤200 票、逐 stage 耗时行 ≤2000(面板 5 秒轮询的份数上限;超限 truncated=true,只截断不抛)。" +
          "查无此票 404(no such ticket: <id>),他票 403(audit of foreign ticket),两形与 /panel/audit 逐字同形;非 full 主体回包只含本人票(§33.6 最小可见面)。",
        parameters: [{ name: "ticket", in: "query", required: true, description: "锚点票 id(可以是树里任意一层)", schema: { type: "string" } }],
        responses: {
          "200": { description: "{ticket, root, depth, members[], truncated};members 按 (层深, 建票时刻) 排,父恒排在子前", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "ticket=<id> required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "audit of foreign ticket(与 /panel/audit 同形)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such ticket: <id>(与 /panel/audit 同形)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/decisions": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "非管理档只回放本人票的决策(§33.6:subject 直指他人票 403;其余含无 subject/trigger:/actionRef: 不外漏)",
        summary: "决策点回放(库内 decision_log ∪ 归档 JSONL)",
        description:
          "issue#236:Engine.decisionReplay 只读回放——库内 decision_log 窗口 ∪ archive/decision_log/ 归档 JSONL(坏档行当空集),按 point/subject 过滤 + since 时间下限," +
          "ts 降序,limit 1..200(缺省 50)。回包 {rows};非 full 主体只回本人票的决策行(跨 user 不泄漏工单内容)。",
        parameters: [
          { name: "point", in: "query", description: "决策点 id 过滤", schema: { type: "string" } },
          { name: "subject", in: "query", description: "subject 精确匹配(ticket:<id> / assignment:<id> / …)", schema: { type: "string" } },
          { name: "since", in: "query", description: "ISO 时间下限", schema: { type: "string" } },
          { name: "limit", in: "query", description: "行数上限(1..200,缺省 50)", schema: { type: "integer", default: 50, minimum: 1, maximum: 200 } },
        ],
        responses: {
          "200": { description: "{rows:[{id,ts,point,subject,input,mode,decision,confidence,funnel,conflict}]}", content: { "application/json": { schema: { type: "object" } } } },
          "403": { description: "audit of foreign ticket(subject 直指他人票;与 /panel/audit 同形)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/ask": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "panel(只读观察)/worker(任务面)不派单=403;结论按提问者可见面裁剪",
        summary: "问一问:分析建票并当轮执行,结论回贴",
        description: "#96:#77 分权随行——以提问者 principal 取数,裁剪先于 prompt;越权诉求=结构化拒绝(refused=true,零模型调用);panel/worker 票面不派单 → 403。仅 POST(GET → 405)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { type: "object", required: ["text"], properties: { text: { type: "string", description: "问题文本" } } },
            },
          },
        },
        responses: {
          "200": {
            description: "{ticket_id,stage,refused?,conclusion?}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket_id", "stage"],
                  properties: {
                    ticket_id: { type: "string", description: "分析票 id(归属=提问者)" },
                    stage: { type: "string" },
                    refused: { type: "boolean", description: "越权结构化拒绝" },
                    conclusion: { type: "string", description: "结论(按提问者可见面裁剪)" },
                  },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/panel/report": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "非管理档=仅本人票(他票 403、查无 404);管理档全量",
        summary: "终态报告文本(只读)",
        description: "#77:admin 全量、普通票仅本人、foreign 403;查无票 → 404 {error}。",
        parameters: [{ name: "ticket", in: "query", required: true, description: "票 id", schema: { type: "string" } }],
        responses: {
          "200": {
            description: "{ticket,text}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket", "text"],
                  properties: { ticket: { type: "string" }, text: { type: "string" } },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "{error}(查无票)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/drift": {
      get: {
        "x-scope": "admin",
        "x-scope-note": "漂移快照无 per-user 属主维度 ⇒ 整面只归管理档(其余档 403);查无票 404",
        summary: "漂移视图(只读)",
        description: "#77:漂移快照无属主维度 ⇒ 整面归管理档,其余档 403;查无票 → 404 {error}。",
        parameters: [{ name: "ticket", in: "query", required: true, description: "票 id", schema: { type: "string" } }],
        responses: {
          "200": {
            description: "{ticket,diff,files}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["ticket", "diff", "files"],
                  properties: { ticket: { type: "string" }, diff: { type: "string" }, files: { type: "array", items: { type: "object" } } },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "{error}(查无票)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/skills": {
      get: {
        "x-scope": "admin|panel|chat",
        "x-scope-note": "已装清单按调用票面 .can 结果过滤(scope 档位 + grants 两闸,非恒全开);env 需求只给键名与设/未设状态,值零明文",
        summary: "已装技能清单(含每个技能的 env 需求键名与设/未设状态)",
        description: "issue#150 面板「技能」tab:GET=已装清单(name/description/category/scope/relPath/version/sha256/source + env[{key,required,secret,set}]),按调用票面的 .can 结果过滤(与 worker 执行物化同一把 ResourceResolver,词表外票面按 worker 档兜底);市场浏览与安装/更新/卸载分别走 GET /panel/skills/market 与 POST /panel/skills。",
        responses: {
          "200": {
            description: "PanelSkillsView(零明文:只键名与设/未设;空集带 hint 说明为什么空)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    generated_ts: { type: "string" },
                    hint: { type: "string" },
                    installed: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          name: { type: "string" },
                          category: { type: "string" },
                          scope: { type: "string", nullable: true },
                          relPath: { type: "string" },
                          version: { type: "string", nullable: true },
                          sha256: { type: "string", nullable: true },
                          source: { type: "string", nullable: true },
                          env: { type: "array", items: { type: "object", properties: { key: { type: "string" }, required: { type: "boolean" }, secret: { type: "boolean" }, set: { type: "boolean" } } } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      post: {
        "x-scope": "admin",
        "x-scope-note": "admin/legacy 写门(其余票面 403);装/卸成功即重建资源目录(新技能不在 .can 里悬空)",
        summary: "技能安装/更新/卸载(admin/legacy)",
        description: "issue#150:body {op, name, source?},与 CLI `cospi skill install/update/remove` 同一套链——安全闸拒坏 env 声明(422,零残留)、用户改过的文件拒覆盖(409)、remove 未安装或非托管文件回 ok:false + 解释;非 admin/legacy = 403。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["op", "name"],
                properties: { op: { type: "string", enum: ["install", "update", "remove"] }, name: { type: "string" }, source: { type: "string" } },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true, installed|removed|kept|message}(已是最新/remove 无可删项也走 200 + 解释)" },
          "400": { description: "{error}(op 或 name 形制不合法)" },
          "403": { $ref: "#/components/responses/Forbidden" },
          "404": { description: "{error}(市场未命中该技能)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "409": { description: "{error}(拒覆盖:用户改过或非本工具管理)" },
          "422": { description: "{error}(安全闸拒装:坏 env 声明,零残留)" },
        },
      },
    },
    "/panel/skills/market": {
      get: {
        "x-scope": "admin",
        "x-scope-note": "管理档专属只读浏览面;panel/chat/worker 403",
        summary: "技能市场浏览(搜索/分类过滤 + installed/updatable 比对)",
        description: "issue#150:从在册市场源拉 skills.json(优先级 COSPI_SKILLS_URL > 在册源 > 官方默认),按 search/category 过滤,并与本地 skills.lock.json 比对出 installed/updatable;拉取失败回空 entries + error 解释(不是 500)。",
        parameters: [
          { name: "search", in: "query", required: false, schema: { type: "string" } },
          { name: "category", in: "query", required: false, schema: { type: "string" } },
          { name: "source", in: "query", required: false, schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "PanelMarketView(source + entries[];市场不可达=空 entries + error)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    source: { type: "string" },
                    error: { type: "string" },
                    entries: {
                      type: "array",
                      items: { type: "object", properties: { name: { type: "string" }, category: { type: "string" }, version: { type: "string" }, installed: { type: "boolean" }, updatable: { type: "boolean" } } },
                    },
                  },
                },
              },
            },
          },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/panel/plugins/pages": {
      get: {
        "x-scope": "admin|panel|chat",
        "x-scope-note": "面板只读面:插件 api.page 声明清单(只元信息 plugin/name/title/path,不含 html 体);worker 由闸拒",
        summary: "插件页面清单(插件页面区域,#153)",
        description: "issue#153:插件用 api.page 声明的页面清单;页面 HTML 由 GET /v1/plugin/<plugin>/<path> 提供(面板 iframe 渲染,默认不发 Bearer)。",
        responses: {
          "200": {
            description: "{pages:[{plugin,name,title,path}]}",
            content: { "application/json": { schema: { type: "object", properties: { pages: { type: "array", items: { type: "object", properties: { plugin: { type: "string" }, name: { type: "string" }, title: { type: "string" }, path: { type: "string" } } } } } } } },
          },
        },
      },
    },
    "/panel/env": {
      get: {
        "x-scope": "admin|panel|chat",
        "x-scope-note": "残影/打码面(secret 全打码,值零明文),任何在场票面可读",
        summary: "环境变量清单(残影/作用域/过期状态,secret 全打码)",
        description: "issue#101 env 面板面:GET=清单/残影/作用域/必填/过期状态(secret 全打码,值零明文)。写面 POST/DELETE 归 admin/legacy。",
        responses: {
          "200": {
            description: "EnvView(残影/打码,值零明文)",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          key: { type: "string" },
                          scope: { type: "string" },
                          required: { type: "boolean" },
                          secret: { type: "boolean" },
                          hint: { type: "string" },
                          expires: { type: "string", nullable: true },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      post: {
        "x-scope": "admin",
        summary: "设置环境变量(admin/legacy)",
        description: "issue#101:key 须为 <插件名>:<KEY>(scope 形)或旧全局形;value 必填(空密钥是静默故障);可选 expires(TTL/ISO,已过期拒);secret 类按声明打码。动作入 env.set 域事件(操作者+键名,不含值)。",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["key", "value"],
                properties: {
                  key: { type: "string" },
                  value: { type: "string" },
                  expires: { type: "string" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok, key, hint}" },
          "400": { description: "{error}:key 形错/空值/已过期 expires", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
      delete: {
        "x-scope": "admin",
        summary: "删除环境变量(admin/legacy)",
        description: "issue#101:?key=<键> 删除。写面权限同 POST(admin/legacy,否则 403)。",
        parameters: [{ name: "key", in: "query", required: true, description: "要删除的键", schema: { type: "string" } }],
        responses: {
          "200": { description: "{ok: true}" },
          "403": { $ref: "#/components/responses/Forbidden" },
        },
      },
    },
    "/panel/history": {
      get: {
        "x-scope": "admin|panel:self|chat:self",
        "x-scope-note": "非管理档检索限本人票;归档补丁全文面归管理档(其余档 403);归档查无 404",
        summary: "终态回溯检索(库内票行 ∪ GC 归档)",
        description:
          "issue#84 §6:按票 id 子串/时间窗/状态检索历史(库内票行 + GC 归档,只读聚合)。" +
          "?archive=<id> 切归档补丁全文模式(自校验读回)。#77:管理档全量;其余档(含无身份)检索只出本人票(§33.6)," +
          "归档全文面归管理档(其余档 403);归档查无 404 {error}。",
        parameters: [
          { name: "ticket", in: "query", description: "票 id 子串匹配", schema: { type: "string" } },
          { name: "stage", in: "query", description: "按状态过滤", schema: { type: "string" } },
          { name: "since", in: "query", description: "updated_ts 起(ISO 字符串比较)", schema: { type: "string" } },
          { name: "until", in: "query", description: "updated_ts 止(ISO 字符串比较)", schema: { type: "string" } },
          { name: "limit", in: "query", description: "返回条数(1..1000,缺省 200)", schema: { type: "integer", default: 200, minimum: 1, maximum: 1000 } },
          { name: "archive", in: "query", description: "归档 id:切补丁全文模式", schema: { type: "string" } },
        ],
        responses: {
          "200": {
            description: "检索 {entries,total} / 归档全文 {ticket,diff,files:[{path,size,sha256}]}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    entries: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string" },
                          title: { type: "string", nullable: true },
                          stage: { type: "string", nullable: true },
                          user: { type: "string", nullable: true },
                          channel: { type: "string", nullable: true },
                          created_ts: { type: "string", nullable: true },
                          updated_ts: { type: "string", nullable: true },
                          source: { type: "string", enum: ["db", "archive"] },
                          archived: { type: "boolean" },
                          report_length: { type: "integer" },
                        },
                      },
                    },
                    total: { type: "integer" },
                    ticket: { type: "string" },
                    diff: { type: "string", description: "归档补丁全文(archive 模式)" },
                    files: { type: "array", items: { type: "object", properties: { path: { type: "string" }, size: { type: "integer" }, sha256: { type: "string" } } } },
                  },
                },
              },
            },
          },
          "403": { description: "archive of foreign ticket(归档全文面归 full)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no archived capture: <id> {error}", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "500": { description: "{error}(归档读回/检索失败)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/panel/registry": {
      get: {
        "x-scope": "admin",
        "x-scope-note": "配置聚合面归管理档;panel/chat/worker 403",
        summary: "注册盘点(cron/trigger/hook/channel)",
        description:
          "issue#84 §7:四类注册面只读聚合——cron(plugin_cron 持久面 + hook schedule)、trigger(trigger_queue 按来源×类型聚合)," +
          "hook(HOOK.md 声明 + 插件 events 权限)、channel(插件 channel 权限)。#77:配置面归管理档(admin/legacy);其余档 403。",
        responses: {
          "200": {
            description: "{cron[],triggers[],hooks[],channels[]}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["cron", "triggers", "hooks", "channels"],
                  properties: {
                    cron: { type: "array", items: { type: "object", properties: { name: { type: "string" }, plugin: { type: "string", nullable: true }, every_s: { type: "integer", nullable: true }, schedule: { type: "string", nullable: true }, next_ts: { type: "string", nullable: true }, source: { type: "string", enum: ["plugin", "hook", "scheduler"] } } } },
                    triggers: { type: "array", items: { type: "object", properties: { source: { type: "string" }, kind: { type: "string" }, counts: { type: "object", additionalProperties: { type: "integer" } }, last_ts: { type: "string", nullable: true }, last_verdict_by: { type: "string", nullable: true }, last_verdict: { type: "string", nullable: true } } } },
                    hooks: { type: "array", items: { type: "object", properties: { name: { type: "string" }, events: { type: "array", items: { type: "string" } }, schedule: { type: "string", nullable: true }, permissions: { type: "array", items: { type: "string" } }, active: { type: "boolean" }, source: { type: "string", enum: ["hook", "plugin"] } } } },
                    channels: { type: "array", items: { type: "object", properties: { name: { type: "string" }, module: { type: "string" }, transport: { type: "string", enum: ["local", "remote"] }, enabled: { type: "boolean" }, permissions: { type: "array", items: { type: "string" } } } } },
                  },
                },
              },
            },
          },
          "403": { description: "registry requires panel/admin scope(#77 降权主体 403)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "500": { description: "{error}(注册面读取失败)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/otlp/config": {
      get: {
        "x-scope": "admin",
        summary: "OTLP 出库配置回显",
        description:
          "issue#87 A5:otlp.json 配置面板化——回显 endpoint/三流独立开关/interval_s/service_name;headers 只回键名(凭据值不出进程,脱敏红线)。" +
          "configured=文件存在且 endpoint 非空且 enabled≠false;parse_error 显式报告坏档。admin 门同口径(#77:聚合面对降权主体关闭)。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": {
            description: "{configured,config,header_keys,parse_error,effective:'restart',note}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["configured", "header_keys", "effective", "note"],
                  properties: {
                    configured: { type: "boolean" },
                    config: {
                      type: "object",
                      nullable: true,
                      properties: {
                        enabled: { type: "boolean" },
                        endpoint: { type: "string", description: "collector 根地址(不含 /v1 后缀)" },
                        service_name: { type: "string" },
                        interval_s: { type: "integer" },
                        traces: { type: "boolean" },
                        metrics: { type: "boolean" },
                        logs: { type: "boolean" },
                      },
                    },
                    header_keys: { type: "array", items: { type: "string" }, description: "自定义头键名;值不回显" },
                    parse_error: { type: "string", nullable: true },
                    effective: { type: "string", enum: ["restart"], description: "生效语义:daemon 启动时载入,改完重启生效" },
                    note: { type: "string" },
                  },
                },
              },
            },
          },
          "403": { description: "otlp config denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
      put: {
        "x-scope": "admin",
        summary: "OTLP 出库配置写(落 otlp.json)",
        description:
          "issue#87 A5 敏感写口:外送端点=数据出口面,admin/legacy 专属。未给字段=沿用现值(合并语义,不清 headers);" +
          "endpoint 只接受 http(s) URL(fail-closed),interval_s 钳到 ≥10。落盘原子换(tmp+rename)并留 config.otlp 域事件审计。" +
          "生效语义=真:daemon 启动时载入 otlp.json,**保存后重启 daemon 生效**(回包明示,不静默假装已生效)。",
        security: [{ adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["endpoint"],
                properties: {
                  endpoint: { type: "string", description: "collector 根地址(http/https URL)" },
                  enabled: { type: "boolean" },
                  traces: { type: "boolean", description: "三流独立开关" },
                  metrics: { type: "boolean" },
                  logs: { type: "boolean" },
                  interval_s: { type: "integer", minimum: 10 },
                  service_name: { type: "string" },
                  headers: { type: "object", additionalProperties: { type: "string" }, description: "整包替换(给了才换);值不回显" },
                },
              },
            },
          },
        },
        responses: {
          "200": { description: "{ok:true, ...配置回显(同 GET)},effective='restart'", content: { "application/json": { schema: { type: "object" } } } },
          "400": { description: "invalid JSON body / endpoint 非法 / interval_s 非法", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "otlp config write denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "GET/PUT required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/otlp/status": {
      get: {
        "x-scope": "admin",
        summary: "OTLP 三流出库状态(各自游标/发送状态)",
        description:
          "issue#87 A5:三流独立成败可视化——每流 enabled/游标水位/待出库积压/失败计数/最近成功/最近失败。" +
          "游标=出库水位(logs=domain_events 行 id,traces=stage_history id;issue#90 口径),metrics=累计口径无游标无积压(null 不是 0);" +
          "发送状态来自 daemon 每轮 flush 落的 otlp.status.json 侧车(best-effort,不影响 flush 语义)。admin 门同口径;回包出口脱敏。",
        security: [{ adminAuth: [] }],
        responses: {
          "200": {
            description: "{configured,cursor,streams:{traces,metrics,logs}}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["configured", "cursor", "streams"],
                  properties: {
                    configured: { type: "boolean" },
                    cursor: { type: "object", properties: { ev: { type: "integer" }, tkt: { type: "integer" }, v: { type: "integer" } } },
                    streams: {
                      type: "object",
                      properties: {
                        traces: { $ref: "#/components/schemas/OtlpStreamStatus" },
                        metrics: { $ref: "#/components/schemas/OtlpStreamStatus" },
                        logs: { $ref: "#/components/schemas/OtlpStreamStatus" },
                      },
                    },
                  },
                },
              },
            },
          },
          "403": { description: "otlp status denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/usage/compare": {
      get: {
        "x-scope": "admin",
        summary: "用量趋势对比(两等长周期,本地自然日界)",
        description:
          "issue#87 B1:近 N 本地日对前 N 本地日(engine.dayCost/#95 同一本地零点日界),byDay/total/delta 逐 basis 分列——两本账不混算。" +
          "dims 分维对比(user/alias/purpose/class/channel):各键 × 口径给本期/上期/变化。alias=票面 model_alias(无票行回退 model_id)。admin 门同口径。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "days", in: "query", description: "每期天数(缺省 7,1..90)", schema: { type: "integer", default: 7, minimum: 1, maximum: 90 } }],
        responses: {
          "200": {
            description: "{days,cur:{start,end,byDay,total},prev:{...},delta,dims}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["days", "cur", "prev", "delta", "dims"],
                  properties: {
                    days: { type: "integer" },
                    cur: { $ref: "#/components/schemas/ComparePeriod" },
                    prev: { $ref: "#/components/schemas/ComparePeriod" },
                    delta: { type: "array", items: { type: "object" }, description: "cur−prev,逐 basis" },
                    dims: { type: "object", additionalProperties: { type: "array", items: { type: "object" } } },
                  },
                },
              },
            },
          },
          "403": { description: "usage compare denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/usage/recon": {
      get: {
        "x-scope": "admin",
        summary: "两本账对账视图(settled vs reported_external 逐日)",
        description:
          "issue#87 B2:逐日分列对照——rows 每日本账分列(settled/reported_external/other),diff=两账差额(只展示不并账不改账);" +
          "totals 合计同口径分列;recon_diffs=窗口内 recon.diff 域事件(超阈值留痕,禁止静默改账)。本地自然日界;admin 门同口径。",
        security: [{ adminAuth: [] }],
        parameters: [{ name: "days", in: "query", description: "近 N 本地日(缺省 7,1..90)", schema: { type: "integer", default: 7, minimum: 1, maximum: 90 } }],
        responses: {
          "200": {
            description: "{days,start,end,rows:[{day,settled,reported_external,other,diff}],totals,recon_diffs}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["days", "start", "end", "rows", "totals", "recon_diffs"],
                  properties: {
                    days: { type: "integer" },
                    start: { type: "string" },
                    end: { type: "string" },
                    rows: {
                      type: "array",
                      items: {
                        type: "object",
                        required: ["day", "diff"],
                        properties: {
                          day: { type: "string", description: "本地自然日 YYYY-MM-DD" },
                          settled: { type: "object", nullable: true },
                          reported_external: { type: "object", nullable: true },
                          other: { type: "array", items: { type: "object" }, description: "其余口径单列(unreported 等,不并账)" },
                          diff: { type: "number", description: "settled.cost − reported_external.cost(对照值,不并账)" },
                        },
                      },
                    },
                    totals: { type: "object" },
                    recon_diffs: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, ts: { type: "string" }, type: { type: "string" }, subject: { type: "string", nullable: true }, data: { type: "object", nullable: true } } } },
                  },
                },
              },
            },
          },
          "403": { description: "usage recon denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/search": {
      get: {
        "x-scope": "admin",
        summary: "全局搜索(票/事件/日志跨面检索)",
        description:
          "issue#87 C3:输入 id/关键词直达对应面——tickets 票(id/标题)、events 事件(type/subject/data)、logs 日志行(daemon.log 尾窗,带行号);" +
          "direct=精确命中票 id / 事件 id 时的直达提示(面板据此自动打开票详情/事件行)。大小写不敏感子串匹配,回包出口脱敏;admin 门同口径。",
        security: [{ adminAuth: [] }],
        parameters: [
          { name: "q", in: "query", required: true, description: "关键词或 id", schema: { type: "string" } },
          { name: "limit", in: "query", description: "每类命中上限(缺省 20,1..100)", schema: { type: "integer", default: 20, minimum: 1, maximum: 100 } },
        ],
        responses: {
          "200": {
            description: "{q,tickets,events,logs:{lines:[{line,text}],windowed},direct}",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["q", "tickets", "events", "logs", "direct"],
                  properties: {
                    q: { type: "string" },
                    tickets: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, stage: { type: "string" }, user: { type: "string", nullable: true }, updated_ts: { type: "string" } } } },
                    events: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, ts: { type: "string" }, type: { type: "string" }, subject: { type: "string", nullable: true }, data: { type: "object", nullable: true } } } },
                    logs: {
                      type: "object",
                      required: ["lines", "windowed"],
                      properties: {
                        lines: { type: "array", items: { type: "object", properties: { line: { type: "integer", description: "尾窗内行号(1-based)" }, text: { type: "string" } } } },
                        windowed: { type: "boolean", description: "daemon.log 超 4MiB 尾窗(行号为窗口内序号)" },
                      },
                    },
                    direct: {
                      type: "object",
                      nullable: true,
                      properties: { kind: { type: "string", enum: ["ticket", "event"] }, id: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
          "400": { description: "q required", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "403": { description: "search denied: admin/legacy required(#77)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/skills": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "scope 档位闸 且 grants 闸(skill:<id> read,ResourceResolver);不可见不列出",
        summary: "skill 只读清单(#148 A 路:跨实例取数窄门面)",
        description:
          "跨实例 skill 消费的窄门 REST 只读面(不是 /v1/chat、不是 MCP tools/call):列出资质内可见的 skill 元数据 + dirHash 式整包 sha256(接收端本地重算比对)。" +
          "可见性 = scope 档位闸 且 grants 闸(skill:<id> read);不可见不列出,正文口不可见与不存在同形 404。",
        responses: {
          "200": { description: "{skills:[{id,name,description,category,scope,path,sha256,files}]}", content: { "application/json": { schema: { type: "object" } } } },
          "401": { description: "未鉴权(鉴权闸 401)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/skills/{id}/{path}": {
      get: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "同 /v1/skills 可见性;不可见/不存在/越界一律 404 同形",
        summary: "skill 文件正文(#148 A 路)",
        description:
          "取某 skill 的单个文件正文(bundle 相对路径,如 SKILL.md / refs/x.md)。不可见与不存在同形 404(no such skill (for this principal));" +
          "符号链接不入包、路径穿越拒;回包带文件 sha256 供本地重算校验。",
        parameters: [
          { name: "id", in: "path", required: true, schema: { type: "string" } },
          { name: "path", in: "path", required: true, schema: { type: "string" } },
        ],
        responses: {
          "200": { description: "{id,name,file,sha256,content}", content: { "application/json": { schema: { type: "object" } } } },
          "401": { description: "未鉴权(鉴权闸 401)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "404": { description: "no such skill (for this principal)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/mcp": {
      post: {
        "x-scope": "admin|chat:self",
        "x-scope-note": "工具级分权:读工具按票收窄、写工具 admin-only;未登记工具 -32602",
        summary: "MCP 工具面(HTTP 唯一面,无状态 JSON-RPC;issue#96 §3 / issue#151)",
        description:
          "无状态 MCP Streamable HTTP(#152,对齐 MCP 2026-07-28 修订):无 protocol session(不发/不校验 Mcp-Session-Id)," +
          "GET stream 已移除(GET /v1/mcp 一律 405,不留长连接/心跳),每个 POST 自包含——" +
          "POST JSON-RPC 2.0(initialize / ping / tools/list / tools/call)," +
          "默认回单个 JSON 对象;Accept 含 text/event-stream 时只回该请求作用域的单帧 SSE(event: message)并即关;通知(无 id 或 notifications/*)回 202 空体。" +
          "identity 每请求按 Bearer 现算(无 cookie/session),initialize 幂等可重发,未 initialize 也可直接 tools/call,daemon 重启不丢握手。" +
          "工具面=DESIGN §4.2 MCP 工具登记表,仅出登记清单内工具:" +
          "ticket_query(查票)/ usage_query(查账)/ event_query(查事件)/ registry_query(查注册面)/ effect_query(effect 队列只读)/ format_list(输出契约清单,无 schema)/ format_get(单个输出契约+schema)/ drift_inspect(触发漂移巡检)/ skill_list(技能清单,无正文)/ skill_get(技能正文)/ skill_run(跑场景技能,需 grants use)/ wiki_search(知识检索)。" +
          "技能面工具(#146/#147)两闸 AND:scope 档位闸 且 grants 闸(ResourceResolver 判 skill:<id> read/use);不可见与不存在同形 404。" +
          "每次 tools/call 落 mcp.tool_called / mcp.tool_denied 审计事件(拒绝事件带 reason;单面同口径)。" +
          "分权随 token(#77):admin/legacy 全量;普通票(chat/panel/worker)仅本人——票/账/事件/效果与 buildState 降权裁剪同口径," +
          "注册面为配置聚合面(与 /panel/registry 同源,无本人切面)归 admin/legacy,普通票 403;" +
          "写工具(drift_inspect)admin-only,非 admin 一律 403(isError 文本带 403)。" +
          "回包统一过 vault.redact 出口脱敏;未登记工具名一律 -32602。",
        security: [{ bearerAuth: [] }, { adminAuth: [] }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["jsonrpc", "method"],
                properties: {
                  jsonrpc: { type: "string", enum: ["2.0"] },
                  id: { type: ["integer", "string"], description: "省略=通知(回 202 空体)" },
                  method: { type: "string", enum: ["initialize", "ping", "tools/list", "tools/call", "notifications/initialized"] },
                  params: { type: "object", description: "tools/call:{name,arguments};initialize:{protocolVersion,clientInfo}" },
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "JSON-RPC 响应({jsonrpc,id,result|error});Accept: text/event-stream 时为单帧 SSE",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    jsonrpc: { type: "string", enum: ["2.0"] },
                    id: { type: ["integer", "string", "null"] },
                    result: { type: "object", description: "tools/call:{content:[{type:text,text}],isError?}——回包文本过 vault.redact" },
                    error: { type: "object", properties: { code: { type: "integer" }, message: { type: "string" } } },
                  },
                },
              },
              "text/event-stream": { schema: { type: "string", description: "event: message\\ndata: <JSON-RPC 响应>\\n\\n" } },
            },
          },
          "202": { description: "通知已收(无回包)" },
          "400": { description: "parse error / invalid request(非 JSON-RPC;batch 不支持)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "401": { description: "无/坏票面(鉴权闸;闸缺席时工具面自身 fail-closed 拒匿名)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
          "405": { description: "非 POST(含 GET:无状态化后 GET stream 已移除,一律 405 + Allow: POST)", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } },
        },
      },
    },
    "/v1/admin/automations": {
      get: { "x-scope": "admin", summary: "列出所有 Automation", tags: ["Admin"], responses: { "200": { description: "Automation 列表" } } },
      post: { "x-scope": "admin", summary: "创建 Automation", tags: ["Admin"], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "201": { description: "创建成功" } } },
    },
    "/v1/admin/automations/{id}": {
      get: { "x-scope": "admin", summary: "获取 Automation 详情", tags: ["Admin"], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Automation 详情" } } },
      patch: { "x-scope": "admin", summary: "更新 Automation", tags: ["Admin"], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "200": { description: "更新成功" } } },
    },
    "/v1/admin/automations/{id}/runs": {
      get: { "x-scope": "admin", summary: "列出 Automation 运行记录", tags: ["Admin"], parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "运行记录列表" } } },
    },
    "/v1/admin/event-sources": {
      get: { "x-scope": "admin", summary: "列出所有 Event Source", tags: ["Admin"], responses: { "200": { description: "Event Source 列表" } } },
      post: { "x-scope": "admin", summary: "创建 Event Source", tags: ["Admin"], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "201": { description: "创建成功" } } },
    },
    "/v1/admin/monitoring/stats": {
      get: { "x-scope": "admin", summary: "获取监控统计", tags: ["Admin"], responses: { "200": { description: "统计数据" } } },
    },
    "/v1/admin/identity/external-identities": {
      get: { "x-scope": "admin", summary: "列出外部身份", tags: ["Admin", "Identity"], responses: { "200": { description: "外部身份列表" } } },
    },
    "/v1/admin/identity/mappings": {
      get: { "x-scope": "admin", summary: "列出身份映射", tags: ["Admin", "Identity"], responses: { "200": { description: "映射列表" } } },
      post: { "x-scope": "admin", summary: "创建身份映射", tags: ["Admin", "Identity"], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "201": { description: "创建成功" } } },
    },
    "/v1/admin/identity/channel-trust": {
      get: { "x-scope": "admin", summary: "列出 Channel 信任配置", tags: ["Admin", "Identity"], responses: { "200": { description: "信任配置列表" } } },
      post: { "x-scope": "admin", summary: "创建 Channel 信任", tags: ["Admin", "Identity"], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "201": { description: "创建成功" } } },
    },
    "/v1/admin/identity/pairing": {
      post: { "x-scope": "admin", summary: "创建配对会话", tags: ["Admin", "Identity"], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "201": { description: "配对会话创建成功" } } },
    },
    "/v1/admin/identity/devices": {
      get: { "x-scope": "admin", summary: "列出设备", tags: ["Admin", "Identity"], responses: { "200": { description: "设备列表" } } },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "普通票面:Authorization: Bearer <token>(面板/SSE 可先 POST /v1/auth 换 cospi_token httpOnly cookie)。" +
          "票面三类:daemon.secret 共享票(legacy 受信内部面)、principals.json 具名票、OAuth 人票(JWT)。" +
          "#77 权限分级:普通票(chat/panel/worker)=仅本人资源(user/person 相符);他票资源(foreign)=403,查无=404;" +
          "worker 票面只到任务面(/v1/exec/* 与模型端点),/v1/admin/* 与插件管理面一律拒。",
      },
      adminAuth: {
        type: "http",
        scheme: "bearer",
        description:
          "admin 票面(#77:admin token=管理员,全量读写):daemon.secret 共享票(legacy)或 principals.json scope=admin 的具名票," +
          "同样走 Authorization: Bearer。普通票打 admin 门一律 403;foreign 资源 403(查无 404)。" +
          "票面管理(签发/轮换/作废)仅 admin,见 /v1/admin/tokens。",
      },
    },
    responses: {
      Forbidden: {
        description:
          "403 权限不足:{error} 信封。触发:admin 门拒(admin/legacy required)、非票主操作他票资源(#77 foreign=403)、敏感红线拒、伪造 executor/identity。",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      },
      NotFound: {
        description: "404 查无:{error} 信封。资源不存在或对该票不可见(#77:他票资源一律查无 404,不区分存在与否)。",
        content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
      },
    },
    schemas: {
      OtlpStreamStatus: {
        type: "object",
        required: ["enabled", "cursor", "pending", "failures"],
        properties: {
          enabled: { type: "boolean" },
          cursor: { type: "integer", nullable: true, description: "出库游标水位;metrics 累计口径无游标=null" },
          pending: { type: "integer", nullable: true, description: "待出库积压;metrics 无积压=null(不是 0)" },
          result: { type: "string", nullable: true, description: "最近一轮 flush 结果串(sent N … / error: …)" },
          failures: { type: "integer", description: "累计失败轮数" },
          last_success: { type: "string", nullable: true },
          last_error: { type: "string", nullable: true },
          last_ts: { type: "string", nullable: true },
        },
      },
      ComparePeriod: {
        type: "object",
        required: ["start", "end", "byDay", "total"],
        properties: {
          start: { type: "string" },
          end: { type: "string" },
          byDay: { type: "array", items: { type: "object" }, description: "[{day,basis,calls,tokens_in,tokens_out,cost}] 逐 basis 分列" },
          total: { type: "array", items: { type: "object" }, description: "[{basis,calls,tokens_in,tokens_out,cost}] 逐 basis 分列" },
        },
      },
      Error: {
        type: "object",
        required: ["error"],
        properties: { error: { type: "string" } },
        description: "统一错误信封(个别口带 ok:false 或 hint 字段,见各口描述)",
      },
      TailWindow: {
        type: "object",
        required: ["path", "lines", "totalLines", "nextOffset", "eof", "windowed"],
        properties: {
          path: { type: "string", description: "被读文件的逻辑名;daemon 日志恒为 daemon.log" },
          lines: { type: "array", items: { type: "string" }, description: "本窗行(旧→新);/v1/admin/logs/tail 的行为出口脱敏后的文本" },
          totalLines: { type: "integer", description: "窗口内总行数(windowed=true 时不含被截掉的头部)" },
          nextOffset: { type: "integer", description: "下一请求的 offset(已从尾部消费的行数)" },
          eof: { type: "boolean", description: "本窗是否已到文件/窗口头部" },
          windowed: { type: "boolean", description: "文件是否超出 4MiB 尾部窗口(totalLines 只数窗口内行)" },
        },
      },
    },
  },
};

