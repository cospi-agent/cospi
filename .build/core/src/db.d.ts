import { DatabaseSync } from "node:sqlite";
export declare function openDb(file: string, opts?: {
    readOnly?: boolean;
}): DatabaseSync;
export declare function migrate(db: DatabaseSync): void;
