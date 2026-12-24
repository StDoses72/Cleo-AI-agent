/// <reference types="vite/client" />

interface Window {
  cleoWindow?: {
    checkTimeline?: boolean;
    timelineDebug?: boolean;
    language?: "zh-CN" | "en";
    /** The theme the desktop saved, when one was chosen. */
    theme?: "dark" | "light";
    onLanguageChanged?(listener: (language: "zh-CN" | "en") => void): () => void;
    platform?: string;
    setTheme(theme: "dark" | "light"): void;
    /** Unread-reply count for the app icon; `overlay` is a PNG data URL used where the OS has no native badge. */
    setBadge?(count: number, overlay: string | null): void;
  };
  cleoDesktop?: {
    getUiLanguage?(): Promise<"zh-CN" | "en">;
    setup?(action: "startup" | "status" | "scan" | "install" | "dismiss", params?: Record<string, unknown>): Promise<import("./components/DependencySetup").SetupState>;
    computer?(action: "state" | "viewport" | "elements" | "browser" | "authorize" | "site" | "removeSite" | "userTabs" | "userTarget" | "userBrowser" | "takeover" | "handback" | "stop" | "shortcut" | "preview", params?: Record<string, unknown>): Promise<import("./computer-types").ComputerState>;
    onComputerState?(listener: (state: import("./computer-types").ComputerState) => void): () => void;
    files?<T = unknown>(op: "list" | "read" | "locate", params: Record<string, unknown>): Promise<T>;
    git?<T = unknown>(op: import("./types").SourceControlOp, params: Record<string, unknown>): Promise<T>;
    request<T = unknown>(method: string, params?: Record<string, unknown>, streamId?: string | null): Promise<T>;
    /** Where this launch is (#183); "input-ready" records that the workspace can be used, "retry"
     * restarts a backend that has not loaded the workspace. */
    startup?(action?: "state" | "input-ready" | "retry"): Promise<{
      stage: "runtime" | "backend" | "workspace" | "interface" | "ready"; stageMs: number;
      elapsedMs: number; attempts: number; marks: Record<string, number>;
    }>;
    onStreamEvent(listener: (payload: { streamId: string; event: unknown }) => void): () => void;
    pickAttachments(): Promise<import("./types").Attachment[]>;
    prepareAttachments(files: File[]): Promise<import("./types").Attachment[]>;
    pickWorkspace(): Promise<string | null>;
    copyText(value: string): Promise<void>;
    revealPath(value: string): Promise<void>;
    openLocalPath(href: string, workspacePath: string): Promise<void>;
    showLinkMenu(href: string, workspacePath: string): Promise<void>;
    confirmHealthy(): Promise<void>;
    /** Opens the desktop's version and recovery chooser; a selection restarts Cleo. */
    openRecovery?(): Promise<unknown>;
    getUpdateState(): Promise<import("./types").UpdateState>;
    checkForUpdates(tag?: string): Promise<import("./types").UpdateState>;
    downloadUpdate(): Promise<import("./types").UpdateState>;
    installUpdate(): Promise<boolean>;
    storageInventory?(): Promise<import("./types").StorageInventory>;
    reclaimStorage?(copies?: { id: string; instance: string }[]): Promise<import("./types").StorageReclaimResult>;
    reclaimStorageEntry?(id: string, instance?: string | null): Promise<import("./types").StorageReclaimResult>;
    onUpdateState(listener: (state: import("./types").UpdateState) => void): () => void;
  };
}
