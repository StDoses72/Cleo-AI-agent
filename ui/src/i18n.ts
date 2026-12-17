import { useEffect, useSyncExternalStore } from "react";
import { getLanguage, setLanguage, subscribeLanguage } from "../electron/i18n.mjs";
export { getLanguage, setLanguage, t, type UiLanguage } from "../electron/i18n.mjs";

if (typeof window !== "undefined") {
  setLanguage(window.cleoWindow?.language ?? "zh-CN");
  window.cleoWindow?.onLanguageChanged?.(setLanguage);
}

export function useLanguage() {
  const language = useSyncExternalStore(subscribeLanguage, getLanguage, getLanguage);
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  return language;
}

/** One way to show a moment, in the interface language: "Dec 17, 5:10 PM", "12月17日 17:10".
 * The year appears only when it is not the current one. */
export function dateTime(value: number | string | Date) {
  const date = new Date(value);
  return new Intl.DateTimeFormat(getLanguage(), {
    ...(date.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" as const }),
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  }).format(date);
}
