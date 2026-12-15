'use strict';

var requireInTheMiddle = require('require-in-the-middle');
var exporterTraceOtlpProto = require('@opentelemetry/exporter-trace-otlp-proto');
var sdkNode = require('@opentelemetry/sdk-node');
var sdkTraceBase = require('@opentelemetry/sdk-trace-base');
var opentelemetry = require('@opentelemetry/api');
var contextAsyncHooks = require('@opentelemetry/context-async-hooks');
var core = require('@opentelemetry/core');

/******************************************************************************
Copyright (c) Microsoft Corporation.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY
AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM
LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR
OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR
PERFORMANCE OF THIS SOFTWARE.
***************************************************************************** */
/* global Reflect, Promise, SuppressedError, Symbol, Iterator */


function __awaiter(thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
}

typeof SuppressedError === "function" ? SuppressedError : function (error, suppressed, message) {
    var e = new Error(message);
    return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
};

/**
 * Context manager to automatically add `TRACEPARENT` when using the dagger otel
 * instrumentation library.
 */
class DaggerContextManager extends contextAsyncHooks.AsyncLocalStorageContextManager {
    active() {
        const ctx = super.active();
        if (ctx === opentelemetry.ROOT_CONTEXT) {
            return opentelemetry.propagation.extract(opentelemetry.ROOT_CONTEXT, {
                traceparent: process.env.TRACEPARENT,
            });
        }
        return ctx;
    }
}

/**
 * Batch span processor scheduler delays.
 * We set it to 100ms so it's almost live.
 */
const NEARLY_IMMEDIATE = 100;
/**
 * Live span processor implementation.
 *
 * It's a BatchSpanProcessor whose on_start calls on_end on the underlying
 * SpanProcessor in order to send live telemetry.
 */
class LiveSpanProcessor extends sdkTraceBase.BatchSpanProcessor {
    constructor(exporter, config) {
        if (!config) {
            config = {
                scheduledDelayMillis: NEARLY_IMMEDIATE,
            };
        }
        if (config?.scheduledDelayMillis === undefined) {
            config.scheduledDelayMillis = NEARLY_IMMEDIATE;
        }
        super(exporter, config);
    }
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    onStart(_span, _parentContext) {
        this.onEnd(_span);
    }
}

function isOtelEnabled() {
    if (!Object.keys(process.env).some((key) => key.startsWith("OTEL_"))) {
        return false;
    }
    return core.getBooleanFromEnv("OTEL_SDK_DISABLED") !== true;
}

/**
 * OtelSDK is a wrapper around the NodeSDK that simplifies the instanciation
 * of the client when using dagger.
 *
 * This automatically add the right context manager and live span processor.
 */
class OtelSDK {
    _otelSDK;
    constructor(sdkOrInstrumentations) {
        if (sdkOrInstrumentations instanceof sdkNode.NodeSDK) {
            this._otelSDK = sdkOrInstrumentations;
        }
        else {
            const exporter = new exporterTraceOtlpProto.OTLPTraceExporter();
            let spanProcessor;
            if (process.env.OTEL_EXPORTER_OTLP_TRACES_LIVE !== undefined) {
                spanProcessor = new LiveSpanProcessor(exporter);
            }
            else {
                spanProcessor = new sdkTraceBase.BatchSpanProcessor(exporter, {
                    scheduledDelayMillis: NEARLY_IMMEDIATE,
                });
            }
            this._otelSDK = new sdkNode.NodeSDK({
                instrumentations: sdkOrInstrumentations,
                contextManager: new DaggerContextManager(),
                spanProcessors: [spanProcessor],
            });
        }
    }
    sdk() {
        return this._otelSDK;
    }
    /**
     * Start the otel SDK.
     */
    start() {
        if (isOtelEnabled() === true) {
            this._otelSDK.start();
        }
    }
    /**
     * Start the otel SDK.
     *
     * @deprecated please use `start`
     */
    initiliaze() {
        this.start();
    }
    /**
     * Shutdown the otel SDK, this will also flush traces
     * before closing the client.
     */
    async shutdown() {
        try {
            if (isOtelEnabled() === true) {
                await this._otelSDK.shutdown();
            }
        }
        catch {
            // Silently fail if otelSDK shutdown fails
            console.warn("failed to shutdown otel sdk");
        }
    }
    /**
     * Shutdown the otel SDK, this will also flush traces
     * before closing the client.
     *
     * @deprecated please use `shutdown`
     */
    async close() {
        await this.shutdown();
    }
}

const tracer = opentelemetry.trace.getTracer("dagger.io/mocha");
/**
 * Extend a mocha `Runner` class to automatically instrument tests and suites
 * based on runner events.
 */
