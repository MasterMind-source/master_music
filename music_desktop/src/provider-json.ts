import type { ProviderInput } from "./model-connection";
import { checkedProviderModels } from "./provider-models";
const fields=["name","notes","baseUrl","protocol","modelId","models","contextWindow","maxTokens","modelOptions","audioInput"] as const;
export function connectionJSON(draft: ProviderInput) {
  return JSON.stringify(Object.fromEntries(fields.filter(k=>draft[k]!==undefined).map(k=>[k,draft[k]])),null,2);
}
export function parseConnectionJSON(text:string):ProviderInput {
  const value=JSON.parse(text);
  if(!value||Array.isArray(value)||typeof value!=="object")throw Error("请输入配置对象");
  if(Object.keys(value).some(k=>!fields.includes(k as typeof fields[number])))throw Error("含有不支持的字段。凭据请在 API Key 栏填写。");
  for(const k of ["name","modelId","baseUrl","protocol"])if(typeof value[k]!=="string" || !value[k].trim())throw Error("缺少有效的 "+k);
  if(!["openai-completions","openai-responses","anthropic-messages","google-generative-ai"].includes(value.protocol))throw Error("未知接口协议");
  if(value.notes!==undefined && (typeof value.notes!=="string" || value.notes.length>240))throw Error("备注最多 240 个字符");
  if(value.models!==undefined && (!Array.isArray(value.models)||value.models.some((m:unknown)=>typeof m!=="string")))throw Error("模型列表应为字符串数组");
  for(const [k,min] of [["contextWindow",1024],["maxTokens",1]] as const)if(value[k]!=null && (!Number.isSafeInteger(value[k]) || value[k]<min))throw Error("无效的 "+k);
  if(value.audioInput!==undefined && typeof value.audioInput!=="boolean")throw Error("音频输入设置须为布尔值");
  return {...value,notes:value.notes??"",models:value.models??[],contextWindow:value.contextWindow??null,maxTokens:value.maxTokens??null,
    modelOptions:checkedProviderModels(value.modelOptions??[],value.protocol,{contextWindow:value.contextWindow??undefined,maxTokens:value.maxTokens??undefined})};
}
