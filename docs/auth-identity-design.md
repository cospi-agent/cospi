# 身份与权限设计稿 v3 —— OIDC 客户端化 / 虚拟员工委托 / 个人免登录

> 本文回答四个提问，并给出**可直接拆成 issue** 的任务表。
> 口径：`[事实]` = 可回代码核对；`[推断]` = 由事实推出、动手前须复核。
> **取证日期 2026-12-27，本文是取证记录而非规范真源**：`[事实]` / `[裁定]` 只作当次取证记录，引用前回代码反查（AGENTS §6 口径纪律）；「能看多少」的规范口径归 `docs/DESIGN.md` §6。
> 参照：DESIGN §2（概念主链）、DESIGN §6（计量/身份/鉴权）、`docs/employee-system.md`（数字员工稿，本文的成员侧与它同源不另起炉灶）。
> 引用一律「文件路径 + 符号名」，不写行号（AGENTS §6 口径纪律）。

---

## 0. TL;DR —— 四问四答

| 问 | 答 | 落点 |
| --- | --- | --- |
| ① OIDC 现在是完备客户端吗 | **取证时不是，现已补齐为 RP 客户端。** 取证时仓库里没有 `oidc.ts`、没有 `openid-client` 依赖；现在 `packages/cli/src/oidc.ts`（Discovery / PKCE / state+nonce / Token Endpoint / JWKS / userinfo / refresh，**自研协议层**，仍不引 `openid-client`）+ `packages/cli/src/oidc-login.ts` 已在主干，`packages/modelgw/src/oauth.ts` 仍只管「验别人发来的 token」。PR #245 的分支既没被复用也没 reopen | §1.2 |
| ② 兼容虚拟员工（每个账号可配置「可管理的管理员」看其 panel/ticket 流转） | 取证时**部分兼容**（只有「管理档 = 全量」与「非管理档 = 只看本人」两档 + 一个**全有全无**的 `perm:read.all`）；**按人收窄的委托现已落地**：`perm:read.person:<id>` 只放开读、`perm:op.person:<id>` 才放开动手，两条互不蕴含、都只落到**具体的人**，真源仍是 `resource_grant` ⇄ `config/grants.json` | §1.4 |
| ③ OIDC 与本系统成员管理冲不冲突 | **不冲突，是补充关系。** 但成员面缺三件：建人生产口、改角色口、成员↔身份绑定管理面。现状 `POST /v1/admin/identity` 只有 list/issue/bind/revoke 四个 op，`Engine.ensurePerson` 无生产调用方 | §1.3 |
| ④ 不配 OIDC 的个人用户（免登录 / 复用 OpenAPI / key 鉴权 / 一人多 key） | **免登录可行且已有雏形**：`cospi panel` 魔法链接、`cospi panel pair` 配对码、本地 passkey 三条零 token 面都在；OpenAPI 的 `POST /v1/auth` 已实现「key 直换 cookie」。缺的是 **key 生命周期管理面** 与 **本机免登录面** | §1.5 |

**总裁定**：OIDC 走 **RP（客户端）** 路线且**主仓不做 IdP**；委托授权**不建第二份名单**，复用 `resource_grant` / `config/grants.json` 的 `perm:` 命名空间；个人模式走 **环回本地票 + key**，与 OIDC 路径**共用同一把闸**。

---

## 1. 现状取证

### 1.1 三条链的现状

`[事实]` 权限相关代码集中在三处，其余是消费方：

| 链 | 唯一真源 | 关键符号 |
| --- | --- | --- |
| 凭据 | `principals.json`（明文票 → 票面定义）+ `daemon.secret` + `COSPI_TOKEN` + `worker_token` 表 | `packages/cli/src/tokens.ts` 的 `readPrincipals` / `issueToken` / `rotateToken`；`packages/modelgw/src/auth.ts` 的 `makeAuthGate` |
| 判定 | `packages/core/src/access.ts` | `isPrincipal` / `isAdmin` / `isSharedTicket` / `viewScopeOf` / `ACCESS_FACES` / `WORKER_FACES` / `rankOfPath` / `pathAllowed` |
| 授权 | `packages/core/src/grants.ts` + `config/grants.json`（真源文件，SQLite 派生索引） | `Grants.grant` / `Grants.revoke` / `Grants.holdsPermission` / `Grants.levelFor` / `ResourceResolver.can` |

`[事实]` 这三处的分层是本仓反复强调的纪律：**判定式只写一遍**（`access.ts` 的文件头注释明写「消费方一律读这里，不在各自文件里再抄一份」）。任何新权限语义**必须**落回这三处之一，不得在路由或面板里就地判定。

### 1.2 OIDC 实况：不是客户端，是资源服务器

`[事实]` `packages/modelgw/src/oauth.ts` 的实现范围：

- 只做 **JWT 验签**：HS256（共享 secret）/ RS256（公钥 PEM），其余算法（含 `alg=none`）一律拒；
- 校验 `exp` / `nbf`（60 秒时钟偏移）、可选 `iss` / `aud`，`sub` 必填；
- `OAuthConfig` 形状 = `{ secret?, public_key_pem?, issuer?, audience?, auto_project_person? }`；
- 文件头自述：**「只验签不发 token」**，`authorization_code + PKCE` 归公司 IdP，本平台**纯资源服务器**。

`[事实]` 标准 OIDC RP（客户端）所需能力与现状对照：

