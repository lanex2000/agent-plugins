import type { Context } from './types.js';
export interface RuntimeVersion {
    runtimeVersion: string;
    runtimeVersionSource?: 'host:app-boot/getDshRuntimeVersion';
}
export declare function runtimeVersion(ctx: Context): Promise<RuntimeVersion>;
