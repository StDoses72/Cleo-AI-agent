import { useEffect,useRef } from "react";
import { badgeFor } from "./fixtures";
import type { Project } from "../../src/types";
export function PreviewGraph({project}:{project?:Project}){
  const ref=useRef<HTMLIFrameElement>(null);
  const sync=()=>ref.current?.contentWindow?.postMessage({type:'demo:project',name:project?.name||'Cleo',branch:project?.branch||'main',badge:badgeFor(project)},'*');
  useEffect(sync,[project?.id]);
  return <iframe className="lab-graph" title="Git Graph" sandbox="allow-scripts" src="graph.html" onLoad={sync} ref={ref}/>;
}
