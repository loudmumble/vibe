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

  config: MediaComfyConfig | null;
  colabNotebookUrl: string;
  health: MediaComfyHealth | null;
  ffmpeg: { ffmpeg: boolean; ffprobe: boolean; ffmpegVersion?: string } | null;
  inventory: MediaComfyInventory | null;
  localProcess: MediaLocalProcessStatus | null;
  gallery: MediaGalleryItemInfo[];
  galleryOutputDir: string;
  activeJob: MediaProgressEvent | null;
  loading: boolean;
  error: string | null;

  setActiveSubTab: (tab: MediaSubTab) => void;
  setImageMode: (mode: ImageStudioMode) => void;
  setVideoMode: (mode: VideoStudioMode) => void;
  setSelectedSourceImage: (filePath: string) => void;
  setSelectedSourceVideo: (filePath: string) => void;
  applyRemix: (prompt: string, negativePrompt?: string, seed?: string) => void;
  setActiveJob: (ev: MediaProgressEvent | null) => void;
  sendToImageStudio: (filePath: string, mode: ImageStudioMode) => void;
  sendToVideoStudio: (filePath: string, mode: VideoStudioMode) => void;
  refreshAll: (workspaceRoot?: string) => Promise<void>;
  refreshGallery: (workspaceRoot?: string) => Promise<void>;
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

  config: null,
  colabNotebookUrl: 'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-comfyui-server.ipynb',
  health: null,
  ffmpeg: null,
  inventory: null,
  localProcess: null,
  gallery: [],
  galleryOutputDir: '.vibe/media',
  activeJob: null,
  loading: false,
  error: null,

  setActiveSubTab: (activeSubTab) => set({ activeSubTab }),
  setImageMode: (imageMode) => set({ imageMode }),
  setVideoMode: (videoMode) => set({ videoMode }),
  setSelectedSourceImage: (selectedSourceImage) => set({ selectedSourceImage }),
  setSelectedSourceVideo: (selectedSourceVideo) => set({ selectedSourceVideo }),
  applyRemix: (remixPrompt, remixNegativePrompt, remixSeed) =>
    set((s) => ({
      activeSubTab: 'image',
      imageMode: 'txt2img',
      remixPrompt,
      remixNegativePrompt: remixNegativePrompt ?? s.remixNegativePrompt,
      remixSeed: remixSeed ?? s.remixSeed,
    })),
  setActiveJob: (activeJob) =>
    set((s) => {
      if (!activeJob) return { activeJob: null };
      // Preserve last preview image across progress ticks when a tick omits previewDataUrl
      const previewDataUrl = activeJob.previewDataUrl ?? s.activeJob?.previewDataUrl;
      return { activeJob: { ...s.activeJob, ...activeJob, previewDataUrl } };
    }),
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

  refreshAll: async (workspaceRoot) => {
    set({ loading: true, error: null });
    try {
      const [cfgRes, healthRes] = await Promise.all([
        window.electronAPI.mediaGetConfig(),
        window.electronAPI.mediaHealth(),
      ]);
      const patch: Partial<MediaStoreState> = {};
      if (cfgRes.success && cfgRes.config) {
        patch.config = cfgRes.config;
        if (cfgRes.colabNotebookUrl) patch.colabNotebookUrl = cfgRes.colabNotebookUrl;
        if (cfgRes.localProcess) patch.localProcess = cfgRes.localProcess;
      }
      if (healthRes.success) {
        if (healthRes.health) patch.health = healthRes.health;
        if (healthRes.ffmpeg) patch.ffmpeg = healthRes.ffmpeg;
        if (healthRes.localProcess) patch.localProcess = healthRes.localProcess;
      }
      set(patch);

      if (healthRes.health?.online) {
        const invRes = await window.electronAPI.mediaInventory();
        if (invRes.success && invRes.inventory) {
          set({ inventory: invRes.inventory });
        }
      }
      if (workspaceRoot) {
        await get().refreshGallery(workspaceRoot);
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ loading: false });
    }
  },

  refreshGallery: async (workspaceRoot) => {
    if (!workspaceRoot) return;
    try {
      const res = await window.electronAPI.mediaListGallery(workspaceRoot);
      if (res.success && Array.isArray(res.items)) {
        set({
          gallery: res.items,
          ...(res.outputDir ? { galleryOutputDir: res.outputDir } : {}),
        });
      }
    } catch {
      // ignore transient gallery refresh error
    }
  },
}));