| OIDC 客户端能力 | 现状 | 缺口 |
| --- | --- | --- |
| Discovery（`/.well-known/openid-configuration`） | 无 | 需拉取并缓存 provider 元数据 |
| Authorization Endpoint 重定向 | 无 | 需跳转 IdP 授权页 |
| PKCE（S256） | 无 | 需生成 `code_verifier` / `code_challenge` |
| `state` + `nonce`（Login CSRF / 重放） | 无 | 需绑定浏览器会话 |
| Token Endpoint 换 token | 无 | 需 code → token 交换 |
| JWKS 拉取与轮换 | 无（只吃静态 `public_key_pem`） | 需按 `kid` 选钥 + 轮换重取 |
| `userinfo` / claim 映射 | 无 | 需取用户名 / 邮箱 / 组 |
| refresh token | 无 | 需续期与吊销感知 |
| RP 登出（`end_session_endpoint`） | 无 | 需可选实现 |

`[事实]` 取证补充：

- `docs/oauth.example.json` 与 `docs/config.md` 的 `oauth.json` 一节都把本面描述为「OAuth2 纯资源服务器」；
- `packages/cli/src/routes.ts` 的 `identityOf` 回调接到 `Engine.oauthPerson`（`packages/core/src/engine.ts`），未映射则回落 `oauth:<sub>` 的 chat 级降权身份——**这正是「已验证但无委托人」的既有降级口径**，新 OIDC 登录面应复用它，不要另发明降级档；
- `tools/external-integration-test.mjs` 只测了「假 OIDC issuer 签 RS256 id_token → `verifyJwt`」这一条**资源服务器**路径。

`[事实]` **PR #245 的处置结论**（维护者在 PR 评论中写明，关闭而非拒绝）：

1. 与主干刚落地的权限模型**冲突**：`packages/cli/src/main.ts`、`packages/core/src/engine.ts`、`packages/webview/ui/src/App.tsx` 三处重叠；
2. **语义过期**：该 PR 按「admin 档 = 二道闸」的旧模型写（`create_person` / `set_role`、面板身份页的用户/技能分配卡、降级即吊销 admin token），而主干已重写为 `isPrincipal` 与 `isAdmin` 两条正交轴 + `perm:read.all` 可撤销权限项；
3. **重做时必须对齐两点**：① 身份管理的管理档判定走 `access.ts` 的 `isAdmin`，不许在 `routes.ts` 再抄 scope 字面量比较；② 技能/权限授予复用 `Grants` / `ResourceResolver` 落 `config/grants.json`，**不要自带第二份「谁能看全量」清单**；
4. CI 从未在该 fork PR 上跑过（fork PR 的 workflow 需 maintainer approve）。

`[事实·更新]` 该分支**最终没有被复用**：#270（OIDC 登录会话面）与 #271（成员管理面）是在主干上重写的，协议层自研（`oidc.ts` 里 `verifyRs256` 只认 `RS256`，`alg=none` 与未列出算法一律拒），落点走新模型。上面「必须对齐的两点」都已满足：`POST /v1/admin/identity` 的管理档判定调 `access.ts` 的 `isAdmin`（`routes.ts` 里没有第二处 scope 字面量比较），委托/技能授权复用 `Grants` / `ResourceResolver` 落 `config/grants.json`（`config/` 下只有 `grants.json` 与 `repos.json`，没有第二份名单）。

### 1.3 成员（person / identity）实况

`[事实]` 表结构（`packages/core/src/schema.ts`）：

- `person`：`id`（主键）、`display`、`role`（缺省 `"user"`）、`created_ts`；
- `identity`：主键 `(provider, external_id)`，`person_id` 可空，`claimed_ts`、`revoked_ts`、`note`；
- `claim_code`：一次性认领码；`login:*` 前缀复用同表承载魔法链接 / 配对码登录票。

`[事实]` 生产面缺口：

| 成员动作 | 现状 | 证据 |
| --- | --- | --- |
| 建人 | **无生产口** | `Engine.ensurePerson` 已实现（含 person id 白名单校验）但**无任何调用方**；`Engine.claimBind` 只在认领路径上顺带建人 |
| 改角色 | **无** | 全仓无角色改口函数 |
| 列成员 / 列身份 | 有 | `Engine.persons` / `Engine.identities` / `Engine.pendingIdentities` |
| 绑身份 / 解绑 | 有 | `Engine.claimBind` / `Engine.revokeIdentity`，对应 `POST /v1/admin/identity` 的 `bind` / `revoke` |

`[事实]` `person.role` 目前**只在一处被消费**：`Engine.oauthPerson` 把 `role === "admin"` 映射成 admin 档、其余映射成 chat 档。也就是说：

- **走票面路径（`principals.json`）时，成员角色对访问面完全没有约束力**——票面的 `scope` 字段独立决定档位；
- `person.role` 的字面值目前只有 `"admin"` 有特殊含义，其余一律等同 `"user"`。

`[推断]` 这是需求 ③「OIDC 只补充、不与成员管理冲突」的关键落点：**角色必须成为单一真源**，否则会出现「OIDC 建的人被降级为成员，但他手里的 token 还是 admin」这类不一致。

### 1.4 委托授权（可管理的管理员）实况

`[事实]` 视角判定只有两个轴（`packages/core/src/access.ts`）：

