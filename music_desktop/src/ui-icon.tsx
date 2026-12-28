import type {ReactNode} from "react";
const paths: Record<string,ReactNode> = {
  panels:<><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/></>,
  arrange:<><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M14 4v16M5.5 9h5M7 13h4"/></>,
  layers:<><path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/></>,
  sound:<><path d="M9 17V6l11-3v12M9 9l11-3"/><ellipse cx="6" cy="18" rx="3" ry="2.3"/><ellipse cx="17" cy="16" rx="3" ry="2.3"/></>,
  settings:<><path d="M4 7h7m5 0h4M4 17h3m5 0h8"/><circle cx="13.5" cy="7" r="2.5"/><circle cx="9.5" cy="17" r="2.5"/></>,
  compose:<><path d="M11 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5M14 6l4 4M9 15l1-4 8-8 3 3-8 8-4 1Z"/></>,
  folder:<path d="M3 8V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8h17"/>,
  back:<path d="m11 5-7 7 7 7M5 12h15"/>,
  undo:<path d="m9 4-5 5 5 5M4 9h10a6 6 0 0 1 0 12"/>,
  redo:<path d="m15 4 5 5-5 5m5-5H10a6 6 0 0 0 0 12"/>,
  search:<><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.6 4.6"/></>,
  down:<path d="m7 10 5 5 5-5"/>, plus:<path d="M12 5v14M5 12h14"/>,
  more:<><circle cx="5" cy="12" r=".8"/><circle cx="12" cy="12" r=".8"/><circle cx="19" cy="12" r=".8"/></>,
  pin:<path d="m16 3 5 5-3 1-4 6-2-1-6 6 5-7-2-2 6-5z"/>,
  bolt:<path d="m13 2-9 12h7l-1 8 10-13h-7z" fill="currentColor" strokeWidth="1"/>,
  reset:<><path d="M4 10a8 8 0 1 1 1.8 7M4 4v6h6"/></>,
  next:<path d="m9 5 7 7-7 7"/>,
  shield:<><path d="m12 3 8 3v6c0 4.5-4 7.5-8 9-4-1.5-8-4.5-8-9V6z"/><path d="m8.5 12 2.5 2.5 4.5-5"/></>,
  copy:<><rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3"/></>,
  arrow:<path d="M12 20V4m-6 6 6-6 6 6"/>,check:<path d="m4 12 5 5 11-11"/>,
};
export function Icon({name,size=17}:{name:keyof typeof paths;size?:number}){return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>}
