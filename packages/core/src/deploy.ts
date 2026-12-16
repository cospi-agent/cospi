// issue#76 部署层(DESIGN §13 第二层):把版本变成运行中的系统。
// 激活记录 = 资产版本 × 组件版本 × 部署配置;状态机 validate → prepare → activate,保留上一版;
// 回滚 = re-activate 上一版(语义明示:恢复旧版本 ≠ 撤销已发出的消息/外部提交等副作用)。
// 本地激活 = 受管文件重放 + 插件重载/重启(升级流水线是本层首个实现,见 cli upgrade);云端激活=切绑定/生效版本,
// 两边共享契约不强求同一条命令。内容取用统一 fetch(digest) → verify(hash) → materialize(provider 见 stores.ts)。
import { randomUUID } from "node:crypto";
import type { ActivationRecord, DeployStore } from "./stores.ts";

export interface DeployInput {
  /** 资产版本(manifest digest)。 */
  assets: string;
  /** 组件版本面(@cospi/* 锁步)。 */
  components: Record<string, string>;
  /** 部署配置指纹。 */
  config: string;
}

export interface DeployStages {
  /** 契约/依赖校验(锁步一致、能力可满足…);null=通过。 */
  validate(input: DeployInput): string | null | Promise<string | null>;
  /** 装配准备(锁步安装、内容物化…);null=通过。 */
  prepare(input: DeployInput): string | null | Promise<string | null>;
  /** 生效(受管文件重放 + 插件重载/重启;云端=切绑定);null=成功。 */
  activate(input: DeployInput): string | null | Promise<string | null>;
}

export class Deployer {
  private readonly store: DeployStore;
  private readonly stages: DeployStages;

  constructor(store: DeployStore, stages: DeployStages) {
    this.store = store;
    this.stages = stages;
  }

  /** validate → prepare → activate;任一步失败=记 failed 并 re-activate 上一版(自动回滚),随后抛错(调用方仍按失败收口)。 */
  async deploy(input: DeployInput): Promise<ActivationRecord> {
    const prev = this.store.active();
    const rec: ActivationRecord = {
      id: randomUUID(),
      assets: input.assets,
      components: input.components,
      config: input.config,
      status: "validated",
      ...(prev ? { prev: prev.id } : {}),
      ts: new Date().toISOString(),
    };
    const fail = async (stage: string, reason: string): Promise<never> => {
      let error = `${stage}: ${reason}`;
      if (prev) {
        // 自动回滚=re-activate 上一版(先回滚,后留痕:记录里必须写清回滚结果)。
        const back = await this.stages.activate({ assets: prev.assets, components: prev.components, config: prev.config });
        error += back ? `;回滚亦失败(${back}),按 cospi restore 人工收口` : `;已 re-activate 上一版 ${prev.id}`;
      }
      rec.status = "failed";
      rec.error = error;
      this.store.put(rec);
      throw new Error(error);
    };
    const v = await this.stages.validate(input);
    if (v) return fail("validate", v);
    const p = await this.stages.prepare(input);
    if (p) return fail("prepare", p);
    rec.status = "prepared";
    this.store.put(rec);
    const a = await this.stages.activate(input);
    if (a) return fail("activate", a);
    rec.status = "activated";
    rec.ts = new Date().toISOString();
    this.store.put(rec);
    return rec;
  }

  /** 显式回滚=re-activate 指定(缺省=上一版)激活;不撤销已发副作用。 */
  async rollback(to?: string): Promise<ActivationRecord> {
    const current = this.store.active();
    const target = to ? this.store.get(to) : current ? this.store.get(current.prev ?? "") : null;
    if (!target) throw new Error("无可回滚的激活记录(历史里没有上一版)");
    const rec: ActivationRecord = {
      id: randomUUID(),
      assets: target.assets,
      components: target.components,
      config: target.config,
      status: "validated",
      ...(current ? { prev: current.id } : {}),
      ts: new Date().toISOString(),
    };
    const a = await this.stages.activate({ assets: target.assets, components: target.components, config: target.config });
    if (a) {
      rec.status = "failed";
      rec.error = `rollback: ${a}`;
      this.store.put(rec);
      throw new Error(rec.error);
    }
    rec.status = "activated";
    rec.ts = new Date().toISOString();
    this.store.put(rec);
    return rec;
  }
}
