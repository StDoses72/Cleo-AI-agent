import {createContext,useContext,useState} from 'react'
import {Layers, MousePointer2, X, ChevronDown} from 'lucide-react'

export type Reference={id:number;group:boolean;source:string;items:{name:string;selector:string}[]}
export const TrayContext=createContext<{refs:Reference[];remove:(id?:number)=>void}>({refs:[],remove:()=>{}})
const label=(r:Reference)=>r.group?'组合 · '+r.items.length+' 项':r.items[0].name
export function useReferences(){
  const {refs,remove}=useContext(TrayContext)
  const summary=refs.map(r=>'['+label(r)+'] '+r.items.map(i=>i.name).join('、')).join('\n')
  return {summary,send:(text:string)=>{
    if(!summary)return text
    remove()
    return summary===text?text:summary+'\n\n'+text
  }}
}
export function ReferenceTray(){
  const {refs,remove}=useContext(TrayContext)
  const [expanded,setExpanded]=useState(-1)
  if(!refs.length)return null
  const current=refs.find(r=>r.id===expanded)
  return <div className="lab-refs">
    {refs.map(r=><span className="lab-token" key={r.id}>
      <button onClick={()=>setExpanded(expanded===r.id?-1:r.id)} type="button" aria-expanded={r.id===expanded} title={r.source}>
        {r.group?<Layers size={13}/>:<MousePointer2 size={13}/>}{label(r)}<ChevronDown size={11}/>
      </button>
      <button onClick={()=>remove(r.id)} type="button" aria-label="移除引用"><X size={12}/></button>
    </span>)}
    {current&&<div className="lab-ref-list">{current.items.map((e,i)=><div key={i}>{e.name}<code>{e.selector}</code></div>)}</div>}
  </div>
}