- 轴一 `isPrincipal(req)`：**有没有已验证身份**；
- 轴二 `isAdmin(req)`：**是不是管理档**（admin 档 ∪ 受信共享票）。

`[事实]` 「能看多少」由 `viewScopeOf(req, grants?)` 产出 `ViewScope { user, full }`：

- `full = true` ⇔ 管理档 **或** 显式持有 `perm:read.all`（`READ_ALL_RESOURCE`）；
- `full = false` ⇔ 一律按 `user` 收敛到本人；**无身份也算 `full=false`**（fail-closed）。

`[事实]` 收窄谓词散写在多处消费方，形状都是「`scope.full || t.user === scope.user || t.person === scope.user`」：

- `packages/cli/src/routes.ts`：`/v1/admin/tickets`、`/v1/admin/ticket`、`/v1/usage`（另有 `viewerPerson` 做 `?person=` 视角**收窄**，不放宽）、`/v1/sessions/:assignment`（issue#284 新补：按 assignment 归属收窄，**查无与他人名下同形 404** ⇒ 不给枚举他人 assignment 的口子；匿名在鉴权层就 401，压根到不了归属闸）；
- `packages/webview/src/index.ts`：只读数据面（`/panel/*`）与审计包导出面（`auditBundle` 归属判定）。

`[事实]` `perm:read.all` 是**全有全无**二元项：没有「只能看某个人」的中间态。因此需求 ② 现在**无落点**——要么给全量，要么什么都没有。

### 1.5 个人模式（免登录 / key）实况

`[事实]` 已有的零 token 面：

| 面 | 入口 | 机制 |
| --- | --- | --- |
| 魔法链接 | `cospi panel` | `Engine.loginTicketIssue("magic", ...)`，一次性、默认 2 分钟 |
| 配对码 | `cospi panel pair` | 6 位码，一次性、默认 5 分钟，手机无键盘场景 |
| 本地 passkey | `POST /v1/auth/passkey/login/*` | WebAuthn，**RP ID=localhost，仅环回** |
| 本机免登录会话票（#262 已实现） | `cospi panel local` 武装 → `POST /v1/auth/local` 兑换 | 30 天档、**chat 档 + 绑 person**、只在环回监听上存在；撤销即关，不自动补铸 |
| 邀请认领 | `POST /v1/auth/claim` | 一次性认领码 → chat 级设备票 |

`[事实]` 票据与登录的交换面（`packages/modelgw/src/auth.ts` + `packages/cli/src/openapi.ts`）：

- `POST /v1/auth`：载荷 `{token}` → `Set-Cookie: cospi_token=<token>; HttpOnly; SameSite=Strict`，回 `{ok,user,scope}`；
- `GET /v1/auth/check`：匿名 bootstrap 探测，回 `{required,ok,user?}`，不回显 token；
- **cookie 本体就是票面本体**——`cookieMaxAgeSeconds` 与票面 `expires_ts` 同源派生；
- `Authorization: Bearer <token>` 直调同样有效 ⇒ **「登录和鉴权都用 key」这条已经是现状**，不需要新协议。

`[事实]` key 面的现状与缺口：

| 能力 | 现状 | 缺口 |
| --- | --- | --- |
| 一人多 key | **数据面已支持**（`principals.json` 是「票 → 定义」字典，同名多票天然并存） | 无「按人列 key」的管理形态 |
| 单把吊销 | `revokeToken` 可按票面串精确吊销 | CLI 文档面只写「按用户或旧票」，按人列出与逐把吊销没有成型的命令形态 |
| 轮换 | `rotateToken` **作废该用户名下全部票**后发一张 | 多把并存时「轮换哪一把」无口径 |
| 元数据 | `user` / `scope` / `hard_cny` / `soft_cny` / `label` / `expires_ts` / `created_ts` | 无 `last_used_ts`、无 `created_by`、无「谁签发的」审计口 |
| 存储 | **明文存票面**（文件 0600） | **不能直接改哈希**：cookie 本体 = 票面，服务端必须能按 cookie 取回票面定义（见 §2.7 D7 的取舍） |
| 票面 ↔ 成员档案 | 无绑定 | `principals.json` 的 `user` 与 `person.id` 是两套命名空间，互不校验 |

---

## 2. 目标模型

### 2.1 四层身份（不新增概念，只把现有件摆正）

| 层 | 是什么 | 落在 | 现状 |
| --- | --- | --- | --- |
| **Credential（持有物）** | 用户手上的东西：key / passkey / OIDC 会话 | `principals.json` 的票、`passkey_credential` 表、OIDC 登录后签发的本地票 | 已有三件，缺统一抽象 |
| **Principal（一次请求的已验证身份）** | 闸解析出来挂到 request 上的那一份 | `Principal { user, scope, hardCny?, softCny?, legacy?, assignment? }` | 已有，**动词表不改** |
| **Person（成员档案）** | 「谁」这个人的长期档案 | `person` 表 + `identity` 表 | 已有，**缺建人 / 改角色口** |
| **Subject（授权主体）** | 授权清单里的主语 | `person:<id>` / `group:@<name>` / `*` | 已有，**复用不扩** |

`[裁定]` 四层之间只允许**单向映射**：Credential → Principal →（按 `user` 名）Person → Subject。**禁止**反向推断：拿到 Person 不等于拿到 Credential；拿到 Subject 不等于拿到票面。

