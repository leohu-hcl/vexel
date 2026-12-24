import { create } from "zustand";
import {
  hostApi,
  type AppUpdateInfo,
  type AppUpdateProgressEvent,
  type DownloadedUpdateResult,
} from "./hostApi";
import { formatHostError, i18nEngine } from "./i18nStore";

const SKIPPED_VERSION_KEY = "vexel.ui.skippedUpdateVersion";
const INCLUDE_PRERELEASE_KEY = "vexel.ui.includePrerelease";
const INCLUDE_PLUGIN_PRERELEASE_KEY = "vexel.marketplace.includePrerelease";
const AUTO_CHECK_UPDATES_KEY = "vexel.ui.autoCheckUpdates";
const LAST_CHECKED_AT_KEY = "vexel.ui.updateLastCheckedAt";

function readString(key: string, fallback = ""): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeString(key: string, value: string | null): void {
  try {
    if (value) {
      localStorage.setItem(key, value);
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // ignore storage errors
  }
}

interface UpdateState {
  currentVersion: string;
  checking: boolean;
  updateInfo: AppUpdateInfo | null;
  checkError: string | null;
  modalOpen: boolean;
  skippedVersion: string | null;
  includePrerelease: boolean;
  includePluginPrerelease: boolean;
  autoCheckUpdates: boolean;
  lastCheckedAt: string | null;

  downloading: boolean;
  progress: AppUpdateProgressEvent | null;
  downloadedFile: DownloadedUpdateResult | null;
  downloadError: string | null;

  initVersion: () => Promise<void>;
  setModalOpen: (open: boolean) => void;
  setIncludePrerelease: (enabled: boolean) => void;
  setIncludePluginPrerelease: (enabled: boolean) => void;
  setAutoCheckUpdates: (enabled: boolean) => void;
  checkForUpdates: (opts?: { silent?: boolean; openModal?: boolean }) => Promise<AppUpdateInfo | null>;
  skipVersion: (version: string) => void;
  clearSkippedVersion: () => void;
  startDownload: () => Promise<DownloadedUpdateResult | null>;
  installDownloaded: () => Promise<void>;
}

let activeDownloadId: string | null = null;
let progressSubscription: { dispose: () => void } | null = null;

export const useUpdateStore = create<UpdateState>((set, get) => ({
  currentVersion: "",
  checking: false,
  updateInfo: null,
  checkError: null,
  modalOpen: false,
  skippedVersion: readString(SKIPPED_VERSION_KEY) || null,
  includePrerelease: readString(INCLUDE_PRERELEASE_KEY) === "1",
  includePluginPrerelease: (() => {
    const raw = readString(INCLUDE_PLUGIN_PRERELEASE_KEY);
    if (raw === "1") return true;
    if (raw === "0") return false;
    return readString(INCLUDE_PRERELEASE_KEY) === "1";
  })(),
  autoCheckUpdates: readString(AUTO_CHECK_UPDATES_KEY, "1") !== "0",
  lastCheckedAt: readString(LAST_CHECKED_AT_KEY) || null,

  downloading: false,
  progress: null,
  downloadedFile: null,
  downloadError: null,

  initVersion: async () => {
    try {
      const version = await hostApi.getAppVersion();
      set({ currentVersion: version });
    } catch {
      // ignore in non-tauri preview
    }
  },

  setModalOpen: (open) => set({ modalOpen: open }),

  setIncludePrerelease: (enabled) => {
    writeString(INCLUDE_PRERELEASE_KEY, enabled ? "1" : "0");
    set({ includePrerelease: enabled });
  },

  setIncludePluginPrerelease: (enabled) => {
    writeString(INCLUDE_PLUGIN_PRERELEASE_KEY, enabled ? "1" : "0");
    set({ includePluginPrerelease: enabled });
  },

  setAutoCheckUpdates: (enabled) => {
    writeString(AUTO_CHECK_UPDATES_KEY, enabled ? "1" : "0");
    set({ autoCheckUpdates: enabled });
  },

  checkForUpdates: async (opts) => {
    const silent = opts?.silent ?? false;
    const openModal = opts?.openModal ?? !silent;

    if (openModal) {
      set({ modalOpen: true });
    }
    if (get().checking) {
      return get().updateInfo;
    }

    set({ checking: true, checkError: null });
    try {
      const info = await hostApi.checkAppUpdate(get().includePrerelease);
      const checkedAt = new Date().toISOString();
      writeString(LAST_CHECKED_AT_KEY, checkedAt);

      const prevTag = get().updateInfo?.tagName;
      const changedTag = Boolean(prevTag && prevTag !== info.tagName);

      set({
        checking: false,
        currentVersion: info.currentVersion || get().currentVersion,
        updateInfo: info,
        lastCheckedAt: checkedAt,
        checkError: null,
        ...(changedTag ? { downloadedFile: null, progress: null, downloadError: null } : {}),
      });
      return info;
    } catch (err) {
      const msg = formatHostError(err);
      set({
        checking: false,
        checkError: silent ? null : msg,
      });
      return null;
    }
  },

  skipVersion: (version) => {
    const clean = version.trim();
    writeString(SKIPPED_VERSION_KEY, clean || null);
    set({
      skippedVersion: clean || null,
      modalOpen: false,
    });
  },

  clearSkippedVersion: () => {
    writeString(SKIPPED_VERSION_KEY, null);
    set({ skippedVersion: null });
  },

  startDownload: async () => {
    const { updateInfo, downloading } = get();
    if (downloading || !updateInfo?.assetUrl || !updateInfo.assetName) {
      return null;
    }

    const downloadId = `upd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeDownloadId = downloadId;
    progressSubscription?.dispose();
    progressSubscription = hostApi.onEvent<AppUpdateProgressEvent>(
      "vexel:app-update-progress",
      (ev) => {
        if (ev.downloadId !== activeDownloadId) return;
        set({ progress: ev });
      },
    );

    set({
      downloading: true,
      downloadError: null,
      downloadedFile: null,
      progress: {
        downloadId,
        phase: "downloading",
        downloadedBytes: 0,
        totalBytes: updateInfo.assetSize || 0,
        percent: 0,
        bytesPerSec: 0,
        message: i18nEngine.tHost("updater.preparing", { fileName: updateInfo.assetName }),
        messageKey: "updater.preparing",
        messageParams: { fileName: updateInfo.assetName },
      },
    });

    try {
      const res = await hostApi.downloadAppUpdate(
        updateInfo.assetUrl,
        updateInfo.assetName,
        updateInfo.expectedSha256 ?? null,
        downloadId,
      );
      set({
        downloading: false,
        downloadedFile: res,
        downloadError: null,
      });
      return res;
    } catch (err) {
      const msg = formatHostError(err);
      set({
        downloading: false,
        downloadError: msg,
      });
      return null;
    } finally {
      progressSubscription?.dispose();
      progressSubscription = null;
      activeDownloadId = null;
    }
  },

  installDownloaded: async () => {
    const file = get().downloadedFile;
    if (!file) return;
    await hostApi.launchUpdateInstaller(file.filePath, true);
  },
}));
