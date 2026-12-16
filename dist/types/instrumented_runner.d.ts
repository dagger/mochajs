import type { Runner } from "mocha";
/**
 * The Runner class of the Mocha a project loaded. The instrumented runner has
 * to extend that class rather than a copy bundled here, so it runs the
 * project's own Mocha, whatever its version.
 */
export type RunnerClass = typeof Runner & {
    __dagger_instrumented__?: boolean;
};
/**
 * Extend a mocha `Runner` class to automatically instrument tests and suites
 * based on runner events.
 */
export declare function instrumentRunner(Base: RunnerClass): RunnerClass;
//# sourceMappingURL=instrumented_runner.d.ts.map