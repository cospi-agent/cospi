import type { ExtApi } from "@cospi/ext";
export default function setup(api: ExtApi, cfg: {
    drop_dir: string;
    interval_s?: number;
    tier?: string;
    providers_path?: string;
    skills_dir?: string;
    mcp_path?: string;
}): void;
export declare function provides(): {
    status: () => string;
};
