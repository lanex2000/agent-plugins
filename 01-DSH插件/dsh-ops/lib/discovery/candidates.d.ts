import type { DiscoverableName } from './config.js';
import type { Provider } from './providers.js';
export declare function searchCapabilities(query: string, builtins: readonly DiscoverableName[], providers: readonly Provider[], maximum: number): {
    builtins: ("replace" | "diff" | "grep" | "stat" | "remove" | "read_pdf" | "read_docx" | "read_table" | "inspect_local_file" | "read_files" | "result" | "glob" | "write_file" | "edit_file" | "copy" | "move")[];
    providers: Provider[];
};
