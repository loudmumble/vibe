import React, { useCallback, useEffect, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ScrollView,
  Image,
  Linking,
  StyleSheet,
  ActivityIndicator,
} from 'react-native';
import { vibeApi, type RemoteMediaGalleryItem } from '../../services/vibeApi';
import { colors } from '../../theme/colors';

const COMFY_COLAB_URL =
  'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-comfyui-server.ipynb';

type MobileMediaTab = 'image' | 'video' | 'gallery' | 'setup';

/**
 * MediaStudioPanel — Mobile companion for Desktop Vibe's ComfyUI Media Studio & FFmpeg editor.
 * Generates images/videos on Desktop's local, LAN, or Colab ComfyUI backend, previews outputs,
 * and lets users paste a Colab ComfyUI connect string right from their phone.
 */
export function MediaStudioPanel() {
  const [tab, setTab] = useState<MobileMediaTab>('image');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [workspaceRoot, setWorkspaceRoot] = useState('');

  const [online, setOnline] = useState(false);
  const [gpuName, setGpuName] = useState('');
  const [checkpoints, setCheckpoints] = useState<string[]>([]);
  const [selectedCheckpoint, setSelectedCheckpoint] = useState('');
  const [gallery, setGallery] = useState<RemoteMediaGalleryItem[]>([]);
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const [previewName, setPreviewName] = useState('');

  // Prompt state
  const [prompt, setPrompt] = useState('');
  const [negPrompt, setNegPrompt] = useState('blurry, low quality, distorted');
  const [vidFrames, setVidFrames] = useState('49');
  const [colabInput, setColabInput] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    const [stRes, healthRes] = await Promise.all([
      vibeApi.getOrchestratorState(),
      vibeApi.mediaHealth(),
    ]);
    const cwd = (stRes.result?.state?.cwd as string | undefined) || '';
    if (cwd) setWorkspaceRoot(cwd);

    if (healthRes.success && healthRes.result?.health) {
      const h = healthRes.result.health;
      setOnline(Boolean(h.online));
      setGpuName(h.gpuName || '');
      if (h.online) {
        const inv = await vibeApi.mediaInventory();
        const ckpts = inv.result?.inventory?.checkpoints ?? [];
        setCheckpoints(ckpts);
        setSelectedCheckpoint((prev) => (prev && ckpts.includes(prev) ? prev : (ckpts[0] ?? '')));
      } else {
        setCheckpoints([]);
        setSelectedCheckpoint('');
      }
    }
    if (cwd) {
      const gal = await vibeApi.mediaListGallery(cwd);
      if (gal.success && Array.isArray(gal.result?.items)) {
        setGallery(gal.result.items);
      }
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleGenerateImage = async () => {
    if (!prompt.trim() || !workspaceRoot) {
      setStatusMsg('Enter a prompt and connect to an open Desktop workspace.');
      return;
    }
    setBusy(true);
    setStatusMsg('Generating image on ComfyUI…');
    const res = await vibeApi.mediaRunBuiltin({
      kind: 'image-txt2img',
      workspaceRoot,
      imageParams: {
        prompt: prompt.trim(),
        negativePrompt: negPrompt.trim(),
        checkpoint: selectedCheckpoint || checkpoints[0] || '',
        width: 1024,
        height: 1024,
        steps: 24,
      },
    });
    setBusy(false);
    if (!res.success || res.result?.success === false) {
      setStatusMsg(res.result?.error || res.error || 'Image generation failed');
      return;
    }
    const first = res.result?.outputs?.[0];
    setStatusMsg(first ? `Saved → ${first.relativePath}` : 'Image generated.');
    await load();
    if (first) {
      const asset = await vibeApi.mediaReadAsset(first.filePath, workspaceRoot);
      if (asset.success && asset.result?.dataUrl) {
        setPreviewUri(asset.result.dataUrl);
        setPreviewName(first.filename);
      }
    }
  };

  const handleGenerateVideo = async () => {
    if (!prompt.trim() || !workspaceRoot) {
      setStatusMsg('Enter a prompt and connect to an open Desktop workspace.');
      return;
    }
    setBusy(true);
    setStatusMsg('Rendering video on ComfyUI…');
    const res = await vibeApi.mediaRunBuiltin({
      kind: 'video-txt2vid',
      workspaceRoot,
      videoParams: {
        prompt: prompt.trim(),
        negativePrompt: negPrompt.trim(),
        checkpoint: selectedCheckpoint || checkpoints[0] || '',
        frames: Number(vidFrames) || 49,
        fps: 24,
      },
    });
    setBusy(false);
    if (!res.success || res.result?.success === false) {
      setStatusMsg(res.result?.error || res.error || 'Video generation failed');
      return;
    }
    const first = res.result?.outputs?.[0];
    setStatusMsg(first ? `Video saved → ${first.relativePath}` : 'Video generated.');
    await load();
  };

  const handleApplyColab = async () => {
    if (!colabInput.trim()) return;
    setBusy(true);
    const res = await vibeApi.mediaApplyColabConnect(colabInput.trim());
    setBusy(false);
    if (!res.success || res.result?.success === false) {
      setStatusMsg(res.result?.error || res.error || 'Invalid Colab connect string');
      return;
    }
    setColabInput('');
    setStatusMsg(`Colab ComfyUI connected${res.result?.preset ? ` (${res.result.preset})` : ''}.`);
    await load();
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View>
          <Text style={styles.title}>🎬 Media Studio</Text>
          <Text style={[styles.badge, { color: online ? colors.green : colors.red }]}>
            {online ? `● ComfyUI Online${gpuName ? ` · ${gpuName}` : ''}` : '○ ComfyUI Offline'}
          </Text>
        </View>
        <View style={styles.headerActions}>
          {loading && <ActivityIndicator size="small" color={colors.mauve} />}
          {online && (
            <TouchableOpacity
              onPress={async () => {
                const res = await vibeApi.mediaFreeVram();
                if (!res.success || res.result?.success === false) {
                  setStatusMsg(res.result?.error || res.error || 'Failed to free ComfyUI VRAM.');
                } else {
                  setStatusMsg('Freed ComfyUI VRAM.');
                }
              }}
            >
              <Text style={styles.linkYellow}>Free VRAM</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity onPress={() => void load()}>
            <Text style={styles.linkBlue}>↻</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.tabRow}>
        {(['image', 'video', 'gallery', 'setup'] as MobileMediaTab[]).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tabBtn, tab === t && styles.tabBtnActive]}
            onPress={() => setTab(t)}
          >
            <Text style={[styles.tabText, tab === t && styles.tabTextActive]}>
              {t === 'image' ? 'Image' : t === 'video' ? 'Video' : t === 'gallery' ? `Gallery (${gallery.length})` : 'Colab / Setup'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {statusMsg ? <Text style={styles.status}>{statusMsg}</Text> : null}

      <ScrollView style={styles.body} contentContainerStyle={{ gap: 10, paddingBottom: 24 }}>
        {(tab === 'image' || tab === 'video') && (
          <>
            <Text style={styles.label}>Prompt</Text>
            <TextInput
              style={[styles.input, { minHeight: 74, textAlignVertical: 'top' }]}
              multiline
              value={prompt}
              onChangeText={setPrompt}
              placeholder={tab === 'image' ? 'Describe image to generate…' : 'Describe video scene and motion…'}
              placeholderTextColor={colors.overlay0}
            />

            <Text style={styles.label}>Negative Prompt</Text>
            <TextInput
              style={styles.input}
              value={negPrompt}
              onChangeText={setNegPrompt}
              placeholderTextColor={colors.overlay0}
            />

            {checkpoints.length > 0 && (
              <>
                <Text style={styles.label}>Checkpoint</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6 }}>
                  {checkpoints.map((c) => (
                    <TouchableOpacity
                      key={c}
                      style={[styles.chip, selectedCheckpoint === c && styles.chipActive]}
                      onPress={() => setSelectedCheckpoint(c)}
                    >
                      <Text style={styles.chipText} numberOfLines={1}>{c}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
              </>
            )}

            {tab === 'video' && (
              <>
                <Text style={styles.label}>Frames</Text>
                <TextInput
                  style={styles.input}
                  keyboardType="numeric"
                  value={vidFrames}
                  onChangeText={setVidFrames}
                />
              </>
            )}

            <View style={{ flexDirection: 'row', gap: 8 }}>
              <TouchableOpacity
                style={[styles.primaryBtn, busy && styles.disabled]}
                disabled={busy}
                onPress={tab === 'image' ? handleGenerateImage : handleGenerateVideo}
              >
                <Text style={styles.primaryBtnText}>
                  {busy ? 'Rendering…' : tab === 'image' ? '✨ Generate Image' : '🎬 Generate Video'}
                </Text>
              </TouchableOpacity>
              {busy && (
                <TouchableOpacity style={styles.stopBtn} onPress={() => void vibeApi.mediaCancelJob()}>
                  <Text style={styles.stopBtnText}>Stop</Text>
                </TouchableOpacity>
              )}
            </View>

            {previewUri && (
              <View style={styles.previewBox}>
                <Text style={styles.label}>{previewName}</Text>
                <Image source={{ uri: previewUri }} style={styles.previewImg} resizeMode="contain" />
              </View>
            )}
          </>
        )}

        {tab === 'gallery' && (
          <>
            {gallery.length === 0 ? (
              <Text style={styles.muted}>No generated media in Desktop workspace yet.</Text>
            ) : (
              gallery.map((item) => (
                <View key={item.filePath} style={styles.galleryRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.galleryName} numberOfLines={1}>
                      {item.mediaType === 'video' ? '🎬 ' : '🖼️ '}
                      {item.filename}
                    </Text>
                    {item.promptPreview ? (
                      <Text style={styles.muted} numberOfLines={1}>{item.promptPreview}</Text>
                    ) : null}
                  </View>
                  {item.mediaType === 'image' && (
                    <TouchableOpacity
                      onPress={async () => {
                        const r = await vibeApi.mediaReadAsset(item.filePath, workspaceRoot);
                        if (r.success && r.result?.dataUrl) {
                          setPreviewUri(r.result.dataUrl);
                          setPreviewName(item.filename);
                          setTab('image');
                        }
                      }}
                    >
                      <Text style={styles.linkBlue}>View</Text>
                    </TouchableOpacity>
                  )}
                </View>
              ))
            )}
          </>
        )}

        {tab === 'setup' && (
          <View style={styles.setupCard}>
            <View style={styles.header}>
              <Text style={styles.label}>☁ Google Colab ComfyUI GPU</Text>
              <TouchableOpacity onPress={() => void Linking.openURL(COMFY_COLAB_URL)}>
                <Text style={styles.linkBlue}>Open Notebook ↗</Text>
              </TouchableOpacity>
            </View>
            <Text style={styles.muted}>
              Launch ComfyUI on a Colab L4/A100/H100 in your phone browser, then paste Cell 3&apos;s connect string to link Desktop Vibe.
            </Text>
            <TextInput
              style={styles.input}
              value={colabInput}
              onChangeText={setColabInput}
              placeholder="vibe-colab://connect?url=https://..."
              placeholderTextColor={colors.overlay0}
              autoCapitalize="none"
              autoCorrect={false}
              secureTextEntry
            />
            <TouchableOpacity
              style={[styles.primaryBtn, (!colabInput.trim() || busy) && styles.disabled]}
              disabled={!colabInput.trim() || busy}
              onPress={handleApplyColab}
            >
              <Text style={styles.primaryBtnText}>Connect Colab ComfyUI</Text>
            </TouchableOpacity>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.base },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 12, borderBottomWidth: 1, borderBottomColor: colors.surface0 },
  title: { color: colors.mauve, fontSize: 15, fontWeight: '700' },
  badge: { fontSize: 11, marginTop: 2 },
  headerActions: { flexDirection: 'row', gap: 12, alignItems: 'center' },
  linkBlue: { color: colors.blue, fontSize: 12, fontWeight: '700' },
  linkYellow: { color: colors.yellow, fontSize: 12, fontWeight: '700' },
  tabRow: { flexDirection: 'row', paddingHorizontal: 10, paddingTop: 8, gap: 6, borderBottomWidth: 1, borderBottomColor: colors.surface0 },
  tabBtn: { paddingVertical: 6, paddingHorizontal: 10, borderTopLeftRadius: 6, borderTopRightRadius: 6 },
  tabBtnActive: { backgroundColor: colors.surface0 },
  tabText: { color: colors.subtext0, fontSize: 12 },
  tabTextActive: { color: colors.mauve, fontWeight: '700' },
  status: { color: colors.green, fontSize: 11, paddingHorizontal: 12, paddingTop: 6 },
  body: { flex: 1, padding: 12 },
  label: { color: colors.subtext0, fontSize: 12, fontWeight: '600' },
  muted: { color: colors.overlay1, fontSize: 11 },
  input: { backgroundColor: colors.surface0, color: colors.text, borderRadius: 8, padding: 10, fontSize: 13, borderWidth: 1, borderColor: colors.surface1 },
  chip: { backgroundColor: colors.surface0, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, maxWidth: 200 },
  chipActive: { backgroundColor: colors.mauve + '33', borderWidth: 1, borderColor: colors.mauve },
  chipText: { color: colors.text, fontSize: 11 },
  primaryBtn: { flex: 1, backgroundColor: colors.mauve, paddingVertical: 11, borderRadius: 8, alignItems: 'center' },
  primaryBtnText: { color: colors.crust, fontWeight: '700', fontSize: 13 },
  stopBtn: { backgroundColor: colors.red, paddingHorizontal: 14, borderRadius: 8, justifyContent: 'center' },
  stopBtnText: { color: colors.crust, fontWeight: '700', fontSize: 12 },
  disabled: { opacity: 0.45 },
  previewBox: { marginTop: 8, gap: 6 },
  previewImg: { width: '100%', height: 240, borderRadius: 8, backgroundColor: colors.crust },
  galleryRow: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, backgroundColor: colors.mantle, borderRadius: 8 },
  galleryName: { color: colors.text, fontSize: 12, fontWeight: '600' },
  setupCard: { backgroundColor: colors.mantle, padding: 12, borderRadius: 10, gap: 8 },
});
