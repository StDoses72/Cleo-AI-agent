import { t as tr } from "../electron/i18n.mjs";
import { useEffect, useRef, useState } from "react";
import { cleoClient } from "./services/cleoClient";
import { mergeTimelinePage } from "./timeline-cache";
import { SEEK_LEAD } from "./timeline-geometry";
import type { Thread, TimelinePage } from "./types";

type Direction = "latest" | "before" | "after";
interface LoadOptions {
  /** Indexed page requested on selection, before React mounted the pane. */
  openingPage?: Promise<TimelinePage>;
  /** Runs right before the page reaches the thread. */
  beforeApply?: () => void;
  /** Unsaved items the page does not hold stay in the window. */
  preserveUnpersisted?: boolean;
  /** Refresh the latest page where the reader is: the view is not pinned to the end, and what is loaded before the page stays. */
  keepPosition?: boolean;
  /** The end of the window the reader is at, kept when the cache overflows. */
  retain?: "start" | "end";
  /** Asked when the page has arrived, with the window it would leave: false drops the page. The
   * reader has gone on scrolling while it was on its way. */
  accept?: (next: Thread) => boolean;
  /** Seek to the one-based item order and replace the current window. */
  position?: number;
  /** Whether the viewport still wants this seek, including when the request fails. */
  stillAtTarget?: () => boolean;
}

export function useTimelineHistory(thread: Thread | null, update: (id: string, fn: (t: Thread) => Thread) => void,
  readingPlaces: Map<string, { id: string; top: number }>, positions: Map<string, boolean>) {
  const latest = useRef({ thread, update });
  const follow = useRef(true);
  if (latest.current.thread) positions.set(latest.current.thread.id,
    !latest.current.thread.history?.hasAfter);
  latest.current = { thread, update };
  const generation = useRef(0);
  const inFlight = useRef(false);
  // Known here before the next render shows it: the last page failed, or it arrived for this very
  // window and is on its way to the screen.
  const failed = useRef(false);
  const applied = useRef<Thread | null>(null);
  const [busy, setBusy] = useState<"latest" | "before" | "after" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unread, setUnread] = useState(false);
  const [following, setFollowing] = useState(true);
  const retried = useRef<{ direction: Direction; options?: LoadOptions }>({ direction: "latest" });

  useEffect(() => {
    generation.current += 1;
    inFlight.current = false;
    failed.current = false;
    applied.current = null;
    setFollowing(follow.current);
    setBusy(null); setError(null); setUnread(false);
  }, [thread?.id]);

  const request = async (direction: Direction, options: LoadOptions = {}) => {
    const { beforeApply, preserveUnpersisted = false, keepPosition = false, retain, accept, position, stillAtTarget } = options;
    const { thread: current } = latest.current;
    // The newest page and a jump replace whatever page is on its way; an edge page waits for it.
    if (!current || (inFlight.current && direction !== "latest" && position === undefined)) return;
    if (inFlight.current) generation.current++;
    const token = generation.current;
    inFlight.current = true; failed.current = false; setBusy(direction); setError(null);
    retried.current = { direction, options: { ...options, openingPage: undefined } };
    const currentRequest = () => token === generation.current && latest.current.thread?.id === current.id;
    try {
      const cursor = direction === "before" ? current.history?.before : current.history?.after;
      const page = position !== undefined
        ? await cleoClient.loadTimeline(current.id, "around", undefined, position, SEEK_LEAD)
        : await (options.openingPage ?? cleoClient.loadTimeline(current.id, cursor ? direction : "latest", cursor));
      if (!currentRequest()) return;
      if (stillAtTarget && !stillAtTarget()) return false;
      // Keep live items when the seek reaches the newest page.
      const merge = (saved: Thread) => position !== undefined
        ? mergeTimelinePage(saved, page, "latest", page.hasAfter ? undefined : current, !page.hasAfter, { retain: "start" })
        : mergeTimelinePage(saved, page, direction, current, preserveUnpersisted, { retain, keepEarlier: keepPosition });
      const shown = latest.current.thread;
      // A stale edge got a replacement page. The old viewport cannot veto it using old positions.
      const merged = accept && shown && !page.reset ? merge(shown) : null;
      if (merged && !accept!(merged)) return false;
      beforeApply?.();
      latest.current.update(current.id, saved => merged && saved === shown ? merged : merge(saved));
      applied.current = latest.current.thread;
      if (direction === "latest" && !keepPosition) { follow.current = true; setFollowing(true); setUnread(false); }
      return true;
    } catch (failure) {
      if (currentRequest() && (!stillAtTarget || stillAtTarget())) {
        failed.current = true;
        setError(failure instanceof Error ? failure.message : tr("usetimelinehistory.could_not_load_history"));
      }
    } finally {
      if (token === generation.current) { inFlight.current = false; setBusy(null); }
    }
  };

  // A new native projection may reach the stream before the end-of-turn refresh. Keep
  // receiving live content while the replacement loads. Readers of older pages reload on
  // their next cursor request instead of being pulled to the bottom by an incoming item.
  useEffect(() => {
    if (window.cleoWindow?.timelineDebug && thread) {
      console.debug("[cleo-timeline] display", JSON.stringify(thread.items.map(({ id, order, epoch }) => ({ id, order, epoch }))));
    }
    const epoch = thread?.history?.epoch;
    if (epoch && !thread?.history?.hasAfter && !busy && !failed.current && !inFlight.current
        && thread?.items.some(item => item.epoch && item.epoch !== epoch)) {
      void request("latest", { keepPosition: true, preserveUnpersisted: true });
    }
  }, [thread?.items, thread?.history?.epoch, busy]);

  /** Purpose: Load one page and merge it into the window. Output: true once the page is applied,
   * false when `accept` turned it down.
   * A page before or after the window is not asked for while one is on its way, has arrived and is
   * not on screen yet, or failed and waits for the retry: scrolling asks again between two renders.
   */
  const load = async (direction: Direction, options: LoadOptions = {}) => {
    if (direction !== "latest" && (failed.current || latest.current.thread === applied.current)) return;
    return request(direction, options);
  };

  /** Replace the window with a page around the target order, or the latest page for "end". */
  const seek = (position: number | "end", options: Omit<LoadOptions, "position"> = {}) => {
    if (failed.current) return Promise.resolve(undefined);
    return position === "end" ? request("latest", options)
      : request("after", { ...options, position: Math.max(1, Math.floor(position)) });
  };

  return {
    busy, error, unread, following, followRef: follow, load, seek, readingPlaces,
    isActive: (id: string) => latest.current.thread?.id === id,
    retry: () => request(retried.current.direction, retried.current.options),
    follow: (value: boolean) => { follow.current = value; setFollowing(value); if (value) setUnread(false); },
    /** The loaded window ends at the newest item, so live output belongs in it wherever the view is. */
    isFollowing: (id: string) => latest.current.thread?.id === id
      ? !latest.current.thread.history?.hasAfter
      : positions.get(id) ?? true,
    /** The view is pinned to the end and moves with new output. */
    isPinned: (id: string) => latest.current.thread?.id !== id || follow.current,
    notify: (id: string) => { if (latest.current.thread?.id === id) setUnread(true); },
  };
}
