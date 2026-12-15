import { availableEfforts, type Effort } from "./composer-options";

export type ProviderModel = {
  id: string;
  label?: string;
  contextWindow?: number;
  maxTokens?: number;
  temperature?: number;
  defaultEffort?: Effort;
  audioInput?: boolean;
};

export const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

export function tokenOverride(value: unknown, min: number, label: string): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw Error(label + "必须是至少 " + min + " 的整数");
  return value;
}

export function maximumTemperature(protocol: string) {
  return protocol === "anthropic-messages" ? 1 : 2;
}

export function checkedProviderModels(value: unknown, protocol: string, defaults: Pick<ProviderModel, "contextWindow" | "maxTokens"> = {}): ProviderModel[] {
  if (!Array.isArray(value)) throw Error("模型参数应为数组");
  const ids = new Set<string>();
  return value.map((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("模型参数格式无效");
    if (Object.keys(raw).some(key => !["id", "label", "contextWindow", "maxTokens", "temperature", "defaultEffort", "audioInput"].includes(key)))
      throw Error("包含不支持的模型参数");
    const { id, label, contextWindow, maxTokens, temperature, defaultEffort, audioInput } = raw as Record<string, unknown>;
    if (typeof id !== "string" || !modelIdPattern.test(id)) throw Error("请输入有效的模型 ID");
    if (ids.has(id)) throw Error(`模型 ${id} 的参数重复`);
    ids.add(id);
    if (label != null && (typeof label !== "string" || label.length > 80 || /[\u0000-\u001f\u007f]/u.test(label)))
      throw Error(`模型 ${id} 的显示名称无效`);
    const context = tokenOverride(contextWindow, 1024, "模型上下文窗口");
    const output = tokenOverride(maxTokens, 1, "模型最大输出");
    const effectiveContext = context ?? defaults.contextWindow;
    const effectiveOutput = output ?? defaults.maxTokens;
    if (effectiveContext !== undefined && effectiveOutput !== undefined && effectiveOutput >= effectiveContext)
      throw Error(`模型 ${id} 的最大输出必须小于上下文窗口`);
    if (temperature != null && (typeof temperature !== "number" || !Number.isFinite(temperature) ||
        temperature < 0 || temperature > maximumTemperature(protocol)))
      throw Error(`模型 ${id} 的温度须为 0 到 ${maximumTemperature(protocol)}`);
    if (defaultEffort != null && !availableEfforts(protocol, id).includes(defaultEffort as Effort))
      throw Error(`模型 ${id} 不支持选定的推理档位`);
    if (audioInput !== undefined && typeof audioInput !== "boolean") throw Error("音频输入设置须为布尔值");
    return {
      id,
      ...(typeof audioInput === "boolean" ? { audioInput } : {}),
      ...(typeof label === "string" && label.trim() ? { label: label.trim() } : {}),
      ...(context === undefined ? {} : { contextWindow: context }),
      ...(output === undefined ? {} : { maxTokens: output }),
      ...(typeof temperature === "number" ? { temperature } : {}),
      ...(defaultEffort ? { defaultEffort: defaultEffort as Effort } : {}),
    };
  });
}