### 2.2 判定仍是三条轴

`[事实]` DESIGN §6 已把权限收敛成两个问题（「够不够得着这个面」与「能看多少」），主干又把它拆成 `isPrincipal` / `isAdmin` 两条正交轴。本文**不新增轴**，只把「能看多少」这一问从布尔升级成集合：

```
轴一 有没有身份        isPrincipal(req)          → 进门
轴二 是不是管理档      isAdmin(req)              → 全量读 + 身份管理写
轴三 能看多少          viewScopeOf(req, grants)  → { user, full, delegates }
```

### 2.3 授权面：不建第二份名单

`[裁定]` 委托授权**复用** `resource_grant` + `config/grants.json`，用 `perm:` 命名空间表达「按人」：

| 权限项 id | 含义 | 读写档 |
| --- | --- | --- |
| `perm:read.all` | 跨身份全量只读（**已存在，语义不动**） | read |
| `perm:read.person:<personId>` | **新增**：只读该成员的票 / 台账 / 事件 / 审计包 | read |
| `perm:op.person:<personId>` | **新增**：对该成员的票做写操作（流转、审批回复、派单） | use |

`[裁定]` 这样做的四个好处（其中第 3 条是既有实现的既有口径）：

1. **不建第二份清单**——这正是维护者在 PR #245 评论里点名要避开的坑；
2. `perm:` 前缀的资源在 `Grants.dangling` 里**恒不悬空**（权限项不在扫描面里），不需要动 catalog；
3. `Grants.holdsPermission` 的既有口径（**只认具名 subject、`*` 通配行不算持有、不吃 `defaultPolicy: "public"` 的 read 基线、过期行不算持有**）**逐条沿用**，委托项不需要另写一套判定；
4. 可撤销 + 可过期 + 记授予者，审计面与 `perm:read.all` 共用同一张持有清单。

