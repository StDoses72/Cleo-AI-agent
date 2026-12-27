import { useState } from "react";
import { createRoot } from "react-dom/client";
import { RotateCcw, StepForward } from "lucide-react";
import "../../src/index.css";
import { App } from "../../src/App";
import { designs, DesignContext, type Design } from "./designs";
import { advance, seed, installBrowser } from "./fixture";
import { seedReview } from "./changes-preview";
import "./preview.css";

const entry = location.hash.slice(1) as Design;
const initial = Object.hasOwn(designs, entry) ? entry : "base";
document.documentElement.dataset.platform = "darwin";
document.documentElement.dataset.design = initial;
installBrowser();
const review = document.documentElement.hasAttribute("data-review");
if (review) seedReview();
else seed();

function Preview() {
  const [design, setDesign] = useState(initial);
  const [steps, setSteps] = useState(0);
  return <DesignContext.Provider value={design}>
    <nav className="design-tools" aria-label="开发窗口对比">
      <strong>开发窗口 <small>离线演示</small></strong>
      {review ? <span>变更审查 · 模拟工作区</span> : <div>{(Object.keys(designs) as Design[]).map(id =>
        <button type="button" key={id} data-choice={id} aria-pressed={id === design}
          onClick={() => {
            document.documentElement.dataset.design = id;
            history.replaceState(null, "", "#" + id);
            setDesign(id);
          }}>{designs[id].label} <span>{designs[id].detail}</span></button>)}</div>}
      <aside>
        {!review && <button onClick={() => { advance(); setSteps(steps + 1); }} disabled={steps >= 2}
          title="推进模拟的后台任务"><StepForward size={14} />推进进度</button>}
        <button onClick={() => location.reload()} title="重置演示"><RotateCcw size={14} />重置</button>
      </aside>
    </nav>
    <App />
  </DesignContext.Provider>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
