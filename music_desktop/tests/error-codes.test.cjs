const assert = require("node:assert/strict");
const test = require("node:test");
const { describeError, findUnifiedErrorCode } = require("../src/error-codes.ts");
const { buildDiagnosticBundle } = require("../src/diagnostics.ts");

test("each registered error has a unified code and Chinese troubleshooting guidance", () => {
  const cases = [
    ["http_401", "MM-MODEL-AUTH"],
    ["http_407", "MM-MODEL-PROXY"],
    ["http_429", "MM-MODEL-LIMIT"],
    ["model_ttfb_timeout", "MM-MODEL-FIRST-RESPONSE-TIMEOUT"],
    ["model_idle_timeout", "MM-MODEL-STREAM"],
    ["model_output_limit", "MM-MODEL-OUTPUT-LIMIT"],
    ["context_length_exceeded", "MM-MODEL-CONTEXT-LIMIT"],
    ["context_window_exceeded", "MM-MODEL-CONTEXT-LIMIT"],
    ["http_503", "MM-MODEL-SERVICE"],
    ["http_404", "MM-MODEL-REQUEST"],
    ["engine_exit", "MM-ENGINE-UNAVAILABLE"],
    ["stale_expected_revision", "MM-ENGINE-REVISION"],
    ["RECOVERY_REQUIRED", "MM-ENGINE-RECOVERY"],
    ["recovery_required", "MM-ENGINE-RECOVERY"],
    ["locked_scope_violation", "MM-ENGINE-LOCKED-SCOPE"],
    ["ENGINE_BUSY", "MM-ENGINE-EXECUTION"],
    ["amt_provider_not_configured", "MM-AMT-CONFIGURATION"],
    ["amt_model_weights_missing", "MM-AMT-WEIGHTS"],
    ["amt_audio_resource_limit_exceeded", "MM-AMT-INPUT"],
    ["amt_stem_cache_quota_exceeded", "MM-AMT-STORAGE"],
    ["transcription_provider_timeout", "MM-AMT-TIMEOUT"],
    ["amt_worker_failed", "MM-AMT-WORKER"],
    ["audio_transcription_cancelled", "MM-AMT-CANCELLED"],
    ["history_save_pending", "MM-UI-HISTORY-SAVE"],
    ["chat_worker_exited", "MM-UI-CHAT"],
    ["tool_request_failed", "MM-UI-TOOL"],
    ["skill_digest_mismatch", "MM-UI-SKILL"],
    ["unknown", "MM-UI-UNKNOWN"],
  ];

  const details = { note: "  original detail\n", nested: { revision: 0 } };
  for (const [rawCode, unifiedCode] of cases) {
    const error = describeError({ code: rawCode, details });
    assert.equal(error.code, unifiedCode, rawCode);
    assert.equal(error.rawCode, rawCode);
    assert.strictEqual(error.details, details);
    assert.match(error.title, /\p{Script=Han}/u);
    assert.match(error.summary, /\p{Script=Han}/u);
    assert.ok(error.steps.length > 0);
    for (const step of error.steps) assert.match(step, /\p{Script=Han}/u);
  }
});

test("HTTP 400 preserves the provider context_window_exceeded code through the Pi worker", async () => {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const { emptyHistory } = await import("../src/context-manager.ts");
  const limits = { contextWindow: 128000, maxTokens: 4096 };
  const model = { id: "test", provider: "desktop", api: "openai-completions", baseUrl: "http://127.0.0.1/v1",
    input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...limits };
  for (const [providerCode, expectedRawCode, unifiedCode] of [
    ["context_window_exceeded", "context_window_exceeded", "MM-MODEL-CONTEXT-LIMIT"],
    ["invalid_request_error", "http_400", "MM-MODEL-REQUEST"],
  ]) {
    const worker = createRequestStream(streamSimple, {
      config: { modelId: model.id, baseUrl: model.baseUrl }, history: emptyHistory(),
      state: { revision: 1 }, manualEdits: [], anchors: { invariants: "", lockedScopes: [] },
    }, limits);
    const result = await worker.streamFn(model, {
      messages: [
        { role: "system", content: "test", timestamp: 0 },
        { role: "user", content: "检查工程", timestamp: 1 },
      ],
    }, {
      apiKey: "fixture",
      fetch: async () => Response.json({ error: { code: providerCode, message: "Request rejected" } }, { status: 400 }),
    }).result();
    assert.equal(result.stopReason, "error");
    const failure = worker.terminal().failure;
    assert.equal(failure.code, expectedRawCode);
    assert.equal(describeError(failure).code, unifiedCode);
  }
});

test("fallback preserves unfamiliar raw values without treating them as registered", () => {
  for (const code of [undefined, "", "__proto__", "amt_future_unknown", " HTTP_401 ", "http_401\n"]) {
    assert.equal(findUnifiedErrorCode(code), undefined);
    const error = describeError({ code, details: null });
    assert.equal(error.code, "MM-UI-UNKNOWN");
    assert.equal(error.rawCode, code);
    assert.equal(error.details, null);
  }
});

test("diagnostics retain both codes for recognized errors and keep free-form input out of exports", () => {
  const privateText = "http://user:password@proxy.local/private";
  const bundle = buildDiagnosticBundle({
    errorCode: "http_401",
    details: privateText,
    receipts: [
      { status: "failed", errorCode: "RECOVERY_REQUIRED" },
      { status: "failed", errorCode: "amt_model_weights_missing", details: privateText },
      { status: "failed", errorCode: privateText, message: privateText },
      { status: "failed", errorCode: "amt_future_unknown" },
    ],
  });
  assert.equal(bundle.errorCode, "http_401");
  assert.equal(bundle.unifiedErrorCode, "MM-MODEL-AUTH");
  assert.deepEqual(JSON.parse(JSON.stringify(bundle.receipts)), [
    { status: "failed", errorCode: "RECOVERY_REQUIRED", unifiedErrorCode: "MM-ENGINE-RECOVERY" },
    { status: "failed", errorCode: "amt_model_weights_missing", unifiedErrorCode: "MM-AMT-WEIGHTS" },
    { status: "failed" },
    { status: "failed" },
  ]);
  assert.doesNotMatch(JSON.stringify(bundle), /password|proxy\.local|private|amt_future_unknown/);
  assert.equal(buildDiagnosticBundle({ errorCode: privateText }).unifiedErrorCode, undefined);
});

test("error codes carry no write certainty or retry permission, even for recovery errors", () => {
  const code = "write_outcome_uncertain";
  const view = describeError({ code });
  assert.deepEqual(Object.keys(view).sort(), ["code", "details", "rawCode", "steps", "summary", "title"]);
  const states = ["confirmed", "uncertain", "none", undefined];
  const bundle = buildDiagnosticBundle({
    receipts: states.map(writeState => ({
      status: "failed",
      errorCode: code,
      writeState,
      ...(writeState === "confirmed" ? { confirmedRevision: 7 } : {}),
    })),
  });
  for (const [index, receipt] of bundle.receipts.entries()) {
    assert.equal(receipt.unifiedErrorCode, view.code);
    assert.equal(receipt.errorCode, code);
    assert.equal(receipt.writeState, states[index]);
    assert.equal(receipt.confirmedRevision, index === 0 ? 7 : undefined);
    assert.equal(receipt.retryable, undefined);
  }
});
