import { useEffect, useRef, useState } from "react";
import { PROVIDER_PRESETS } from "./provider-presets";
import { Icon } from "./ui-icon";
export type Preset = typeof PROVIDER_PRESETS[number];
const groups=["全部","模型厂商","第三方平台","本地服务"] as const;
const metadata:Record<string,[string,string,string]>={
  openai:["模型厂商","OA","OpenAI 官方"],anthropic:["模型厂商","A","Claude"],google:["模型厂商","G","Gemini 谷歌"],
  deepseek:["模型厂商","D","深度求索"],openrouter:["第三方平台","OR","聚合"],ww:["第三方平台","W","自有网关"],
  ollama:["本地服务","Ol","本机"],custom:["全部","＋","兼容接口"]
};
export const presetName=(p:Preset)=>p.id==="custom"?"自定义配置":p.id==="google"?"Gemini":p.name;
export function PresetMark({id}:{id?:string}){return <span aria-hidden="true" className={"preset-mark mark-"+(id??"custom")}>{metadata[id??"custom"]?.[1]??"＋"}</span>}
export function PresetPicker({choose}:{choose:(p:Preset)=>void}){
 const [query,search]=useState(""),[group,filter]=useState<string>("全部");const input=useRef<HTMLInputElement>(null);
 useEffect(()=>{input.current?.focus();const key=(e:KeyboardEvent)=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="f"){e.preventDefault();input.current?.select()}};window.addEventListener("keydown",key);return()=>window.removeEventListener("keydown",key)},[]);
 const hits=PROVIDER_PRESETS.filter(p=>[p.name,presetName(p),p.baseUrl,metadata[p.id][2]].join(" ").toLowerCase().includes(query.trim().toLowerCase()))
 .sort((a,b)=>Number(b.id==="custom")-Number(a.id==="custom")||presetName(a).localeCompare(presetName(b)));
 const visible=hits.filter(p=>group==="全部"||metadata[p.id][0]===group);
 return <div className="preset-picker"><div className="picker-search"><Icon name="search"/><input ref={input} aria-label="搜索供应商预设" value={query} onChange={e=>search(e.target.value)} placeholder="搜索供应商名称、网址或别名…"/><kbd>⌘ / Ctrl F</kbd></div>
 <div className="preset-layout"><div className="preset-categories">{groups.map(g=><button type="button" key={g} onClick={()=>filter(g)} aria-pressed={group===g}>{g}<small>{hits.filter(p=>g==="全部"||metadata[p.id][0]===g).length}</small></button>)}</div>
 <div className="preset-choices">{visible.map(p=><button key={p.id} type="button" aria-label={presetName(p)} onClick={()=>choose(p)}><PresetMark id={p.id}/><span><strong>{presetName(p)}</strong><small>{p.baseUrl?new URL(p.baseUrl).host:metadata[p.id][2]}</small></span></button>)}
 {!visible.length && <div className="no-matches"><p>没有匹配的预设</p><button type="button" onClick={()=>choose(PROVIDER_PRESETS.find(p=>p.id==="custom")!)}>用自定义配置添加</button></div>}</div></div></div>
}
