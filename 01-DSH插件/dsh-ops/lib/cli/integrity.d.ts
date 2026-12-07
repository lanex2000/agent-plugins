type Label = 'unlabeled' | 'untrusted' | 'low' | 'medium' | 'high' | 'system' | 'other' | 'unknown';
interface IntegrityEntry {
    path: string;
    role: 'image' | 'ancestor';
    label: Label;
    rid: number | null;
    reason?: string;
}
export interface IntegrityReport {
    status: 'complete' | 'partial' | 'not-applicable';
    entries: IntegrityEntry[];
    warnings: string[];
}
/** Parse only a successful LABEL_SECURITY_INFORMATION response; errors are never Medium. */
export declare function integrityLabel(sddl: string): Pick<IntegrityEntry, 'label' | 'rid'>;
export declare function bashIntegrityReport(file?: string): IntegrityReport;
export {};
