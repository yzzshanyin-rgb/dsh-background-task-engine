import { type RunRecord } from '../domain/records.js';
import type { DomainLike } from '../host.js';
import type { IntegrityIssue } from './spec.js';
export declare const original: (r: RunRecord) => boolean;
export declare function identity(r: RunRecord): string | undefined;
export declare function inspectOccurrences(domain: DomainLike): {
    byKey: Map<string, string>;
    conflicts: Set<string>;
    frozen: Set<string>;
    frozenRules: Set<string>;
    unsafe: Set<string>;
    unsafeRows: Set<string>;
    issues: IntegrityIssue[];
    orphanSteps: Map<string, string[]>;
};
