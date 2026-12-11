import {useEffect,useRef,useState} from "react";
import {Icon} from "./ui-icon";
type Thread={id:string;title:string;projectId:string;archived?:boolean;messages:string[];replies?:Record<number,string>};
export function ConversationSearch({tasks,projects,select,close}:{tasks:Thread[];projects:{id:string;title:string}[];select:(id:string)=>void;close:()=>void}){
 const dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null);
 const [query,search]=useState(""),[active,highlight]=useState(0);
 useEffect(()=>{dialog.current?.showModal();input.current?.focus()},[]);
 const needle=query.trim().toLocaleLowerCase();
 const matches=tasks.slice().reverse().filter(t=>[t.title,...t.messages,...Object.values(t.replies??{})].some(v=>v.toLocaleLowerCase().includes(needle)));
 function open(t:Thread){close();select(t.id)}
 useEffect(()=>{dialog.current?.querySelector('[aria-selected=true]')?.scrollIntoView({block:"nearest"})},[active]);
 return <dialog ref={dialog} className="conversation-search" aria-label="搜索对话" onCancel={e=>{e.preventDefault();close()}} onClick={e=>{if(e.target===dialog.current) {const r=dialog.current.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close()}}}>
 <div className="search-head"><Icon name="search" size={20}/><input aria-label="搜索标题或消息" aria-controls="search-results" role="combobox" aria-expanded="true" aria-activedescendant={matches[active]?"hit-"+matches[active].id:undefined}
 ref={input} value={query} onChange={e=>{search(e.target.value);highlight(0)}} placeholder="搜索标题或消息…" onKeyDown={e=>{
 if(e.nativeEvent.isComposing||!matches.length)return;
 if(e.key==="ArrowDown"||e.key==="ArrowUp"){e.preventDefault();highlight(i=>(i+(e.key==="ArrowDown"?1:-1)+matches.length)%matches.length)}
 if(e.key==="Enter"){e.preventDefault();open(matches[active]??matches[0])}
 }}/><button onClick={close} aria-label="关闭搜索"><kbd>Esc</kbd></button></div>
 <small>{needle?"搜索结果":"最近对话"}</small><div role="listbox" id="search-results">{matches.map((t,i)=><button key={t.id} id={"hit-"+t.id} role="option" aria-selected={i===active} onClick={()=>open(t)}>
 <Icon name="compose"/><span>{t.title}</span><small>{projects.find(p=>p.id===t.projectId)?.title}{t.archived?" · 已归档":""}</small></button>)}
 {!matches.length&&<p>没有找到匹配的对话</p>}</div></dialog>
}
