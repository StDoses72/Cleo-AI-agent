import { t as tr } from "./i18n.mjs";
import { openLocalHref, resolveLocalTarget } from "./local-files.mjs";

/**
 * Purpose: What a right-clicked link in a message points to (#216).
 * Input: the link and the task's folder. Output: `{ kind, path, error }`: "web" for http(s),
 * "address" for mailto, otherwise the local "file" or "directory". A local link that cannot be
 * resolved is still a "file", with the reason in `error`: choosing an entry then reports it.
 */
export async function linkTarget(href, workspacePath) {
  const value = String(href || "").trim();
  if (/^https?:/i.test(value)) return { kind: "web", path: null, error: null };
  if (/^mailto:/i.test(value)) return { kind: "address", path: null, error: null };
  try {
    const { path, kind } = await resolveLocalTarget(value, workspacePath);
    return { kind, path, error: null };
  } catch (error) {
    return { kind: "file", path: null, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The system file manager's entries, named as each platform names it. */
const fileManager = {
  darwin: () => ({ show: tr("link_menu.show_in_finder"), open: tr("link_menu.open_in_finder") }),
  win32: () => ({ show: tr("link_menu.show_in_explorer"), open: tr("link_menu.open_in_explorer") }),
  other: () => ({ show: tr("link_menu.show_in_file_manager"), open: tr("link_menu.open_in_file_manager") }),
};

/**
 * Purpose: The menu entries for one kind of link.
 * Input: the target's kind and the platform. Output: `{ id, label }` entries and separators.
 */
export function linkMenuEntries(kind, platform = process.platform) {
  const manager = (fileManager[platform] ?? fileManager.other)();
  const separator = { type: "separator" };
  if (kind === "web") {
    return [{ id: "open-browser", label: tr("link_menu.open_in_browser") }, separator,
      { id: "copy", label: tr("link_menu.copy_link") }];
  }
  if (kind === "address") return [{ id: "copy", label: tr("link_menu.copy_link") }];
  if (kind === "directory") {
    return [{ id: "open-local", label: manager.open }, separator, { id: "copy", label: tr("link_menu.copy_path") }];
  }
  return [{ id: "open-local", label: tr("link_menu.open_with_default_app") }, { id: "reveal", label: manager.show },
    separator, { id: "copy", label: tr("link_menu.copy_path") }];
}

/**
 * Purpose: Show the menu for a right-clicked link and do what was chosen.
 * Input: the link, the task's folder, and the system pieces: `popup(entries)` resolves to the
 * chosen id or null, `shell` (openExternal, openPath, showItemInFolder) and `clipboard`.
 * Output: `{ ok: true }`, or `{ ok: false, error }` when the chosen action could not be done.
 * Opening a local file goes through the same checks as clicking it: programs and scripts never run.
 */
export async function showLinkMenu({ href, workspacePath, platform = process.platform, popup, shell, clipboard }) {
  const value = String(href || "").trim();
  const target = await linkTarget(value, workspacePath);
  const chosen = await popup(linkMenuEntries(target.kind, platform));
  try {
    if (chosen === "open-browser") await shell.openExternal(value);
    else if (chosen === "open-local") await openLocalHref({ href: value, workspacePath, shellAdapter: shell });
    else if (chosen === "reveal") {
      if (target.error) throw new Error(target.error);
      shell.showItemInFolder(target.path);
    } else if (chosen === "copy") clipboard.writeText(target.path ?? value);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