> ⚠️ **既有语义的连带面**：`Grants.matching⟧ 在资源侧同时匹配「精确 id」与资源通配行 `*⟧，且 `holdsPermission⟧ 只排除 `*⟧ **主体**、不排除 `*⟧ **资源** ⇒ 一条通配授权行（主体具名 + 资源 id 为 `*⟧）实际上**同时解锁全部权限项**（含 `perm:read.all⟧ 与全部 `perm:*.person:*⟧）。委托枚举按前缀取集合时**取不到这条通配行**，因此「拿通配行的人为何看得到全部」要由 `perm:read.all⟧ 那条既有路径解释，不能靠委托集合解释——实现时两处口径必须对齐，否则会出现「持有清单为空但实际全量可见」的审计空洞。

`[裁定]` **读与写分两个权限项**（`perm:read.person:` / `perm:op.person:`）。需求 ② 的原话是「可管理的管理员查看其 panel 等 ticket 信息流转」，其中「查看流转」= 读，「管理」= 写。二者混成一个项会让「只读观察」与「可动手」不可分档——这正是 #246「跨身份读是可撤销权限项、不是档位」的分家。

### 2.4 视角收窄：布尔 → 集合

`[裁定]` `ViewScope` 从 `{ user, full }` 扩成 `{ user, full, delegates }`：

```ts
/** 本次请求能看的主体集合。full=true 时忽略其余两项（管理档看全量）。 */
export interface ViewScope {
  user: string;        // 票面真名（归因用）
  full: boolean;       // 管理档 或 持有 perm:read.all
  delegates: string[]; // 被显式委托只读的 person id 集合（perm:read.person:<id>）
}
```

**收窄谓词收口成一处**（新增 `packages/core/src/access.ts` 的 `visibleTo`）：

```ts
/** 一个主体（票的 user / person）是否落在本次视角内。唯一收窄判定式。 */
export function visibleTo(scope: ViewScope, subject: string | null | undefined): boolean {
  if (scope.full) return true;
  if (!subject) return false;
  return subject === scope.user || scope.delegates.includes(subject);
}
```

`[裁定]` 现有散写的 `scope.full || t.user === scope.user || t.person === scope.user` **全部替换**为 `visibleTo(scope, t.user) || visibleTo(scope, t.person)`。理由与 `access.ts` 文件头同源：判定式只写一遍，改一处不回流清单 ⇒ 「谁能看谁的票」在一处可查。

### 2.5 委托的授予面

`[裁定]` 授予主体只能由**被委托方本人或其管理档**发起，不允许自授（沿用 `perm:read.all` 的纪律：非管理档既看不到别人的持有情况，也不给自己发跨身份读）。落点：

- 授权清单写面复用 `POST /v1/admin/grants`（已是 `action=add|remove`）；
- **但**「我能管谁」是**本人可自管的**面 ⇒ 另开一个 owner 级读写口（`/v1/delegations`），owner 档即可写自己名下，管理档可写任意人；
- 持有清单读面复用 `POST /v1/admin/permissions` 的既有形状（subject / granted_by / granted_ts / expires_ts / active），**不新开名单接口**。

### 2.6 OIDC：只做 RP，主仓不做 IdP

`[裁定]` **D1**：cospi 只实现 OIDC **依赖方（RP）**，即「用 IdP 登录 cospi」。不在主仓实现 IdP（签发方）——签发方是独立产品，落主仓会同时踩两条既有纪律：主仓**平台中立**（AGENTS §2）与「专用后端进 marketplace」。

`[裁定]` **D2**：OIDC 是**身份来源**，不是**成员档案**。职责切分：

| 职责 | 归属 | 说明 |
| --- | --- | --- |
| 认证「你是谁」 | **OIDC IdP** | 认证强度由 IdP 负责，cospi 不自研口令体系 |
| 账号 / 成员档案 | **cospi `person` 表** | 角色、组、委托、面配额都住这里 |
| 绑定 | **cospi `identity` 表** | `provider = "oidc:<issuer>"`、`external_id = sub` |
| 会话 | **cospi 本地票面** | OIDC 登录成功后签发 cospi 自己的票面（复用 `issueToken`），**不引第二套 session 存储** |

`[裁定]` **D3**：配置分文件，**不合并** `oauth.json`。

- `oauth.json` 保持现状（**存量零破坏**）：只验签的 OAuth2 资源服务器，供「外部系统发 JWT 给我」用；
- 新增 `oidc.json`：RP 客户端配置（`issuer` / `client_id` / `client_secret` / `redirect_uri` / `scopes` / claim 映射 / 自动建人开关）。

理由：两个文件分别是「**验别人的 token**」与「**去别人那里换 token**」两件事，合并会让「哪些字段属于哪一侧」成为第二份真源；且 `oauth.json` 已在存量部署里。

`[裁定]` **D4**：OIDC 登录成功后**签发本地票面**而不是把 IdP 的 id_token 直接当凭据。理由：

1. 闸的真源是 `principals.json` + `masterKeys()`，引入第二类凭据就要在 `makeAuthGate.resolve` 里再加一条分支，与 #246「主钥匙收成 1 个供给口」的收口方向相反；
2. 本地票面可**吊销、可过期、可 TTL、可限档**——id_token 做不到；
3. 归因口径统一：`Principal.user` 恒为 cospi 成员 id，跨 IdP 不漂移。

### 2.7 个人模式：免登录 + 一人多 key

`[裁定]` **D5**：不配 OIDC 时，**闸照常开着**（DESIGN §6：闸必须开启，`/admin/health` 与零数据面板壳豁免），但提供**本机免登录面**：

- 条件：daemon **仅监听环回**（`host` 为 `127.0.0.1` / `localhost` / `::1`）时启用；
- 机制：本机文件里的**本地票**（0600，归属 OS 用户）+ 环回专用端点签发 HttpOnly cookie；
- 拒绝条件：一旦 `host` 是非环回地址，该端点**不存在**（不是「返回 403」而是路由不挂载），避免被当成通用后门；
- 与 `cospi panel` 魔法链接并存：魔法链接是「换设备也照用」的路径，免登录面是「本机每次都免」。

`[裁定]` **D6**：**一人多 key** 作为一等公民，落在 `principals.json` 的既有字典形状上：

- 列表按人聚合：`cospi token list --user <名>` 输出该人全部 key（脱敏）；
- 单把吊销：`cospi token revoke --key <票面>`（与「按用户全吊」分开，后者保留为 `--user` 口径）；
- 元数据补齐：`last_used_ts`、`created_by`、`label`（既有）、`expires_ts`（既有）；
- 轮换语义修正：现 `rotateToken` **作废该用户名下全部票**，多把并存时这不对 ⇒ 改为**单把轮换**（发新 → 作废这一把），并保留「全量轮换」为显式参数。

`[裁定]` **D7**：**key 不做哈希存储**（一期）。理由是硬的：`Set-Cookie` 的 cookie 本体就是票面，服务端必须能按 cookie 取回票面定义；改成哈希就得上「cookie 存会话 id、服务端存哈希 + 会话表」= 新增一张表 + 新增一个概念，与概念预算冲突。哈希化若要做，是「换 cookie 语义」的独立单，不混在本次。

`[裁定]` **D8**：**票面 ↔ 成员档案**对齐：`principals.json` 的 `user` 必须是一个已存在的 `person.id`（或明确标记的本地单用户别名）。签发票面时校验；不匹配即拒发（fail-closed），避免「票面叫 alice、成员档案叫 bob」这种双命名空间。

---

## 3. 关键取舍与风险

| 取舍 | 选择 | 理由 |
| --- | --- | --- |
| 委托授权落在哪 | `resource_grant` + `config/grants.json` 的 `perm:read.person:<id>` / `perm:op.person:<id>` | 不建第二份名单（维护者对 PR #245 的明确要求）；复用可撤销 / 可过期 / 记授予者 |
| 委托粒度 | 读、写分两个权限项 | 「只读观察」与「可动手」必须可分档 |
| 委托授权方 | 被委托人本人 + 管理档 | 沿用 `perm:read.all` 的「不许自授」纪律 |
| OIDC 实现位置 | 主仓 RP；IdP 外部或 marketplace 包 | 主仓平台中立 + 专用后端进 marketplace |
| OIDC 与成员管理 | OIDC 只供身份，成员档案仍在 `person` | 需求 ③ 的核心：补充而非取代 |
| 会话凭据 | OIDC 登录后签发**本地票面** | 闸只有一把尺；可吊销 / 可过期 / 可限档；归因不漂 |
| 配置文件 | 新增 `oidc.json`，`oauth.json` 不动 | 存量零破坏 + 单文件单语义 |
| 免登录 | 环回限定 + 本机文件票；非环回不挂路由 | 免登录不能变成通用后门 |
| key 哈希 | 一期不做 | cookie 本体 = 票面，服务端必须能取回定义 |
| 角色真源 | `person.role` 为真源，票面 `scope` 收窄于它 | 否则「OIDC 降级了成员但 token 还是 admin」 |

**风险清单**

1. **PR #245 的分支可复用性未验证**：`[推断]` 协议层大概率可复用、落点层需重写；动手前先 rebase 并跑一遍主干验收链。
2. **Discovery 出网依赖**：OIDC Discovery 会引入出网调用 ⇒ 必须可配「静态元数据」旁路（内网 IdP 常禁出网），否则内网部署直接不可用。
3. **`issuer` 归一**：`issuer` 字符串尾斜杠差异会导致验签 / 匹配失败 ⇒ 归一规则要在 `oidc.json` 读取处一次定死。
4. **组 / 角色 claim 映射**：把 IdP 的组直接映射成 cospi 的 `person_group` 意味着**外部数据直写授权清单** ⇒ 映射必须是**显式白名单**，且写穿 `config/grants.json`（真源）而不是只落 SQLite。
5. **委托的越权面**：委托只读若漏在某个未收窄的读面（台账聚合、事件流、投递账），就会从「看一个人的票」漏成「看一个人的全部账」⇒ 收窄谓词必须**全量替换**而非抽查。
6. **免登录面的误挂载**：`host` 非环回时若仍挂载免登录路由，等于把「免登录」变成「无凭据访问」。

---

## 4. 拆单表（可直接开 issue）

> 候选号 ↔ 实际 issue（2026-12-27 已分配）：A1=#252、B1=#253、B2=#254、B3=#255、B4=#256、C1=#257、C2=#258、C3=#259、C4=#260、D1=#261、D2=#262、D3=#263、E1=#264。下表仍按拆单时的候选号索引。
> **B1（#253）+ B2（#254）已由 PR #265 一并落地**：委托读收成 `perm:read.person:<id>` 权限项，且收窄判定式收口成 `access.ts` 的 `visibleTo` / `visibleSubjects`（拆单时以为是两单，实现时并成一单——helper 与它的 12 个消费方分不开，半收口仍会漏成「看一个人的全部账」）。
> 每单遵循仓库纪律：一任务一 issue → 一 worktree → 一分支 → 一 PR；PR 标题带 `#<issue>`；改动 `packages/*/src/**` 必须带 `docs:impact` 或 `docs:none`（AGENTS §5 门禁）。

