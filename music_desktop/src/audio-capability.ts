import type { Protocol } from "./model-connection";

export type AudioEndpoint = { baseUrl: string; protocol: Protocol; modelId: string; configGeneration?: number; audioInput?: boolean };
const supported = new Set<Protocol>(["openai-responses", "openai-completions", "google-generative-ai"]);
const knownEndpoints = new Set([
  JSON.stringify(["https://api.openai.com/v1", "openai-completions", "gpt-audio"]),
  JSON.stringify(["https://generativelanguage.googleapis.com/v1beta", "google-generative-ai", "gemini-2.5-flash"]),
  JSON.stringify(["https://generativelanguage.googleapis.com/v1beta", "google-generative-ai", "gemini-2.5-pro"]),
]);
export function capabilityKey(endpoint: AudioEndpoint) {
  return JSON.stringify([endpoint.baseUrl.replace(/\/+$/, ""), endpoint.protocol, endpoint.modelId]);
}
export function resolveNativeAudioCapability(endpoint: AudioEndpoint): boolean {
  if (endpoint.audioInput === false || !supported.has(endpoint.protocol)) return false;
  return endpoint.audioInput === true || knownEndpoints.has(capabilityKey(endpoint));
}
