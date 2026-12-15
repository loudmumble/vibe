import { create } from 'zustand';
import type {
  MediaComfyConfig,
  MediaComfyHealth,
  MediaComfyInventory,
  MediaGalleryItemInfo,
  MediaLocalProcessStatus,
  MediaProgressEvent,
} from '../types/electron';

export type MediaSubTab = 'image' | 'video' | 'workflows' | 'gallery';
export type ImageStudioMode = 'txt2img' | 'img2img' | 'inpaint' | 'upscale' | 'rembg' | 'basic';
export type VideoStudioMode = 'txt2vid' | 'img2vid' | 'edit';

interface MediaStoreState {
  activeSubTab: MediaSubTab;
  imageMode: ImageStudioMode;
  videoMode: VideoStudioMode;
  selectedSourceImage: string;
  selectedSourceVideo: string;
  remixPrompt: string;
  remixNegativePrompt: string;
  remixSeed: string;
  remixNonce: number;

  /** Shared ComfyUI visual graph editor state synced between MediaPanel & ComfyUI Graph tab. */
  visualGraphMode: 'live' | 'canvas';
  customWorkflowJson: string;
  customWorkflowOverrides: Record<string, string | number | boolean>;
  customWorkflowRevision: number;

  config: MediaComfyConfig | null;
  colabNotebookUrl: string;
  health: MediaComfyHealth | null;
  ffmpeg: { ffmpeg: boolean; ffprobe: boolean; ffmpegVersion?: string } | null;
  inventory: MediaComfyInventory | null;
  localProcess: MediaLocalProcessStatus | null;
  gallery: MediaGalleryItemInfo[];
  galleryWorkspaceRoot: string | null;
  galleryOutputDir: string;
  activeJob: MediaProgressEvent | null;
  loading: boolean;
  error: string | null;

  setActiveSubTab: (tab: MediaSubTab) => void;
  setImageMode: (mode: ImageStudioMode) => void;
  setVideoMode: (mode: VideoStudioMode) => void;
  setSelectedSourceImage: (filePath: string) => void;
  setSelectedSourceVideo: (filePath: string) => void;
  setVisualGraphMode: (mode: 'live' | 'canvas') => void;
  setCustomWorkflowDraft: (json: string, overrides?: Record<string, string | number | boolean>) => number;
  setCustomWorkflowOverridesForRevision: (
    expectedRevision: number,
    overrides: Record<string, string | number | boolean>,
  ) => boolean;
  setCustomWorkflowOverride: (
    compoundKey: string,
    value: string | number | boolean,
    expectedRevision?: number,
  ) => void;
  applyRemix: (prompt: string, negativePrompt?: string, seed?: string) => void;
  setActiveJob: (ev: MediaProgressEvent | null) => void;
  setLocalProcess: (status: MediaLocalProcessStatus | null) => void;
  sendToImageStudio: (filePath: string, mode: ImageStudioMode) => void;
  sendToVideoStudio: (filePath: string, mode: VideoStudioMode) => void;
  refreshAll: (workspaceRoot?: string) => Promise<void>;
  pollHealth: () => Promise<{
    online: boolean;
    health: MediaComfyHealth | null;
    localProcess: MediaLocalProcessStatus | null;
  }>;
  refreshGallery: (workspaceRoot?: string) => Promise<void>;
}

let galleryRequestSeq = 0;
let activeGalleryWorkspace: string | null = null;
let lastComfyConnectionKey: string | null = null;

function computeComfyConnectionKey(cfg: MediaComfyConfig | null | undefined): string | null {
  if (!cfg) return null;
  return `${cfg.baseUrl.trim()}|${cfg.authScheme}|${cfg.hasApiKey ? '1' : '0'}`;
}

export function getLatestComfyLogLine(proc: MediaLocalProcessStatus | null | undefined): string | null {
  if (!proc?.logs?.length) return null;
  for (let i = proc.logs.length - 1; i >= 0; i--) {
    const line = proc.logs[i]?.trim();
    if (line) return line;
  }
  return null;
}