### 阶段 A —— 设计定案

| 候选单号 | 标题 | 依赖 | 触及面 | 验收链 | docs:impact |
| --- | --- | --- | --- | --- | --- |
| A1 | `[design] 身份与权限设计稿 v3：OIDC 客户端化 / 虚拟员工委托 / 个人免登录` | 无 | `docs/auth-identity-design.md`、`docs/DESIGN.md` §6 增补 | `tools/docs-anchor-test.mjs`、`tools/spec-anchor-test.mjs`、`tools/concept-audit.mjs` | 本文 + DESIGN §6 |

### 阶段 B —— 委托授权（需求 ②，可独立交付，不依赖 OIDC）

| 候选单号 | 标题 | 依赖 | 触及面 | 验收链 | docs:impact |
| --- | --- | --- | --- | --- | --- |
| B1 | `feat(access): 委托读权限项 perm:read.person:<id> + ViewScope 扩「本人 ∪ 委托集」` | A1 | `packages/core/src/access.ts`（`ViewScope` / `viewScopeOf`）、`packages/core/src/grants.ts`（新增按前缀取委托集合的方法） | `tools/access-test.mjs`、`tools/read-all-test.mjs`、`tools/grant-test.mjs` | `docs/DESIGN.md` §6、`docs/config.md` |
| B2 | `feat(core): 只读面收窄谓词收口为 visibleTo，全量替换散写比较` | B1 | `packages/core/src/access.ts`、`packages/cli/src/routes.ts`、`packages/webview/src/index.ts` | `tools/access-test.mjs`、`tools/routes-test.mjs`、`tools/panel-auth-test.mjs`、`tools/audit-test.mjs` | `docs/DESIGN.md` §6 |
| B3 | `feat(grants): 委托授权面（授予/撤销/持有清单）+ 面板「谁可管我」配置卡` | B1、B2 | `packages/cli/src/routes.ts`、`packages/cli/src/openapi.ts`、`packages/webview/ui/src/*` | `tools/grant-cli-test.mjs`、`tools/openapi-test.mjs`、`tools/panel-ux-test.mjs` | `docs/openapi.json`、`docs/cli.md` |
| B4 | `feat(access): 委托操作档 perm:op.person:<id>（流转/审批/派单按人开洞，默认关）` | B1、B2 | `packages/core/src/access.ts`、`packages/cli/src/routes.ts` | `tools/access-test.mjs`、`tools/routes-test.mjs` | `docs/DESIGN.md` §6 |

> **B 阶段说明**：委托读与委托操作都不碰 OIDC ⇒ **可以先于 OIDC 交付**，直接解掉需求 ②。

### 阶段 C —— OIDC 客户端化（需求 ① + ③）