function instrumentRunner(Base) {
    var _a;
    return _a = class InstrumentedRunner extends Base {
            constructor(suite, optionsOrDelay) {
                super(suite, optionsOrDelay);
                /**
                 * Store otel related information to manage span lifecycles.
                 */
                this.__suiteInst = new WeakMap();
                this.__testInst = new WeakMap();
                const sdk = new OtelSDK();
                // Start the SDK
                this.on("start", () => {
                    sdk.start();
                });
                // On suite start, create a span if it's not the root suite.
                this.on("suite", (suite) => {
                    // Skip root suite
                    if (suite.title === "") {
                        return;
                    }
                    // Look up for a potential parent to get context
                    const ctx = this.__getOrCreateContextFromParent(suite.parent);
                    // Create the span and save it to close it after.
                    const span = tracer.startSpan(suite.title, {}, ctx);
                    const spanctx = opentelemetry.trace.setSpan(ctx, span);
                    this.__suiteInst.set(suite, {
                        span,
                        context: spanctx,
                        failed: false,
                    });
                });
                // On suite end, close the span and propagate the failure if possible.
                this.on("suite end", (suite) => {
                    const testInst = this.__suiteInst.get(suite);
                    if (testInst) {
                        if (testInst.failed) {
                            testInst.span.setStatus({ code: opentelemetry.SpanStatusCode.ERROR });
                            this.__setParentAsFailed(suite.parent);
                        }
                        testInst.span.end();
                        this.__suiteInst.delete(suite);
                    }
                });
                // On test running, start the span and execute the test function
                // inside the span's context.
                this.on("test", (test) => {
                    const ctx = this.__getOrCreateContextFromParent(test.parent);
                    const span = tracer.startSpan(test.title, {}, ctx);
                    this.__testInst.set(test, span);
                    const original = test.fn;
                    test.fn = function wrappedTestFn() {
                        return opentelemetry.context.with(opentelemetry.trace.setSpan(ctx, span), () => {
                            return original.apply(this, arguments);
                        });
                    };
                });
                // On test success, set the status to OK.
                this.on("pass", (test) => {
                    var _b;
                    const span = this.__testInst.get(test);
                    if (span) {
                        (_b = span.setStatus) === null || _b === void 0 ? void 0 : _b.call(span, { code: opentelemetry.SpanStatusCode.OK });
                    }
                });
                // On test failure, set the status to error and propagate the
                // error to the parent suite if there's.
                this.on("fail", (test, err) => {
                    var _b;
                    const span = this.__testInst.get(test);
                    if (span) {
                        const message = err instanceof Error ? err.message : undefined;
                        span.recordException(err);
                        (_b = span.setStatus) === null || _b === void 0 ? void 0 : _b.call(span, { code: opentelemetry.SpanStatusCode.ERROR, message });
                        this.__setParentAsFailed(test.parent);
                    }
                });
                // On test ending, end the span.
                this.on("test end", (test) => {
                    const span = this.__testInst.get(test);
                    if (span) {
                        span.end();
                        this.__testInst.delete(test);
                    }
                });
                // On test process ending, shutdown the telemetry to
                // flush remaining traces.
                this.on("end", () => __awaiter(this, void 0, void 0, function* () {
                    yield sdk.shutdown();
                }));
            }
            __getOrCreateContextFromParent(parent) {
                if (!parent) {
                    return opentelemetry.context.active();
                }
                const _parent = this.__suiteInst.get(parent);
                if (!_parent) {
                    return opentelemetry.context.active();
                }
                return _parent.context;
            }
            __setParentAsFailed(parent) {
                if (!parent) {
                    return;
                }
                const _parent = this.__suiteInst.get(parent);
                if (_parent) {
                    _parent.failed = true;
                    this.__suiteInst.set(parent, _parent);
                }
            }
        },
        /**
         * Marks the class as instrumented, to avoid patching it twice.
         */
        _a.__dagger_instrumented__ = true,
        _a;
}

/* Auto-instrument Mocha when it's loaded by the process. */
function patchMocha(mochaExports) {
    const OriginalRunner = mochaExports === null || mochaExports === void 0 ? void 0 : mochaExports.Runner;
    if (!OriginalRunner || OriginalRunner.__dagger_instrumented__) {
        return mochaExports;
    }
    // An ES module namespace (Mocha 12's `mocha` entry point, required from
    // CommonJS) is read-only; the CommonJS module behind it is patched instead.
    const desc = Object.getOwnPropertyDescriptor(mochaExports, "Runner");
    if (desc && !desc.writable && !desc.set) {
        return mochaExports;
    }
    mochaExports.Runner = instrumentRunner(OriginalRunner);
    return mochaExports;
}
// Hook require('mocha') and Mocha's own entry file: lib/mocha.js up to Mocha
// 11, lib/mocha.cjs from Mocha 12, which its CLI requires as "../mocha.cjs".
new requireInTheMiddle.Hook(["mocha"], { internals: true }, (exports, name) => {
    try {
        if (name === "mocha" ||
            name.endsWith("/mocha.js") ||
            name.endsWith("/mocha.cjs") ||
            name.endsWith("/lib/mocha")) {
            return patchMocha(exports);
        }
        return exports;
    }
    catch (err) {
        console.log("[Dagger Mocha] Error during hook:", err);
        return exports;
    }
});
//# sourceMappingURL=register.cjs.map
