import { wwPreset } from "./provider-presets";
import type { Protocol, PublicProvider } from "./model-connection";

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

// Eligible for a synthetic listening test only. Never infer gateway support from a model name.
export function modelAudioInput(provider: Pick<PublicProvider, "modelId" | "preset" | "protocol" | "audioInput" | "modelOptions">, modelId: string) {
  const configured = provider.modelId === modelId ? provider.audioInput : undefined;
  const override = provider.modelOptions?.find(item => item.id === modelId)?.audioInput;
  if (configured === false || override === false) return false;
  if (configured || override) return true;
  if (provider.preset === wwPreset.id && modelId === wwPreset.recommendedAudioModel &&
      (provider.protocol === "openai-completions" || provider.protocol === "openai-responses")) return true;
}
