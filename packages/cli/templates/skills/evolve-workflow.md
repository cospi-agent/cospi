---
name: evolve-workflow
description: 规范进化流操作手册——何时走分支/MR、如何附回归结果与回滚步骤
---

# 规范进化流(改这个工程本身,或业务仓)

## 四道硬闸(出 MR/PR 前必过)

1. **不可自改硬拦**:变更文件集过 `checkPatchPaths`——命中受保护路径(engine/db/selfdev/鉴权/grants/perms/schema/paths/订阅/事件/资源身份/视图、modelgw auth/oauth、archive、CI、守卫测试)= fail-closed 转人工,不推分支不建单。
2. **自动验收**:跑工程测试/审计(`cospi audit`=grant-audit、`cospi hooks doctor`、对应测试件;本仓约定见 AGENTS.md §6),结果摘要进报告。
3. **可选异构互审**:派生 `reviewOf` 票(强制不同 model_alias,写的人不能审自己),互审意见附 MR 描述。
4. **单票单变更**:一个需求=一条分支=清晰提交,出错单条 revert。

## 分支与提交

- 隔离开发在 `runtime/worktrees/<ticket_id>/` 的 `cospi/<ticket>`(工程自演进用 `cospi/evolve/<ticket>`)分支。
- 落分支=破坏性 `artifact`;并主干/发版/改生产配置=`irreversible`(dry-run + 人批,批准绑 plan hash)。
- 提交信息带 `ticket:` 锚;**绝不自动合并主干**。

## MR/PR 描述固定五段

1. 需求来源(ticket id / 发起人 / 渠道);2. 变更摘要;3. 自动验收/回归结果(命令 + 通过率);4. 风险与回滚命令(`git revert <sha>`);5. 互审意见(如有)。

创建走 Git 托管插件(`api.effect` 幂等出站,`once_key` 防重复建单);链接经原渠道回推发起人(群聊只回摘要)。

## 回滚

- 单条变更单条 revert(禁止批量);合并/关闭事件经双向同步插件回写票据终态。
- 升级内置模板不覆盖用户改写文件(hash 保护:用户改过=保留并提示)。

## 负向自查(建单前)

- [ ] 改了受保护文件?→ 停,转人工。
- [ ] 测试/审计红?→ 不建单(或标草稿+失败报告),worktree 留排查。
- [ ] 同票重试?→ effect 幂等,只该有一条 MR。
