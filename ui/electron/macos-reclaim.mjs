import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path/posix";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import { t as tr } from "./i18n.mjs";

// Never elevate Electron, an installed package, or a program in a writable location.
// This is the one fixed legacy PKG root. No renderer-supplied path reaches the shell.
export const MAC_SYSTEM_ROOT = "/Library/Application Support/Cleo/runtimes/online";
const caches = new Set(["downloads", "pip-cache", "npm-cache"]);
const digest = /^[a-f0-9]{64}$/;
export const authorizationScript = `on run argv
  set commandText to "/bin/sh -c " & quoted form of (item 1 of argv)
  try
    return do shell script commandText with prompt (item 2 of argv) with administrator privileges
  on error number -128
    return "cancelled"
  end try
end run`;

/** Validate a machine-owned instance, not just a relative name. */
export function systemTarget(entry, info) {
  const name = basename(entry.path);
  const allowed = entry.kind === "package-cache" ? caches.has(name)
    : entry.kind === "online-runtime" && entry.ownership === "retired" && digest.test(name);
  if (!allowed || entry.action !== "reclaim" || entry.path !== join(MAC_SYSTEM_ROOT, name)
      || !info.isDirectory() || info.uid !== 0 || (info.mode & 0o022)
      || entry.instance !== `${info.ino}:${Math.round(info.birthtimeMs)}`) return null;
  const stamp = `${info.dev}:${info.ino}:${Math.floor(info.birthtimeMs / 1000)}`;
  return /^\d+:\d+:\d+$/.test(stamp) ? { name, stamp } : null;
}

/** All variable shell words have a closed alphabet. The elevated process creates its own
 * lock before waiting for a fresh ownership check. It never writes to the user's temp dir. */
export function cleanupCommand(targets, token, gate) {
  if (!/^[0-9a-f-]{36}$/.test(token) || !/^\/private\/tmp\/cleo-reclaim-[A-Za-z0-9]{6}$/.test(gate)
      || !targets.length || targets.some(({ name, stamp }) => !(digest.test(name) || caches.has(name))
        || !/^\d+:\d+:\d+$/.test(stamp))) throw new Error("Invalid cleanup request.");
  return `set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PATH
umask 022
root='${MAC_SYSTEM_ROOT}'
trusted() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -f %u "$1")" = 0 ] &&
    [ $((0$(stat -f %Lp "$1") & 022)) -eq 0 ]
}
for dir in /Library '/Library/Application Support' '/Library/Application Support/Cleo' '/Library/Application Support/Cleo/runtimes' "$root"; do
  trusted "$dir" || exit 1
done
cd "$root"
[ "$(pwd -P)" = "$root" ] || exit 1
lock=.cleanup.lock
[ ! -e "$lock" ] && [ ! -L "$lock" ] || exit 1
(set -C; printf '{"pid":%s,"token":"${token}"}' "$$" > "$lock") || exit 1
trap 'rm -f "$lock"' EXIT
trap 'exit 1' HUP INT TERM
i=0
while [ ! -f '${gate}/approved' ]; do
  [ -d '${gate}' ] && [ "$i" -lt 300 ] || exit 1
  sleep 0.1
  i=$((i + 1))
done
for staging in .install-*; do [ ! -e "$staging" ] || exit 1; done
remove() {
  trusted "$1" || return 0
  [ "$(stat -f %d "$1")" = "$(stat -f %d .)" ] || return 0
  [ "$(stat -f '%d:%i:%B' "$1")" = "$2" ] || return 0
  case "$1" in
    pip-cache|npm-cache|downloads) ;;
    *)
      marker="$1/ready.json"
      [ -f "$marker" ] && [ ! -L "$marker" ] && [ "$(stat -f %u "$marker")" = 0 ] || return 0
      [ "$(plutil -extract key raw -o - "$marker")" = "$1" ] || return 0
      # Check all accounts after the authorization dialog closes. Fail closed on probe errors.
      if open=$(lsof -nP -t +D "$root/$1" 2>&1); then return 0; else status=$?; fi
      [ "$status" = 1 ] && [ -z "$open" ] || return 0
      ;;
  esac
  [ "$(stat -f '%d:%i:%B' "$1")" = "$2" ] || return 0
  rm -rfx "$1" && printf '%s\\n' "$1" || return 0
}
${targets.map(({ name, stamp }) => `remove ${name} ${stamp}`).join("\n")}`;
}

/** AppleScript converts embedded newlines to carriage returns by default. */
export function cleanupResults(stdout) {
  return stdout.trim().split(/[\r\n]+/).filter(Boolean);
}

/** One administrator prompt per batch. Only the helper's exact success lines count. */
export async function reclaimMacSystem(targets, recheck) {
  if (process.platform !== "darwin") throw new Error("macOS only.");
  const gate = await fs.mkdtemp("/private/tmp/cleo-reclaim-");
  const token = randomUUID();
  try {
    const command = cleanupCommand(targets, token, gate);
    const execution = promisify(execFile)("/usr/bin/osascript",
      ["-e", authorizationScript, command, tr("storage_reclaim.mac_prompt")], { timeout: 180000 });
    let finished = false;
    const completion = execution.then(({ stdout }) => cleanupResults(stdout), () => [])
      .finally(() => { finished = true; });
    while (!finished) {
      const lock = await fs.readFile(join(MAC_SYSTEM_ROOT, ".cleanup.lock"), "utf8").catch(() => "");
      if (lock.includes(`"token":"${token}"`)) {
        if (await recheck()) await fs.writeFile(join(gate, "approved"), "", { flag: "wx" });
        else await fs.rmdir(gate);
        break;
      }
      await delay(100);
    }
    return await completion;
  } finally {
    await fs.rm(gate, { recursive: true, force: true });
  }
}