| 候选单号 | 标题 | 依赖 | 触及面 | 验收链 | docs:impact |
| --- | --- | --- | --- | --- | --- |
| C1 | `feat(auth): OIDC RP 客户端（Discovery / PKCE / state+nonce / JWKS / userinfo / refresh）` | A1 | 新增 `packages/cli/src/oidc.ts`、`packages/modelgw/src/oauth.ts`（只加扩展，不改验签路径）、`packages/cli/src/main.ts` 挂路由 | 新增 `tools/oidc-test.mjs`（零外网，本地 RS256 + JWKS + Discovery mock IdP） | `docs/config.md`、`docs/en/config.md`、`docs/openapi.json` |
| C2 | `feat(auth): OIDC 登录会话面 + 身份映射（oidc:<issuer> provider、自动建成员、撤销/碰撞 fail-closed）` | C1 | `packages/core/src/engine.ts`、`packages/modelgw/src/auth.ts`、`packages/cli/src/routes.ts` | `tools/oidc-test.mjs`、`tools/identity-test.mjs`、`tools/auth-test.mjs` | `docs/config.md`、`docs/employee-system.md` |
| C3 | `feat(admin): 成员管理面（建人 / 改角色 / 列成员 / 绑身份），角色成为单一真源` | A1、B1 | `packages/core/src/engine.ts`（`ensurePerson` 接生产口 + 角色改口）、`packages/cli/src/routes.ts`（`POST /v1/admin/identity` 扩 op） | `tools/identity-test.mjs`、`tools/routes-test.mjs`、`tools/openapi-test.mjs` | `docs/openapi.json`、`docs/cli.md` |
| C4 | `feat(panel): 登录页 OIDC 主 CTA + 成员管理 UI` | C2、C3、B3 | `packages/webview/ui/src/*` | `tools/panel-auth-test.mjs`、`tools/panel-ux-test.mjs`、`tools/panel-skills-test.mjs` | `docs/quickstart.md`、`docs/en/quickstart.md` |

> **C1 实施建议（已执行，口径更新）**：实际**没有**以 PR #245 的分支为基线 rebase——那条分支与 `openid-client` 依赖都已不存在，OIDC 客户端层与成员面是在主干上重写的（#270 / #271）。保留的约束只有一条并已被满足：不复刻旧 PR 的 `create_person` / `set_role` 私有实现，成员面走 C3 的新模型（`isAdmin` 单点判定 + `config/grants.json` 单真源）。

### 阶段 D —— 个人免登录与 key 生命周期（需求 ④）

| 候选单号 | 标题 | 依赖 | 触及面 | 验收链 | docs:impact |
| --- | --- | --- | --- | --- | --- |
| D1 | `feat(auth): 一人多 key 管理面（按人列表 / 单把吊销 / 单把轮换 / 元数据）` | A1 | `packages/cli/src/tokens.ts`、`packages/cli/src/main.ts`、`packages/cli/src/routes.ts` | `tools/token-test.mjs`、`tools/token-selfservice-test.mjs`、`tools/openapi-test.mjs` | `docs/cli.md`、`docs/principals.example.json` |
| D2 | `feat(auth): 本机免登录面（环回限定 + 本机票；非环回不挂路由）` | D1 | `packages/cli/src/routes.ts`、`packages/cli/src/main.ts` | `tools/auth-test.mjs`、`tools/panel-auth-test.mjs` | `docs/config.md`、`docs/quickstart.md` |
| D3 | `feat(auth): 票面 ↔ 成员档案对齐（签发即校验，角色收窄票面档位）` | C3、D1 | `packages/cli/src/tokens.ts`、`packages/core/src/engine.ts`、`packages/modelgw/src/auth.ts` | `tools/token-test.mjs`、`tools/identity-test.mjs`、`tools/access-test.mjs` | `docs/config.md` |

### 阶段 E —— 收口

| 候选单号 | 标题 | 依赖 | 触及面 | 验收链 | docs:impact |
| --- | --- | --- | --- | --- | --- |
| E1 | `docs: 身份与授权面文档同步（配置样例 / OpenAPI / DESIGN §6 修订 / 能力矩阵）` | B、C、D 全部 | `docs/*` | `tools/docs-anchor-test.mjs`、`tools/spec-anchor-test.mjs`、`tools/gen-capabilities.mjs --check` | 全部相关 |

### 关键路径与并行

```
A1 ─┬─ B1 ── B2 ── B3
    │         └── B4
    ├─ C1 ── C2 ─┐
    └─ C3 ──────┴── C4
    └─ D1 ── D2
         └── D3 (需 C3)
```

- **最短可交付路径**：`A1 → B1 → B2 → B3`：需求 ②（虚拟员工委托）先落地，**不依赖 OIDC**。
- **OIDC 路径**：`A1 → C1 → C2 → C4`；C3（成员管理面）可与 C1 / C2 并行。
- **个人模式路径**：`A1 → D1 → D2`；D3 需 C3 先落（角色真源）。

---

## 5. 逐单验收要点（带牙）

