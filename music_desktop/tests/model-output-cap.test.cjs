const assert = require("node:assert/strict");
const test = require("node:test");

const desktop = import("../src/context-manager.ts");
const standalone = import("../../music_agent_core/packages/pi-core/src/real-pi.ts");

test("desktop and standalone Pi use capability defaults with a conservative fallback", async () => {
  const [desktopLimits, piLimits] = await Promise.all([desktop, standalone]);
  for (const [id, protocol, expected] of [
    ["private-relay", "openai-completions", 8192],
    ["unknown-alias", "google-generative-ai", 8192],
    ["unknown-alias", "anthropic-messages", 8192],
    ["google/gemini-2.0-flash", "google-generative-ai", 8192],
    ["google/gemini-2.5-flash", "google-generative-ai", 32768],
    ["router/GPT-5.4", "openai-responses", 32768],
    ["claude-sonnet-4-6", "anthropic-messages", 32768],
    ["deepseek-chat", "openai-completions", 32768],
  ]) {
    const limits = desktopLimits.resolveModelLimits(id, protocol);
    assert.equal(limits.maxTokens, expected, id);
    assert.deepEqual(limits, piLimits.resolveModelLimits(id, protocol), id);
  }
});

test("automatic caps tighten for a small context and explicit overrides take precedence", async () => {
  const { resolveModelLimits } = await desktop;
  assert.deepEqual(resolveModelLimits("private-relay", undefined, { contextWindow: 8192 }), {
    contextWindow: 8192, maxTokens: 2048,
  });
  assert.equal(resolveModelLimits("gpt-5.4", undefined, { contextWindow: 16384 }).maxTokens, 4096);
  assert.equal(resolveModelLimits("gpt-5.4", undefined, { contextWindow: 8192, maxTokens: 5000 }).maxTokens, 5000);
  assert.equal(resolveModelLimits("gpt-5.4", undefined, { contextWindow: 8192, maxTokens: 10000 }).maxTokens, 8191);
});

test("sent cap is read from the serialized field for each supported protocol", async () => {
  const { sentOutputCap } = await desktop;
  assert.equal(sentOutputCap({ max_tokens: 3000 }), 3000);
  assert.equal(sentOutputCap({ max_completion_tokens: 3200 }), 3200);
  assert.equal(sentOutputCap({ max_output_tokens: 3400 }), 3400);
  assert.equal(sentOutputCap({ generationConfig: { maxOutputTokens: 3600 } }), 3600);
  assert.equal(sentOutputCap({}), undefined);
  assert.equal(sentOutputCap({ max_tokens: "3000" }), undefined);
});
