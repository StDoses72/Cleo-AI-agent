import { createContext, useContext, type ComponentProps } from "react";
import { SwarmProgress as Current } from "../../src/components/SubtaskList";
import { Progress as Neon } from "./neon/Progress";
import { Progress as Opus } from "./opus/Progress";
import { Progress as Astra } from "./astra/Progress";

export const designs = {
  base: { label: "Cleo", detail: "Opus 适配版", Bar: Current },
  neon: { label: "Neon", detail: "分段进度", Bar: Neon },
  opus: { label: "Opus", detail: "原型", Bar: Opus },
  astra: { label: "Astra", detail: "切换关注", Bar: Astra },
};
export type Design = keyof typeof designs;
export const DesignContext = createContext<Design>("base");
export function SwarmProgress(props: ComponentProps<typeof Current>) {
  const { Bar } = designs[useContext(DesignContext)];
  return <Bar {...props} />;
}