export function formatLocalComfyExitReason(proc: MediaLocalProcessStatus | null | undefined): string {
  const code = proc?.lastExitCode;
  const logs = proc?.logs ?? [];
  const meaningful = logs.filter(
    (l) =>
      l.trim().length > 0 &&
      !l.startsWith('[vibe] Checking PyTorch') &&
      !l.startsWith('[vibe] Starting local ComfyUI') &&
      !l.startsWith('[vibe] ComfyUI exited'),
  );
  const tail = (meaningful.length > 0 ? meaningful : logs)
    .slice(-2)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' | ');
  const codePart = code !== undefined && code !== null ? ` (code ${code})` : '';
  return `Local ComfyUI exited before coming online${codePart}${tail ? `: ${tail.slice(0, 260)}` : ''}`;
}

export const useMediaStore = create<MediaStoreState>((set, get) => ({
  activeSubTab: 'image',
  imageMode: 'txt2img',
  videoMode: 'txt2vid',
  selectedSourceImage: '',
  selectedSourceVideo: '',
  remixPrompt: '',
  remixNegativePrompt: '',
  remixSeed: '',
  remixNonce: 0,
  visualGraphMode: 'live',
  customWorkflowJson: '',
  customWorkflowOverrides: {},
  customWorkflowRevision: 0,

  config: null,
  colabNotebookUrl: 'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-comfyui-server.ipynb',
  health: null,
  ffmpeg: null,
  inventory: null,
  localProcess: null,
  gallery: [],
  galleryWorkspaceRoot: null,
  galleryOutputDir: '.vibe/media',
  activeJob: null,
  loading: false,
  error: null,

  setActiveSubTab: (activeSubTab) => set({ activeSubTab }),
  setImageMode: (imageMode) => set({ imageMode }),
  setVideoMode: (videoMode) => set({ videoMode }),
  setSelectedSourceImage: (selectedSourceImage) => set({ selectedSourceImage }),
  setSelectedSourceVideo: (selectedSourceVideo) => set({ selectedSourceVideo }),
  setVisualGraphMode: (visualGraphMode) => set({ visualGraphMode }),
  setCustomWorkflowDraft: (customWorkflowJson, customWorkflowOverrides = {}) => {
    const nextRevision = get().customWorkflowRevision + 1;
    set({ customWorkflowJson, customWorkflowOverrides, customWorkflowRevision: nextRevision });
    return nextRevision;
  },
  setCustomWorkflowOverridesForRevision: (expectedRevision, overrides) => {
    if (get().customWorkflowRevision !== expectedRevision) return false;
    set({ customWorkflowOverrides: overrides });
    return true;
  },
  setCustomWorkflowOverride: (compoundKey, value, expectedRevision) =>
    set((s) => {
      if (expectedRevision !== undefined && s.customWorkflowRevision !== expectedRevision) {
        return s;
      }
      return {
        customWorkflowOverrides: { ...s.customWorkflowOverrides, [compoundKey]: value },
      };
    }),
  applyRemix: (remixPrompt, remixNegativePrompt = '', remixSeed = '') =>
    set((s) => ({
      activeSubTab: 'image',
      imageMode: 'txt2img',
      remixPrompt,
      remixNegativePrompt,
      remixSeed,
      remixNonce: s.remixNonce + 1,
    })),
  setActiveJob: (activeJob) =>
    set((s) => {
      if (!activeJob) return { activeJob: null };
      // Carry forward fields (including previewDataUrl) only for the same jobId
      if (s.activeJob && s.activeJob.jobId === activeJob.jobId) {
        const previewDataUrl = activeJob.previewDataUrl ?? s.activeJob.previewDataUrl;
        return { activeJob: { ...s.activeJob, ...activeJob, previewDataUrl } };
      }
      return { activeJob: { ...activeJob } };
    }),
  setLocalProcess: (localProcess) => set({ localProcess }),
  sendToImageStudio: (filePath, mode) =>
    set({
      activeSubTab: 'image',
      imageMode: mode,
      selectedSourceImage: filePath,
    }),
  sendToVideoStudio: (filePath, mode) =>
    set(
      mode === 'img2vid'
        ? { activeSubTab: 'video', videoMode: 'img2vid', selectedSourceImage: filePath }
        : { activeSubTab: 'video', videoMode: 'edit', selectedSourceVideo: filePath },
    ),

  pollHealth: async () => {
    try {
      const prevOnline = Boolean(get().health?.online);
      const healthRes = await window.electronAPI.mediaHealth();
      if (!healthRes.success) {
        return {
          online: Boolean(get().health?.online),
          health: get().health,
          localProcess: get().localProcess,
        };
      }
      const patch: Partial<MediaStoreState> = {};
      if (healthRes.health) patch.health = healthRes.health;
      if (healthRes.ffmpeg) patch.ffmpeg = healthRes.ffmpeg;
      if (healthRes.localProcess) patch.localProcess = healthRes.localProcess;
      set(patch);

      const nowOnline = Boolean(healthRes.health?.online);
      if (nowOnline && (!prevOnline || !get().inventory)) {
        const expectedConnKey = lastComfyConnectionKey;
        const invRes = await window.electronAPI.mediaInventory();
        if (expectedConnKey !== null && lastComfyConnectionKey !== expectedConnKey) {
          // Server changed while inventory request was in flight
        } else if (invRes.success && invRes.inventory) {
          set({ inventory: invRes.inventory });
        }
      }
      return {
        online: nowOnline,
        health: healthRes.health ?? get().health,
        localProcess: healthRes.localProcess ?? get().localProcess,
      };
    } catch {
      return {
        online: Boolean(get().health?.online),
        health: get().health,
        localProcess: get().localProcess,
      };
    }
  },

  refreshAll: async (workspaceRoot) => {
    set({ loading: true, error: null });
    try {
      const [cfgRes, healthRes] = await Promise.all([
        window.electronAPI.mediaGetConfig(),
        window.electronAPI.mediaHealth(),
      ]);
      const patch: Partial<MediaStoreState> = {};
      let nextConnectionKey = lastComfyConnectionKey;
      if (cfgRes.success && cfgRes.config) {
        patch.config = cfgRes.config;
        nextConnectionKey = computeComfyConnectionKey(cfgRes.config);
        if (cfgRes.colabNotebookUrl) patch.colabNotebookUrl = cfgRes.colabNotebookUrl;
        if (cfgRes.localProcess) patch.localProcess = cfgRes.localProcess;
      }
      if (healthRes.success) {
        if (healthRes.health) patch.health = healthRes.health;
        if (healthRes.ffmpeg) patch.ffmpeg = healthRes.ffmpeg;
        if (healthRes.localProcess) patch.localProcess = healthRes.localProcess;
      }
      const connectionChanged =
        nextConnectionKey !== null &&
        lastComfyConnectionKey !== null &&
        nextConnectionKey !== lastComfyConnectionKey;
      if (nextConnectionKey !== null) {
        lastComfyConnectionKey = nextConnectionKey;
      }
      if (connectionChanged) {
        // Clear stale model inventory immediately whenever the ComfyUI server changes
        patch.inventory = null;
      }
      set(patch);

      if (healthRes.health?.online) {
        const expectedConnKey = nextConnectionKey;
        const invRes = await window.electronAPI.mediaInventory();
        if (expectedConnKey !== null && lastComfyConnectionKey !== expectedConnKey) {
          // Server changed while inventory request was in flight; discard stale response
        } else if (invRes.success && invRes.inventory) {
          set({ inventory: invRes.inventory });
        } else if (connectionChanged) {
          set({ inventory: null });
        }
      }
      if (workspaceRoot) {
        await get().refreshGallery(workspaceRoot);
      } else {
        activeGalleryWorkspace = null;
        galleryRequestSeq += 1;
        set({ gallery: [], galleryWorkspaceRoot: null });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loading: false });
    }
  },

  refreshGallery: async (workspaceRoot) => {
    if (!workspaceRoot) {
      activeGalleryWorkspace = null;
      galleryRequestSeq += 1;
      set({ gallery: [], galleryWorkspaceRoot: null });
      return;
    }
    const workspaceChanged = activeGalleryWorkspace !== workspaceRoot;
    activeGalleryWorkspace = workspaceRoot;
    const seq = ++galleryRequestSeq;
    if (workspaceChanged) {
      // Clear prior project's gallery immediately so stale items cannot render under the new workspace
      set({ gallery: [], galleryWorkspaceRoot: workspaceRoot });
    }
    try {
      const res = await window.electronAPI.mediaListGallery(workspaceRoot);
      if (activeGalleryWorkspace !== workspaceRoot || seq !== galleryRequestSeq) {
        return;
      }
      if (res.success && Array.isArray(res.items)) {
        set({
          gallery: res.items,
          galleryWorkspaceRoot: workspaceRoot,
          ...(res.outputDir ? { galleryOutputDir: res.outputDir } : {}),
        });
      }
    } catch {
      // ignore transient gallery refresh error
    }
  },
}));
