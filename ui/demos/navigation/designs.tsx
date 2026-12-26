import { createContext, useContext, type ComponentProps } from "react";
import { SwarmProgress as Base } from "../../src/components/SubtaskList";
import { Progress as Neon } from "./neon/Progress";
import { Progress as Opus } from "./opus/Progress";
import { Progress as Astra } from "./astra/Progress";

export const designs = {
  neon: { label: "Neon", detail: "分段进度", Bar: Neon },
  opus: { label: "Opus", detail: "展开清单", Bar: Opus },
  astra: { label: "Astra", detail: "切换关注", Bar: Astra },
  base: { label: "PR", detail: "基础版", Bar: Base },
};
export type Design = keyof typeof designs;
export const DesignContext = createContext<Design>("neon");
export function SwarmProgress(props: ComponentProps<typeof Base>) {
  const { Bar } = designs[useContext(DesignContext)];
  return <Bar {...props} />;
}
