export interface AliasConfig {
    /** Wire adapter; magpie/ollama/lmstudio/openai all speak openai-compatible. */
    provider?: "openai-compatible" | "anthropic";
    base: string;
    key: string;
    model: string;
    class: "s" | "m" | "l" | "xl";
    transport: "gateway" | "local" | "direct";
    cost_per_1k_in?: number;
    cost_per_1k_out?: number;
}
export interface GwConfig {
    port: number;
    default_alias: string;
    aliases: Record<string, AliasConfig>;
}
export declare function ensureGwConfig(path: string): GwConfig;
