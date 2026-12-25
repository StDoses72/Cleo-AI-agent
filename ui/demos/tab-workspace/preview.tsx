import {createRoot} from "react-dom/client";
import {App} from "../../src/App";
import "../../src/index.css";
import "./preview.css";
import {seed} from "./fixtures";

seed();
document.documentElement.dataset.platform="darwin";
createRoot(document.getElementById("root")!).render(<App/>);