- **B1**：① 非管理档持 `perm:read.person:alice` 时，`viewScopeOf` 返回 `delegates: ["alice"]`；② 过期行不生效；③ `*` 通配行**不**算委托持有（沿用 `holdsPermission` 纪律）；④ 无 `grants` 快照时 `delegates` 恒空（与 `viewScopeOf` 的 `grants` 缺省语义同形）。
- **B2**：收窄谓词**一处**；每请求现算（撤销即时生效，不给缓存留口子）；无身份请求仍只看匿名主体。
- **B3**：owner 只能写自己名下；非 owner 写他人名 403；授予 / 撤销进 `domain_events` 可审计。
- **B4**：默认关；持有 `perm:op.person:<id>` 才能对**该成员**的票写；不能越到其他人的票。
- **C1**：① Discovery 失败有明确报错；② `state` / `nonce` 重放即拒；③ PKCE `S256` 强制；④ JWKS 按 `kid` 选钥、轮换后可重取；⑤ 支持静态元数据旁路（内网不出网）。
- **C2**：① 首次登录自动建成员；② 已吊销身份 fail-closed；③ `sub` 碰撞隔离；④ 登录成功后签的是**本地票面**（可在 `cospi token list` 看到并吊销）。
- **C3**：① 建人 / 改角色仅管理档；② 降级立即吊销该成员的 admin 票面并留痕；③ 角色为票面档位的真源。
- **D1**：① 一人多 key 可列出、可逐把吊销；② 单把轮换只作废这一把；③ 展示恒脱敏。
- **D2**：① 非环回监听时该路由**不存在**；② 环回时免登录只签本地票，不放宽闸。

---

## 6. 非目标

- **不在主仓实现 IdP**（签发方）；需要自带 IdP 时对接标准 OIDC，或作为 marketplace 独立包。
- **不新建第二份权限名单**：委托、跨身份读、技能授权三张面共用 `resource_grant` + `config/grants.json`。
- **不扩 `Principal.scope` 值域**：委托是**权限项**不是档位（与 `perm:read.all` 同哲学）。
- **不把 IdP 的组直接写成授权**：claim → 组映射必须显式白名单，且写穿真源文件。
- **不引第二套会话存储**：OIDC 登录后签本地票面。
- **不做 cookie 语义变更**（哈希化票面）⇒ 一期 key 仍明文存 `principals.json`（0600）。
- **不改 `oauth.json` 存量形状**。

---

## 7. 需求 ④ 的「本地自建 OIDC」专项建议

需求原文问「个人用户要管理可以考虑本地自建一个简单的 OIDC，或者我们自己想办法推荐或者当额外包自建一个」。三条路的裁定：

| 路线 | 做法 | 裁定 |
| --- | --- | --- |
| **A. 外部 IdP** | Pocket ID / Keycloak / Authelia / Zitadel / kanidm 等任一标准实现 | **推荐默认**。零代码、零维护，主仓只做 RP 即可对接 |
| **B. 主仓内建「轻量账号 + 口令」** | 自己写账号表与口令登录 | **不建议**。这是第二套账号体系，与需求 ③「OIDC 与成员管理不冲突、只补充」直接冲突；且口令存储、重置、锁定、MFA 全要自研 |
| **C. 当额外包自建 IdP** | marketplace 里出一个 OIDC IdP 插件 | **可行的替代路线**，但 IdP 是独立产品形态，做成插件要自己承担签发、密钥轮换、用户存储 |

**推荐落法**：主仓只实现 RP（阶段 C），并在 `docs/config.md` 给一份「IdP 选型对照表」（含 A 路线各实现的部署形态与是否支持 Discovery）；路线 C 作为**独立的后续单**，不在本次范围。

个人用户（单人实例）的最小可用路径则是：

1. `cospi panel` 拿魔法链接或配对码 → 面板登录（已是现状，零改动）；
2. 想要每次都免登录 → 阶段 D 的环回本机免登录面；
3. 想要程序化访问 → 直接用 Bearer key（`POST /v1/auth` 换 cookie 亦可），一人多 key 由 D1 收口。

---

## 8. 附：取证索引（供评审复核）

| 结论 | 可复核位置 |
| --- | --- |
| OAuth 只验签不发 token | `packages/modelgw/src/oauth.ts`（`verifyJwt` / `OAuthConfig`） |
| 闸的判定与档位表 | `packages/core/src/access.ts`（`isPrincipal` / `isAdmin` / `viewScopeOf` / `ACCESS_FACES`） |
| 跨身份只读权限项 | `packages/core/src/access.ts`（`READ_ALL_RESOURCE`）、`packages/core/src/grants.ts`（`holdsPermission`） |
| 授权真源文件与写穿 | `packages/core/src/grants.ts`（`GrantsTruth` / `syncTruth` / `importGrantsText`） |
| 票面签发 / 轮换 / 作废 / 自助申请 | `packages/cli/src/tokens.ts`（`issueToken` / `rotateToken` / `revokeToken` / `requestMode`） |
| 换 cookie 与登录态探测 | `packages/modelgw/src/auth.ts`（`makeAuthGate.check`）、`packages/cli/src/openapi.ts`（`/v1/auth*`） |
| 成员表与身份表 | `packages/core/src/schema.ts`（`person` / `identity` / `claimCode`） |
| 成员管理 API 的四个 op | `packages/cli/src/routes.ts`（`/v1/admin/identity`） |
| 外部身份 → 人的映射与自动建人 | `packages/core/src/engine.ts`（`oauthPerson` / `resolvePerson` / `ensurePerson` / `claimBind`） |
| 零 token 登录三面 | `packages/cli/src/main.ts`（`cmdPanel`）、`packages/cli/src/passkey.ts`、`packages/core/src/engine.ts`（`loginTicketIssue`） |
| PR #245 的关闭理由 | GitHub PR #245 评论（维护者回复） |
