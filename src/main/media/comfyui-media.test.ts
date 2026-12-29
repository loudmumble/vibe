import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMFYUI_COLAB_NOTEBOOK_URL,
  DEFAULT_COMFYUI_CONFIG,
  buildComfyAuthHeaders,
  detectLocalComfyInstall,
  parseComfyColabConnectString,
  sanitizeRelativeOutputDir,
  validateComfyEndpointUrl,
} from './comfyui-config';
import { localComfyProcess } from './local-comfy-process';
import {
  applyCustomWorkflowParams,
  buildImg2ImgWorkflow,
  buildInpaintWorkflow,
  buildRembgWorkflow,
  buildTxt2ImgWorkflow,
  buildUpscaleWorkflow,
  buildVideoWorkflow,
  inspectCustomWorkflow,
  pickSplitLoaderDefaults,
  validateCustomWorkflowJson,
} from './workflow-registry';
import {
  ComfyUIClient,
  extractPngMetadata,
  isSafeComfyArtifactComponent,
} from './comfyui-client';
import {
  buildAtempoChain,
  concatVideos,
  editImageBasic,
  extractVideoFrame,
  probeMedia,
  transformVideo,
  trimVideo,
} from './ffmpeg-service';
import {
  comfyuiGenerateImageTool,
  comfyuiRunWorkflowTool,
  mediaEditVideoTool,
  mediaProbeTool,
} from '../orchestrator/tools/media-tools';
import { DESTRUCTIVE_TOOLS, resolveLlamaCppEmbeddingServer } from '../orchestrator/providers/types';
import { permissionStore } from '../orchestrator/permission-store';
import { isBlockedRpcChannel } from '../api-server';
import { clampEmbedBounds, isComfyEmbedOriginMatch } from './comfyui-embed-view';
import { localInferenceScheduler } from '../orchestrator/local-inference-scheduler';

const VALID_KEY = 'vibe_comfy_colab_secret_0123456789abcdef';

/** Build a tiny valid PNG buffer with an optional ComfyUI tEXt chunk. */
function makeMinimalPng(textChunks: Array<[string, string]> = []): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const makeChunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4); // zero CRC fine for parser unit test
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;

  const chunks = [makeChunk('IHDR', ihdr)];
  for (const [k, v] of textChunks) {
    chunks.push(makeChunk('tEXt', Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'utf8')])));
  }
  chunks.push(makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat([sig, ...chunks]);
}

describe('ComfyUI Config & SSRF Security Validation (positive & negative)', () => {
  it('POSITIVE: accepts loopback, https, Tailscale, and opt-in RFC1918 LAN endpoints', () => {
    expect(validateComfyEndpointUrl('http://127.0.0.1:8188/').ok).toBe(true);
    expect(validateComfyEndpointUrl('http://localhost:8188').ok).toBe(true);
    expect(validateComfyEndpointUrl('https://comfy-a100.trycloudflare.com').ok).toBe(true);
    expect(validateComfyEndpointUrl('http://100.88.12.34:8189').ok).toBe(true);
    expect(validateComfyEndpointUrl('http://gpu.tail123.ts.net:8188').ok).toBe(true);
    expect(validateComfyEndpointUrl('http://192.168.1.50:8188', { allowLanHttp: true }).ok).toBe(true);
  });

  it('NEGATIVE: blocks cloud metadata endpoints, embedded URL creds, non-HTTP schemes, and plaintext public hosts', () => {
    const blocked = [
      '',
      'http://169.254.169.254/latest/meta-data',
      'https://169.254.169.254',
      'https://169.254.170.2',
      'http://100.100.100.200',
      'https://100.100.100.200',
      'https://metadata.google.internal',
      'https://metadata.goog',
      'https://[fd00:ec2::254]',
      'http://public.example.com:8188',
      'http://8.8.8.8:8188',
      'https://user:secret@comfy.example.com',
      'file:///etc/passwd',
      'javascript:alert(1)',
    ];
    for (const url of blocked) {
      expect(validateComfyEndpointUrl(url, { allowLanHttp: true }).ok, `expected ${url} to be blocked`).toBe(false);
    }
    expect(validateComfyEndpointUrl('http://192.168.1.50:8188', { allowLanHttp: false }).ok).toBe(false);
  });

  it('POSITIVE & NEGATIVE: parses valid Colab ComfyUI connect strings and rejects insecure/weak ones', () => {
    const ok = parseComfyColabConnectString(
      `vibe-colab://connect?url=${encodeURIComponent('https://gpu-box.trycloudflare.com/')}&key=${VALID_KEY}&preset=SDXL-1.0-Base`,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config).toEqual({
        url: 'https://gpu-box.trycloudflare.com',
        apiKey: VALID_KEY,
        preset: 'SDXL-1.0-Base',
      });
    }

    const bad = [
      '',
      'not-a-connect-string',
      `vibe-colab://connect?url=${encodeURIComponent('http://evil.example.com')}&key=${VALID_KEY}`,
      `vibe-colab://connect?url=${encodeURIComponent('http://169.254.169.254')}&key=${VALID_KEY}`,
      `vibe-colab://connect?url=${encodeURIComponent('https://ok.trycloudflare.com')}&key=short`,
      `vibe-colab://connect?url=${encodeURIComponent('https://ok.trycloudflare.com')}&key=${encodeURIComponent('has spaces in key 123456')}`,
    ];
    for (const raw of bad) {
      expect(parseComfyColabConnectString(raw).ok, `expected ${raw} to fail`).toBe(false);
    }
  });

  it('NEGATIVE: neutralizes traversal attempts in sanitizeRelativeOutputDir', () => {
    expect(sanitizeRelativeOutputDir('../../etc')).toBe('.vibe/media');
    expect(sanitizeRelativeOutputDir('assets/../outside')).toBe('.vibe/media');
    expect(sanitizeRelativeOutputDir('assets/generated/')).toBe('assets/generated');
  });
});

describe('ComfyUI Workflow Registry & Custom workflow_api.json (positive & negative)', () => {
  it('POSITIVE: builds valid Image & Video graphs including LoRA, ControlNet, Inpaint, Upscale, RemBG, LTX & Wan', () => {
    const txt = buildTxt2ImgWorkflow({
      prompt: 'cyberpunk terminal',
      checkpoint: 'sdxl.safetensors',
      loraName: 'detail.safetensors',
      controlNetName: 'canny.safetensors',
      controlNetImageName: 'guide.png',
    });
    expect(txt['15']?.class_type).toBe('LoraLoader');
    expect(txt['18']?.class_type).toBe('ControlNetApplyAdvanced');

    const i2i = buildImg2ImgWorkflow({ prompt: 'enhance', checkpoint: 'sdxl.safetensors', inputImageName: 'src.png' });
    expect(i2i['4']?.class_type).toBe('LoadImage');

    const inp = buildInpaintWorkflow({
      prompt: 'neon sign',
      checkpoint: 'sdxl.safetensors',
      inputImageName: 'src.png',
      maskImageName: 'mask.png',
    });
    expect(inp['6']?.class_type).toBe('VAEEncodeForInpaint');

    const up = buildUpscaleWorkflow({ inputImageName: 'src.png', upscaleModel: '4x-UltraSharp.pth' });
    expect(up['3']?.class_type).toBe('ImageUpscaleWithModel');

    const rem = buildRembgWorkflow({ inputImageName: 'src.png', rembgNodeClass: 'BRIA_RMBG_Zho' });
    expect(rem['2']?.class_type).toBe('BRIA_RMBG_Zho');

    const ltx = buildVideoWorkflow({ prompt: 'drone flyover', checkpoint: 'ltx.safetensors', engine: 'ltx', hasVhsVideoCombine: true });
    expect(ltx['4']?.class_type).toBe('EmptyLTXVLatentVideo');
    expect(ltx['7']?.class_type).toBe('VHS_VideoCombine');

    const wan = buildVideoWorkflow({
      prompt: 'ocean waves',
      checkpoint: 'wan.safetensors',
      engine: 'wan',
      inputImageName: 'keyframe.png',
      hasVhsVideoCombine: false,
    });
    expect(wan['4']?.class_type).toBe('WanImageToVideo');
    expect(wan['7']?.class_type).toBe('SaveAnimatedWEBP');
  });

  it('POSITIVE & NEGATIVE: validates API workflows, rejects UI-format graphs, and applies safe overrides without clobbering links', () => {
    const uiFormat = validateCustomWorkflowJson({ nodes: [{ id: 1 }], links: [] });
    expect(uiFormat.ok).toBe(false);
    if (!uiFormat.ok) expect(uiFormat.error).toMatch(/Save \(API Format\)/i);

    expect(validateCustomWorkflowJson({}).ok).toBe(false);
    expect(validateCustomWorkflowJson([]).ok).toBe(false);

    const apiGraph = buildTxt2ImgWorkflow({ prompt: 'original', checkpoint: 'model.safetensors', seed: 42 });
    const valid = validateCustomWorkflowJson(apiGraph);
    expect(valid.ok).toBe(true);
    if (!valid.ok) return;

    const params = inspectCustomWorkflow(valid.graph);
    expect(params.some((p) => p.nodeId === '2' && p.inputKey === 'text')).toBe(true);
    expect(params.some((p) => p.nodeId === '5' && p.inputKey === 'seed')).toBe(true);

    // Attempt to clobber linked input `2.clip` (array link) should be ignored, while `2.text` is updated
    const updated = applyCustomWorkflowParams(valid.graph, {
      '2.text': 'updated prompt',
      '2.clip': 'evil_override',
    });
    expect(updated['2'].inputs.text).toBe('updated prompt');
    expect(Array.isArray(updated['2'].inputs.clip)).toBe(true);
  });
});

describe('ComfyUIClient Execution, Artifact Security & PNG Metadata', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-media-test-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('POSITIVE: runs workflow end-to-end, saves PNG inside workspace, frees VRAM, and extracts PNG ComfyUI metadata', async () => {
    const pngBytes = makeMinimalPng([
      ['prompt', JSON.stringify({ '2': { class_type: 'CLIPTextEncode', inputs: { text: 'starlight studio' } } })],
    ]);

    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        calls.push(url);
        if (url.endsWith('/prompt')) {
          return new Response(JSON.stringify({ prompt_id: 'pid-123' }), { status: 200 });
        }
        if (url.includes('/history/pid-123')) {
          return new Response(
            JSON.stringify({
              'pid-123': {
                status: { completed: true, status_str: 'success' },
                outputs: { '7': { images: [{ filename: 'vibe_img_00001.png', subfolder: '', type: 'output' }] } },
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/view?')) {
          return new Response(new Uint8Array(pngBytes), { status: 200 });
        }
        if (url.endsWith('/free')) {
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const client = new ComfyUIClient();
    const graph = buildTxt2ImgWorkflow({ prompt: 'starlight studio', checkpoint: 'sdxl.safetensors' });
    const res = await client.runWorkflow(graph, {
      workspaceRoot: tmpDir,
      configOverride: {
        baseUrl: 'http://127.0.0.1:8188',
        authScheme: 'none',
        outputDir: '.vibe/media',
        autoFreeVram: true,
        allowLanHttp: true,
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.outputs).toHaveLength(1);
    expect(res.outputs[0].relativePath).toBe('.vibe/media/vibe_img_00001.png');
    expect(fs.existsSync(res.outputs[0].filePath)).toBe(true);
    expect(calls.some((u) => u.endsWith('/free'))).toBe(true);

    const meta = extractPngMetadata(res.outputs[0].filePath);
    expect((meta.prompt?.['2'] as { inputs?: { text?: string } })?.inputs?.text).toBe('starlight studio');
  });

  it('NEGATIVE: blocks ComfyUI artifact path traversal descriptors', async () => {
    expect(isSafeComfyArtifactComponent('../etc/passwd')).toBe(false);
    expect(isSafeComfyArtifactComponent('/etc/passwd')).toBe(false);
    expect(isSafeComfyArtifactComponent('C:\\Windows\\evil.png')).toBe(false);
    expect(isSafeComfyArtifactComponent('good_image_001.png')).toBe(true);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith('/prompt')) return new Response(JSON.stringify({ prompt_id: 'pid-bad' }), { status: 200 });
        if (url.includes('/history/pid-bad')) {
          return new Response(
            JSON.stringify({
              'pid-bad': {
                status: { completed: true, status_str: 'success' },
                outputs: { '7': { images: [{ filename: '../../escaped.png', subfolder: '', type: 'output' }] } },
              },
            }),
            { status: 200 },
          );
        }
        return new Response('{}', { status: 200 });
      }),
    );

    const client = new ComfyUIClient();
    const res = await client.runWorkflow(buildTxt2ImgWorkflow({ prompt: 'x', checkpoint: 'm.safetensors' }), {
      workspaceRoot: tmpDir,
      configOverride: {
        baseUrl: 'http://127.0.0.1:8188',
        authScheme: 'none',
        outputDir: '.vibe/media',
        autoFreeVram: false,
        allowLanHttp: true,
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/unsafe ComfyUI output artifact/i);
  });
});

describe('FFmpeg Service, Orchestrator Media Tools & RPC Security (negative)', () => {
  let tmpDir: string;
  let outsideFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ffmpeg-ws-'));
    outsideFile = path.join(os.tmpdir(), `vibe-outside-${Date.now()}.mp4`);
    fs.writeFileSync(outsideFile, 'not-in-workspace');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    try { fs.unlinkSync(outsideFile); } catch { /* ignore */ }
  });

  it('NEGATIVE: FFmpeg rejects inputs/outputs outside workspace, symlink escapes, and invalid ranges', async () => {
    await expect(probeMedia(outsideFile, tmpDir)).rejects.toThrow(/outside authorized workspace/i);

    const symPath = path.join(tmpDir, 'escape.mp4');
    fs.symlinkSync(outsideFile, symPath);
    await expect(probeMedia(symPath, tmpDir)).rejects.toThrow(/outside authorized workspace/i);

    const inFile = path.join(tmpDir, 'clip.mp4');
    fs.writeFileSync(inFile, 'fake');
    await expect(trimVideo(inFile, 5, 2, path.join(tmpDir, 'out.mp4'), tmpDir)).rejects.toThrow(/startSec < endSec/i);
    await expect(extractVideoFrame(inFile, -1, path.join(tmpDir, 'frame.png'), tmpDir)).rejects.toThrow(/non-negative/i);
    await expect(concatVideos([inFile], path.join(tmpDir, 'merged.mp4'), tmpDir)).rejects.toThrow(/at least 2/i);
  });

  it('NEGATIVE: Orchestrator media tools enforce risky defaults, path jail, and Tool Runner Required fail-closed', async () => {
    expect(DESTRUCTIVE_TOOLS.has('comfyui_generate_image')).toBe(true);
    expect(DESTRUCTIVE_TOOLS.has('comfyui_generate_video')).toBe(true);
    expect(DESTRUCTIVE_TOOLS.has('comfyui_run_workflow')).toBe(true);
    expect(DESTRUCTIVE_TOOLS.has('media_edit_video')).toBe(true);

    // Block local ComfyUI process spawn over LAN RPC
    expect(isBlockedRpcChannel('media:start-local')).toBe(true);
    expect(isBlockedRpcChannel('media:stop-local')).toBe(true);

    // Fail closed when Tool Runner mode is required
    const testCtx = {
      cwd: tmpDir,
      sessionId: 's1',
      messageId: 'm1',
      agentId: 'sisyphus' as const,
      abort: new AbortController().signal,
    };
    vi.spyOn(permissionStore, 'getRunnerMode').mockReturnValue('required');
    const probeRes = await mediaProbeTool.execute({ path: 'clip.mp4' }, testCtx);
    expect(probeRes.success).toBe(false);
    expect(probeRes.output).toMatch(/Tool Runner mode is "required"/i);

    const editRes = await mediaEditVideoTool.execute(
      { operation: 'trim', inputPath: 'clip.mp4', outputPath: 'out.mp4', startSec: 0, endSec: 2 },
      testCtx,
    );
    expect(editRes.success).toBe(false);
    expect(editRes.output).toMatch(/Tool Runner mode is "required"/i);

    // Reject source image outside workspace
    vi.spyOn(ComfyUIClient.prototype, 'getInventory').mockResolvedValue({
      checkpoints: ['sdxl.safetensors'],
      unets: [],
      vaes: [],
      loras: [],
      controlnets: [],
      upscalers: [],
      samplers: ['euler'],
      schedulers: ['normal'],
      hasVhsVideoCombine: false,
      hasLtxVideo: false,
      hasWanVideo: false,
      hasAnimateDiff: false,
      rembgNodeClass: null,
    });
    const genRes = await comfyuiGenerateImageTool.execute(
      { mode: 'img2img', prompt: 'test', sourceImagePath: outsideFile },
      testCtx,
    );
    expect(genRes.success).toBe(false);
    expect(genRes.output).toMatch(/outside/i);
  });
});

describe('colab/vibe-comfyui-server.ipynb integrity & security', () => {
  const notebookPath = path.resolve(__dirname, '../../../colab/vibe-comfyui-server.ipynb');

  it('points COMFYUI_COLAB_NOTEBOOK_URL at the repository notebook and enforces auth + GPU release with zero secrets', () => {
    expect(COMFYUI_COLAB_NOTEBOOK_URL).toBe(
      'https://colab.research.google.com/github/loudmumble/vibe/blob/main/colab/vibe-comfyui-server.ipynb',
    );
    const nb = JSON.parse(fs.readFileSync(notebookPath, 'utf8')) as {
      nbformat: number;
      cells: Array<{ source: string[] }>;
    };
    expect(nb.nbformat).toBe(4);
    expect(nb.cells.length).toBeGreaterThanOrEqual(4);

    const src = nb.cells.map((c) => c.source.join('')).join('\n');
    expect(src).toContain('secrets.token_urlsafe');
    expect(src).toContain('secrets.compare_digest');
    expect(src).toContain('127.0.0.1');
    expect(src).toContain('vibe-colab://connect?');
    expect(src).toContain('runtime.unassign()');

    // Negative check: zero hardcoded tokens
    expect(src).not.toMatch(/\bsk-[A-Za-z0-9]{16,}\b/);
    expect(src).not.toMatch(/\bhf_[A-Za-z0-9]{16,}\b/);
    expect(src).not.toMatch(/\btskey-auth-[A-Za-z0-9]{10,}\b/);
    expect(src).not.toMatch(/\bghp_[A-Za-z0-9]{20,}\b/);
  });
});

describe('PR #23 & PR #22 Hardening Regressions (positive & negative)', () => {
  it('enforces default allowLanHttp=false, strict loopback, no query/fragment, and no keys over plaintext non-loopback HTTP', () => {
    expect(DEFAULT_COMFYUI_CONFIG.allowLanHttp).toBe(false);
    expect(validateComfyEndpointUrl('http://127.evil.com:8188').ok).toBe(false);
    expect(validateComfyEndpointUrl('http://127.999.0.1:8188').ok).toBe(false);
    expect(validateComfyEndpointUrl('http://127.0.0.1:8188?foo=1').ok).toBe(false);
    expect(validateComfyEndpointUrl('http://127.0.0.1:8188#frag').ok).toBe(false);
    expect(validateComfyEndpointUrl('http://192.168.1.50:8188', { allowLanHttp: true, hasApiKey: true }).ok).toBe(false);
    expect(validateComfyEndpointUrl('http://100.88.12.34:8189', { allowLanHttp: true, hasApiKey: true }).ok).toBe(false);
    expect(validateComfyEndpointUrl('https://comfy.example.com', { hasApiKey: true }).ok).toBe(true);

    // Auth headers must refuse plaintext non-loopback transport
    expect(() =>
      buildComfyAuthHeaders({
        baseUrl: 'http://192.168.1.50:8188',
        authScheme: 'bearer',
        apiKey: VALID_KEY,
        outputDir: '.vibe/media',
        autoFreeVram: true,
        allowLanHttp: true,
      }),
    ).toThrow(/unencrypted/i);
    expect(
      buildComfyAuthHeaders({
        baseUrl: 'https://comfy.example.com',
        authScheme: 'bearer',
        apiKey: VALID_KEY,
        outputDir: '.vibe/media',
        autoFreeVram: false,
        allowLanHttp: false,
      }),
    ).toEqual({ Authorization: `Bearer ${VALID_KEY}` });
  });

  it('hardens workflow-registry: LTXV strength, AnimateDiff img2vid rejection, __proto__ guard, dotted node IDs, and non-string _meta.title', () => {
    const ltxI2v = buildVideoWorkflow({
      prompt: 'camera pan',
      checkpoint: 'ltx-video.safetensors',
      engine: 'ltx',
      inputImageName: 'start.png',
    });
    expect(ltxI2v['4']?.class_type).toBe('LTXVImgToVideo');
    expect(ltxI2v['4']?.inputs.strength).toBe(1.0);

    expect(() =>
      buildVideoWorkflow({
        prompt: 'walk',
        checkpoint: 'sd15.safetensors',
        engine: 'animatediff',
        inputImageName: 'start.png',
      }),
    ).toThrow(/not supported/i);

    const protoJson = JSON.parse('{"__proto__":{"class_type":"KSampler","inputs":{}}}');
    expect(validateCustomWorkflowJson(protoJson).ok).toBe(false);

    const dottedGraph = {
      'sub.node.1': {
        class_type: 'KSampler',
        _meta: { title: 12345 as unknown as string },
        inputs: { seed: 10 },
      },
    };
    const checked = validateCustomWorkflowJson(dottedGraph);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      const params = inspectCustomWorkflow(checked.graph);
      expect(params[0]?.nodeTitle).toBe('KSampler');
      const applied = applyCustomWorkflowParams(checked.graph, { 'sub.node.1.seed': 99 });
      expect(applied['sub.node.1']?.inputs.seed).toBe(99);
    }
  });

  it('hardens FFmpeg: atempo chain bounds, output leaf symlink rejection, and format/extension agreement', async () => {
    for (const speed of [0.25, 0.5, 1.5, 2, 4]) {
      const chain = buildAtempoChain(speed);
      const factors = chain.split(',').map((part) => {
        const m = /^atempo=([0-9.]+)$/.exec(part);
        expect(m, `unexpected stage ${part}`).not.toBeNull();
        const f = Number(m![1]);
        expect(f).toBeGreaterThanOrEqual(0.5);
        expect(f).toBeLessThanOrEqual(2.0);
        return f;
      });
      const product = factors.reduce((acc, f) => acc * f, 1);
      expect(product).toBeCloseTo(speed, 3);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-ffmpeg-reg-'));
    const outsideTarget = path.join(os.tmpdir(), `vibe-outside-out-${Date.now()}.png`);
    try {
      const inImg = path.join(tmpDir, 'in.png');
      fs.writeFileSync(inImg, 'fake');
      const symOut = path.join(tmpDir, 'link.png');
      fs.symlinkSync(outsideTarget, symOut);
      await expect(editImageBasic(inImg, { format: 'png' }, symOut, tmpDir)).rejects.toThrow(/symlink|outside/i);
      await expect(editImageBasic(inImg, { format: 'webp' }, path.join(tmpDir, 'out.png'), tmpDir)).rejects.toThrow(/does not match|extension/i);
      await expect(transformVideo(inImg, { format: 'webm' }, path.join(tmpDir, 'out.mp4'), tmpDir)).rejects.toThrow(/does not match|extension/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      try { fs.unlinkSync(outsideTarget); } catch { /* ignore */ }
    }
  });

  it('rejects non-plain-object JSON for overrides in comfyui_run_workflow', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-tool-reg-'));
    try {
      fs.writeFileSync(
        path.join(tmpDir, 'wf.json'),
        JSON.stringify({ '1': { class_type: 'KSampler', inputs: { seed: 1 } } }),
      );
      const ctx = {
        cwd: tmpDir,
        sessionId: 's1',
        messageId: 'm1',
        agentId: 'sisyphus' as const,
        abort: new AbortController().signal,
      };
      const badOverrides = await comfyuiRunWorkflowTool.execute(
        {
          workflowPath: 'wf.json',
          overrides: '[1, 2, 3]',
        },
        ctx,
      );
      expect(badOverrides.success).toBe(false);
      expect(badOverrides.output).toMatch(/JSON object/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves decoupled local embedding server when Colab overrides main llama.cpp URL', () => {
    const decoupled = resolveLlamaCppEmbeddingServer({
      id: 'llamacpp',
      enabled: true,
      baseUrl: 'https://a100.trycloudflare.com',
      apiKey: VALID_KEY,
      llamacpp: {
        mode: 'server',
        binaryPath: '',
        args: [],
        baseUrl: 'https://a100.trycloudflare.com',
        embeddingDecoupled: true,
        embeddingBaseUrl: 'http://127.0.0.1:11435',
      },
    });
    expect(decoupled).toEqual({ baseUrl: 'http://127.0.0.1:11435', apiKey: '' });

    const coupled = resolveLlamaCppEmbeddingServer({
      id: 'llamacpp',
      enabled: true,
      baseUrl: 'http://127.0.0.1:11435',
      apiKey: 'local-key',
      llamacpp: {
        mode: 'server',
        binaryPath: '',
        args: [],
        baseUrl: 'http://127.0.0.1:11435',
      },
    });
    expect(coupled).toEqual({ baseUrl: 'http://127.0.0.1:11435', apiKey: 'local-key' });
  });

  it('locks embedded ComfyUI WebContentsView auth headers to exact origin, clamps bounds, and blocks embed channels over RPC', () => {
    expect(isComfyEmbedOriginMatch('https://a100.trycloudflare.com/prompt', 'https://a100.trycloudflare.com')).toBe(true);
    expect(isComfyEmbedOriginMatch('wss://a100.trycloudflare.com/ws?clientId=1', 'https://a100.trycloudflare.com')).toBe(true);
    expect(isComfyEmbedOriginMatch('http://127.0.0.1:8188/api/object_info', 'http://127.0.0.1:8188')).toBe(true);
    expect(isComfyEmbedOriginMatch('ws://127.0.0.1:8188/ws', 'http://127.0.0.1:8188')).toBe(true);

    // Negative: cross-origin, port mismatch, scheme downgrade, non-HTTP(S)/WS schemes, null origin
    expect(isComfyEmbedOriginMatch('https://evil.example.com/script.js', 'https://a100.trycloudflare.com')).toBe(false);
    expect(isComfyEmbedOriginMatch('http://a100.trycloudflare.com/prompt', 'https://a100.trycloudflare.com')).toBe(false);
    expect(isComfyEmbedOriginMatch('ws://a100.trycloudflare.com/ws', 'https://a100.trycloudflare.com')).toBe(false);
    expect(isComfyEmbedOriginMatch('http://127.0.0.1:8189/prompt', 'http://127.0.0.1:8188')).toBe(false);
    expect(isComfyEmbedOriginMatch('file:///etc/passwd', 'http://127.0.0.1:8188')).toBe(false);
    expect(isComfyEmbedOriginMatch('https://a100.trycloudflare.com/', null)).toBe(false);

    // Bounds clamping
    expect(clampEmbedBounds({ x: -20, y: 50, width: 2000, height: 900 }, { width: 1200, height: 800 })).toEqual({
      x: 0,
      y: 50,
      width: 1200,
      height: 750,
    });
    expect(clampEmbedBounds({ x: 1500, y: 1000, width: 100, height: 100 }, { width: 1200, height: 800 })).toEqual({
      x: 1200,
      y: 800,
      width: 0,
      height: 0,
    });

    // Embed channels (including desktop-only origin approval) must be blocked on HTTP RPC
    for (const ch of [
      'media:embed-show',
      'media:embed-bounds',
      'media:embed-hide',
      'media:embed-reload',
      'media:embed-status',
      'media:embed-approve-origin',
    ]) {
      expect(isBlockedRpcChannel(ch)).toBe(true);
    }
  });

  it('enforces synchronous non-blocking local GPU mutual exclusion via localInferenceScheduler.tryAcquire', () => {
    const first = localInferenceScheduler.tryAcquire({
      slotId: 'comfyui-embed-1',
      provider: 'comfyui',
      model: 'embedded-ui',
    });
    expect(first).not.toBeNull();

    // Second local job must be refused synchronously while the first holds the GPU slot
    const blocked = localInferenceScheduler.tryAcquire({
      slotId: 'comfyui-embed-2',
      provider: 'comfyui',
      model: 'embedded-ui-2',
    });
    expect(blocked).toBeNull();

    first?.release();

    // Once released, the next tryAcquire succeeds cleanly
    const afterRelease = localInferenceScheduler.tryAcquire({
      slotId: 'comfyui-embed-3',
      provider: 'comfyui',
      model: 'embedded-ui-3',
    });
    expect(afterRelease).not.toBeNull();
    afterRelease?.release();
  });

  it('tracks job-scoped ComfyUI status snapshots for reconnect recovery via getJobStatus', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-job-status-'));
    try {
      const client = new ComfyUIClient();
      expect(client.getJobStatus('unknown-job-id')).toEqual({
        jobId: 'unknown-job-id',
        status: 'not_found',
        updatedAt: expect.any(Number),
      });

      const pngBytes = makeMinimalPng();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith('/prompt')) {
            return new Response(JSON.stringify({ prompt_id: 'pid-status-1' }), { status: 200 });
          }
          if (url.includes('/history/pid-status-1')) {
            return new Response(
              JSON.stringify({
                'pid-status-1': {
                  status: { completed: true, status_str: 'success' },
                  outputs: { '7': { images: [{ filename: 'recovered_00001.png', subfolder: '', type: 'output' }] } },
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes('/view?')) {
            return new Response(new Uint8Array(pngBytes), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        }),
      );

      const graph = buildTxt2ImgWorkflow({ prompt: 'status test', checkpoint: 'sdxl.safetensors' });
      const res = await client.runWorkflow(graph, {
        jobId: 'mobile-graph-job-42',
        workspaceRoot: tmpDir,
        configOverride: {
          baseUrl: 'http://127.0.0.1:8188',
          authScheme: 'none',
          outputDir: '.vibe/media',
          autoFreeVram: false,
          allowLanHttp: true,
        },
      });

      expect(res.ok).toBe(true);
      const snapshot = client.getJobStatus('mobile-graph-job-42');
      expect(snapshot.jobId).toBe('mobile-graph-job-42');
      expect(snapshot.status).toBe('completed');
      expect(snapshot.outputs).toHaveLength(1);
      expect(snapshot.outputs?.[0].relativePath).toBe('.vibe/media/recovered_00001.png');
    } finally {
      vi.unstubAllGlobals();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POSITIVE & NEGATIVE: auto-detects local ComfyUI install and handles on-demand ensureReady cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-comfy-detect-'));
    try {
      const emptyDir = path.join(tmpDir, 'empty');
      const comfyDir = path.join(tmpDir, 'ComfyUI');
      const venvBinDir = path.join(comfyDir, 'venv', 'bin');
      fs.mkdirSync(emptyDir, { recursive: true });
      fs.mkdirSync(venvBinDir, { recursive: true });
      fs.writeFileSync(path.join(comfyDir, 'main.py'), '# mock comfy\n', 'utf8');
      fs.writeFileSync(path.join(venvBinDir, 'python'), '#!/bin/sh\n', { mode: 0o755 });

      const detected = detectLocalComfyInstall([emptyDir, comfyDir]);
      expect(detected).toEqual({
        localComfyDir: comfyDir,
        localPythonPath: path.join(venvBinDir, 'python'),
      });

      // Already online: ensureReady returns startedNow: false without spawning anything
      const startSpy = vi.spyOn(localComfyProcess, 'start');
      const alreadyOnline = await localComfyProcess.ensureReady(async () => true);
      expect(alreadyOnline).toEqual({ ok: true, startedNow: false });
      expect(startSpy).not.toHaveBeenCalled();

      // Aborted before start: fails closed without spawning
      const ac = new AbortController();
      ac.abort();
      const abortedRes = await localComfyProcess.ensureReady(async () => false, { signal: ac.signal });
      expect(abortedRes.ok).toBe(false);
      expect(startSpy).not.toHaveBeenCalled();

      // Invalid directory (missing main.py): fails cleanly with actionable error
      startSpy.mockRestore();
      const missingRes = await localComfyProcess.ensureReady(async () => false, { customDir: emptyDir });
      expect(missingRes.ok).toBe(false);
      if (!missingRes.ok) {
        expect(missingRes.error).toMatch(/main\.py not found/i);
      }

      // Per-caller abort isolation: cancelling caller 1 must NOT abort caller 2 waiting on the same shared startup
      let resolveProbe = false;
      const startMock = vi.spyOn(localComfyProcess, 'start').mockImplementation(async () => {
        // Simulate a slow spawn/startup where server becomes online shortly after caller 1 aborts
        setTimeout(() => {
          resolveProbe = true;
        }, 120);
        return {
          ok: true,
          status: { running: true, pid: process.pid, dir: comfyDir, port: '8188', logs: [] },
        };
      });
      // Prevent premature-exit short-circuit when start() is mocked (no real child spawned)
      (localComfyProcess as unknown as { child: { exitCode: number | null } | null }).child = { exitCode: null };
      try {
        const ac1 = new AbortController();
        const ac2 = new AbortController();
        const p1 = localComfyProcess.ensureReady(async () => resolveProbe, {
          customDir: comfyDir,
          baseUrl: 'http://127.0.0.1:8188',
          signal: ac1.signal,
          timeoutMs: 3_000,
        });
        const p2 = localComfyProcess.ensureReady(async () => resolveProbe, {
          customDir: comfyDir,
          baseUrl: 'http://127.0.0.1:8188',
          signal: ac2.signal,
          timeoutMs: 3_000,
        });
        ac1.abort();
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1.ok).toBe(false);
        expect(r2).toEqual({ ok: true, startedNow: true });
        expect(startMock).toHaveBeenCalledTimes(1);
      } finally {
        (localComfyProcess as unknown as { child: null }).child = null;
        startMock.mockRestore();
      }

      // allowAutoStart: false (remote RPC path) must never invoke localComfyProcess.ensureReady
      const ensureSpy = vi.spyOn(localComfyProcess, 'ensureReady');
      const client = new ComfyUIClient();
      await client.ensureLocalComfyReady({
        allowAutoStart: false,
        configOverride: {
          baseUrl: 'http://127.0.0.1:8188',
          authScheme: 'none',
          outputDir: '.vibe/media',
          localComfyDir: comfyDir,
          autoFreeVram: true,
          autoStartLocal: true,
          allowLanHttp: false,
        },
      });
      expect(ensureSpy).not.toHaveBeenCalled();
      ensureSpy.mockRestore();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POSITIVE & NEGATIVE: preserves explicit localComfyDir clear marker across subsequent partial saves', async () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-comfy-cfg-'));
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    const cfgMod = await import('./comfyui-config');
    try {
      // Create a discoverable ComfyUI directory inside mocked HOME
      const comfyDir = path.join(tmpHome, 'ComfyUI');
      fs.mkdirSync(comfyDir, { recursive: true });
      fs.writeFileSync(path.join(comfyDir, 'main.py'), '# mock\n', 'utf8');

      cfgMod.resetComfyUIConfigCacheForTests();
      expect(cfgMod.loadComfyUIConfig().localComfyDir).toBe(comfyDir);

      // Explicitly clear localComfyDir
      const cleared = cfgMod.saveComfyUIConfig({ localComfyDir: '' });
      expect(cleared.ok).toBe(true);
      expect(cfgMod.loadComfyUIConfig().localComfyDir).toBeUndefined();

      // Subsequent partial save omitting localComfyDir must preserve the clear marker on disk
      const partial = cfgMod.saveComfyUIConfig({ autoFreeVram: false });
      expect(partial.ok).toBe(true);

      // Reload from disk with empty cache — must NOT resurrect auto-detected comfyDir
      cfgMod.resetComfyUIConfigCacheForTests();
      expect(cfgMod.loadComfyUIConfig().localComfyDir).toBeUndefined();
      expect(cfgMod.loadComfyUIConfig().autoFreeVram).toBe(false);

      // Supplying a nonblank directory clears the cleared marker
      const restored = cfgMod.saveComfyUIConfig({ localComfyDir: comfyDir });
      expect(restored.ok).toBe(true);
      cfgMod.resetComfyUIConfigCacheForTests();
      expect(cfgMod.loadComfyUIConfig().localComfyDir).toBe(comfyDir);
    } finally {
      cfgMod.resetComfyUIConfigCacheForTests();
      homeSpy.mockRestore();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('POSITIVE & NEGATIVE: cancels in-flight start on stop(), respects loopback proxies returning 403 on /system_stats, and enforces desktop-only auto-start grant', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-comfy-gen-'));
    const mediaTools = await import('../orchestrator/tools/media-tools');
    try {
      const comfyDir = path.join(tmpDir, 'ComfyUI');
      fs.mkdirSync(comfyDir, { recursive: true });
      fs.writeFileSync(path.join(comfyDir, 'main.py'), '# mock\n', 'utf8');

      // 1. stop() during pending async CPU probe cancels startup cleanly without spawning
      let finishProbe!: (v: boolean) => void;
      const probeSpy = vi
        .spyOn(localComfyProcess as unknown as { needsCpuFlagAsync: (p: string) => Promise<boolean> }, 'needsCpuFlagAsync')
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              finishProbe = resolve;
            }),
        );
      try {
        const pendingStart = localComfyProcess.start(comfyDir, '/nonexistent-python-cancelled', 'http://127.0.0.1:8188');
        await new Promise((r) => setTimeout(r, 10));
        localComfyProcess.stop();
        finishProbe(true);
        const startRes = await pendingStart;
        expect(startRes.ok).toBe(false);
        if (!startRes.ok) {
          expect(startRes.error).toMatch(/cancelled/i);
        }
      } finally {
        probeSpy.mockRestore();
      }

      // 2. Loopback proxy returning HTTP 403 on /system_stats is treated as already listening (never invokes ensureReady)
      const ensureSpy = vi.spyOn(localComfyProcess, 'ensureReady');
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response('Forbidden', { status: 403 })),
      );
      try {
        const client = new ComfyUIClient();
        await client.ensureLocalComfyReady({
          allowAutoStart: true,
          configOverride: {
            baseUrl: 'http://127.0.0.1:8188',
            authScheme: 'none',
            outputDir: '.vibe/media',
            localComfyDir: comfyDir,
            autoFreeVram: true,
            autoStartLocal: true,
            allowLanHttp: false,
          },
        });
        expect(ensureSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        ensureSpy.mockRestore();
      }

      // 3. Desktop-origin auto-start grant fails closed by default and revokes cleanly
      const ac = new AbortController();
      expect(mediaTools.isDesktopMediaAutoStartAllowed(ac.signal, 'req-1')).toBe(false);
      mediaTools.beginDesktopMediaAutoStart(ac.signal, 'req-1');
      expect(mediaTools.isDesktopMediaAutoStartAllowed(ac.signal, 'req-1')).toBe(true);
      expect(mediaTools.isDesktopMediaAutoStartAllowed(undefined, 'req-1')).toBe(true);
      mediaTools.endDesktopMediaAutoStart(ac.signal, 'req-1');
      expect(mediaTools.isDesktopMediaAutoStartAllowed(ac.signal, 'req-1')).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POSITIVE & NEGATIVE: treats 3xx loopback proxy redirect as listening, propagates AbortSignal to uploadImageBuffer POST, and rejects group/world-writable trees', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-comfy-round3-'));
    const cfgMod = await import('./comfyui-config');
    try {
      const comfyDir = path.join(tmpDir, 'ComfyUI');
      fs.mkdirSync(comfyDir, { recursive: true, mode: 0o755 });
      fs.writeFileSync(path.join(comfyDir, 'main.py'), '# mock\n', { encoding: 'utf8', mode: 0o644 });

      // 1. Loopback proxy returning HTTP 302 on /system_stats is treated as already listening
      //    without enabling redirect following.
      const ensureSpy = vi.spyOn(localComfyProcess, 'ensureReady');
      let seenRedirectMode: string | undefined;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init?: RequestInit) => {
          seenRedirectMode = init?.redirect;
          return new Response('', { status: 302, headers: { location: 'https://other.example/' } });
        }),
      );
      try {
        const client = new ComfyUIClient();
        await client.ensureLocalComfyReady({
          allowAutoStart: true,
          configOverride: {
            baseUrl: 'http://127.0.0.1:8188',
            authScheme: 'none',
            outputDir: '.vibe/media',
            localComfyDir: comfyDir,
            autoFreeVram: true,
            autoStartLocal: true,
            allowLanHttp: false,
          },
        });
        expect(seenRedirectMode).toBe('manual');
        expect(ensureSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        ensureSpy.mockRestore();
      }

      // 2. uploadImageBuffer forwards opts.signal to the /upload/image POST and aborts before POST if cancelled during readiness
      const uploadAc = new AbortController();
      let postCalls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string, init?: RequestInit) => {
          if (String(url).endsWith('/system_stats')) {
            // Simulate cancellation arriving while readiness check returns
            uploadAc.abort();
            return new Response('{}', { status: 200 });
          }
          postCalls++;
          expect(init?.signal).toBeDefined();
          return new Response(JSON.stringify({ name: 'a.png', subfolder: '', type: 'input' }), { status: 200 });
        }),
      );
      try {
        const client = new ComfyUIClient();
        await expect(
          client.uploadImageBuffer(
            makeMinimalPng(),
            'test.png',
            {
              baseUrl: 'http://127.0.0.1:8188',
              authScheme: 'none',
              outputDir: '.vibe/media',
              localComfyDir: comfyDir,
              autoFreeVram: true,
              autoStartLocal: true,
              allowLanHttp: false,
            },
            { allowAutoStart: true, signal: uploadAc.signal },
          ),
        ).rejects.toThrow(/cancelled/i);
        expect(postCalls).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }

      // 3. POSIX ownership/permission trust: accepts 0755/0644 user-owned dir, rejects group-writable 0775
      if (process.platform !== 'win32') {
        expect(cfgMod.isTrustedLocalComfyTree(comfyDir)).toBe(true);
        expect(detectLocalComfyInstall([comfyDir])?.localComfyDir).toBe(comfyDir);

        fs.chmodSync(comfyDir, 0o775);
        expect(cfgMod.isTrustedLocalComfyTree(comfyDir)).toBe(false);
        expect(detectLocalComfyInstall([comfyDir])).toBeNull();

        // Auto-start also refuses to launch an untrusted group-writable directory when endpoint is offline
        const startSpy = vi.spyOn(localComfyProcess, 'ensureReady');
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            throw new Error('ECONNREFUSED');
          }),
        );
        try {
          const client = new ComfyUIClient();
          await expect(
            client.ensureLocalComfyReady({
              allowAutoStart: true,
              configOverride: {
                baseUrl: 'http://127.0.0.1:8188',
                authScheme: 'none',
                outputDir: '.vibe/media',
                localComfyDir: comfyDir,
                autoFreeVram: true,
                autoStartLocal: true,
                allowLanHttp: false,
              },
            }),
          ).rejects.toThrow(/unsafe ownership or group\/world-write permissions/i);
          expect(startSpy).not.toHaveBeenCalled();
        } finally {
          vi.unstubAllGlobals();
          startSpy.mockRestore();
          fs.chmodSync(comfyDir, 0o755);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POSITIVE & NEGATIVE: reports starting state during GPU probe, injects PYTHONUNBUFFERED/VIRTUAL_ENV, and preserves crash stderr through close', async () => {
    if (process.platform === 'win32') return;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-comfy-startup-'));
    try {
      const comfyDir = path.join(tmpDir, 'ComfyUI');
      const venvRoot = path.join(comfyDir, 'venv');
      const venvBin = path.join(venvRoot, 'bin');
      fs.mkdirSync(venvBin, { recursive: true, mode: 0o755 });
      fs.writeFileSync(path.join(comfyDir, 'main.py'), '# mock comfy\n', { mode: 0o644 });
      fs.writeFileSync(path.join(venvRoot, 'pyvenv.cfg'), 'home = /usr/bin\n', { mode: 0o644 });

      const fakePython = path.join(venvBin, 'python');
      fs.writeFileSync(
        fakePython,
        [
          '#!/bin/sh',
          'if [ "$1" = "-c" ]; then exit 2; fi',
          'echo "PYTHONUNBUFFERED=$PYTHONUNBUFFERED"',
          'echo "VIRTUAL_ENV=$VIRTUAL_ENV"',
          'echo "ARGS=$*"',
          'echo "ModuleNotFoundError: No module named \'fake_comfy_dep\'" >&2',
          'exit 1',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );

      // 1. POSITIVE: While async PyTorch GPU probe is pending, getStatus() reports running: true, starting: true
      let releaseProbe!: (val: boolean) => void;
      const probeSpy = vi
        .spyOn(localComfyProcess as unknown as { needsCpuFlagAsync: (p: string) => Promise<boolean> }, 'needsCpuFlagAsync')
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              releaseProbe = resolve;
            }),
        );
      try {
        const startPromise = localComfyProcess.start(comfyDir, fakePython, 'http://127.0.0.1:8188');
        await new Promise((r) => setTimeout(r, 10));
        const midStatus = localComfyProcess.getStatus();
        expect(midStatus.running).toBe(true);
        expect(midStatus.starting).toBe(true);
        localComfyProcess.stop();
        releaseProbe(true);
        const cancelled = await startPromise;
        expect(cancelled.ok).toBe(false);
      } finally {
        probeSpy.mockRestore();
      }

      // 2. POSITIVE & NEGATIVE: Fast-crashing ComfyUI preserves PYTHONUNBUFFERED, VIRTUAL_ENV, --cpu, and full stderr traceback
      const started = await localComfyProcess.start(comfyDir, fakePython, 'http://127.0.0.1:8188');
      expect(started.ok).toBe(true);

      const deadline = Date.now() + 5_000;
      let finalStatus = localComfyProcess.getStatus();
      while (Date.now() < deadline && (finalStatus.running || !finalStatus.logs.some((l) => l.includes('exited with code 1')))) {
        await new Promise((r) => setTimeout(r, 30));
        finalStatus = localComfyProcess.getStatus();
      }

      expect(finalStatus.running).toBe(false);
      expect(finalStatus.lastExitCode).toBe(1);
      const joined = finalStatus.logs.join('\n');
      expect(joined).toContain('PYTHONUNBUFFERED=1');
      expect(joined).toContain(`VIRTUAL_ENV=${venvRoot}`);
      expect(joined).toContain('--cpu');
      expect(joined).toContain("ModuleNotFoundError: No module named 'fake_comfy_dep'");

      // 3. NEGATIVE: ensureReady surfaces the real crash stderr tail in its error message
      const readyRes = await localComfyProcess.ensureReady(async () => false, {
        customDir: comfyDir,
        customPython: fakePython,
        baseUrl: 'http://127.0.0.1:8188',
        timeoutMs: 3_000,
      });
      expect(readyRes.ok).toBe(false);
      if (!readyRes.ok) {
        expect(readyRes.error).toMatch(/code 1/i);
        expect(readyRes.error).toContain("ModuleNotFoundError: No module named 'fake_comfy_dep'");
      }
    } finally {
      localComfyProcess.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('ComfyUI Split-Loader Workflows, GGUF Auto-Routing & VRAM Handoff (positive & negative)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('POSITIVE: discovers UNET, GGUF, CLIP, DualCLIP, VAE, and Qwen-Image/Flux/SD3.5 capabilities from /object_info', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sd_xl_base_1.0.safetensors']] } } },
          UNETLoader: { input: { required: { unet_name: [['qwen_image_fp8_e4m3fn.safetensors', 'flux1-dev-fp8.safetensors']] } } },
          UnetLoaderGGUF: { input: { required: { unet_name: [['qwen-image-Q4_K_M.gguf']] } } },
          CLIPLoader: {
            input: {
              required: {
                clip_name: [['qwen_2.5_vl_7b_fp8_scaled.safetensors']],
                type: [['stable_diffusion', 'qwen_image', 'sd3']],
              },
            },
          },
          DualCLIPLoader: {
            input: {
              required: {
                clip_name1: [['t5xxl_fp8_e4m3fn.safetensors']],
                clip_name2: [['clip_l.safetensors']],
                type: [['flux', 'sd3']],
              },
            },
          },
          CLIPLoaderGGUF: { input: { required: { clip_name: [['Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf']], type: [['qwen_image']] } } },
          VAELoader: { input: { required: { vae_name: [['qwen_image_vae.safetensors', 'ae.safetensors']] } } },
          FluxGuidance: { input: { required: {} } },
          ModelSamplingAuraFlow: { input: { required: {} } },
          TextEncodeQwenImageEdit: { input: { required: {} } },
          KSampler: { input: { required: { sampler_name: [['euler']], scheduler: [['simple']] } } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = new ComfyUIClient();
    const inv = await client.getInventory({
      ...DEFAULT_COMFYUI_CONFIG,
      baseUrl: 'http://127.0.0.1:8188',
    });

    expect(inv.unets).toEqual(['qwen_image_fp8_e4m3fn.safetensors', 'flux1-dev-fp8.safetensors']);
    expect(inv.ggufUnets).toEqual(['qwen-image-Q4_K_M.gguf']);
    expect(inv.clips).toContain('qwen_2.5_vl_7b_fp8_scaled.safetensors');
    expect(inv.clips).toContain('t5xxl_fp8_e4m3fn.safetensors');
    expect(inv.clips).toContain('clip_l.safetensors');
    expect(inv.ggufClips).toEqual(['Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf']);
    expect(inv.hasGgufLoader).toBe(true);
    expect(inv.hasGgufClipLoader).toBe(true);
    expect(inv.hasDualClipLoader).toBe(true);
    expect(inv.hasFluxGuidance).toBe(true);
    expect(inv.hasAuraFlowShift).toBe(true);
    expect(inv.hasQwenImageEdit).toBe(true);
    expect(inv.hasQwenImageSupport).toBe(true);
    expect(inv.hasFluxSupport).toBe(true);
    expect(inv.hasSd35Support).toBe(true);

    const qwenDefaults = pickSplitLoaderDefaults('qwen-image', inv);
    expect(qwenDefaults.unetName).toBe('qwen_image_fp8_e4m3fn.safetensors');
    expect(qwenDefaults.clipName).toBe('qwen_2.5_vl_7b_fp8_scaled.safetensors');
    expect(qwenDefaults.vaeName).toBe('qwen_image_vae.safetensors');

    const fluxDefaults = pickSplitLoaderDefaults('flux', inv);
    expect(fluxDefaults.unetName).toBe('flux1-dev-fp8.safetensors');
    expect(fluxDefaults.clipName).toBe('t5xxl_fp8_e4m3fn.safetensors');
    expect(fluxDefaults.clipName2).toBe('clip_l.safetensors');
    expect(fluxDefaults.vaeName).toBe('ae.safetensors');
  });

  it('POSITIVE: builds valid Qwen-Image (safetensors + GGUF), Qwen-Image-Edit, Flux DualCLIP, and SD3.5 split-loader graphs', () => {
    // 1. Qwen-Image with GGUF UNET + GGUF CLIP
    const qwenGguf = buildTxt2ImgWorkflow({
      prompt: 'A neon-lit Tokyo alley in the rain with crisp Japanese signage',
      checkpoint: '',
      architecture: 'qwen-image',
      unetName: 'qwen-image-Q4_K_M.gguf',
      clipName: 'Qwen2.5-VL-7B-Q4_K_M.gguf',
      vaeName: 'qwen_image_vae.safetensors',
      hasGgufLoader: true,
      hasGgufClipLoader: true,
      hasAuraFlowShift: true,
      seed: 42,
    });
    expect(validateCustomWorkflowJson(qwenGguf).ok).toBe(true);
    expect(qwenGguf['10'].class_type).toBe('UnetLoaderGGUF');
    expect(qwenGguf['11'].class_type).toBe('CLIPLoaderGGUF');
    expect(qwenGguf['11'].inputs.type).toBe('qwen_image');
    expect(qwenGguf['12'].class_type).toBe('VAELoader');
    expect(qwenGguf['13'].class_type).toBe('ModelSamplingAuraFlow');
    expect(qwenGguf['4'].class_type).toBe('EmptySD3LatentImage');
    expect(qwenGguf['5'].inputs.model).toEqual(['13', 0]);
    expect(qwenGguf['6'].inputs.vae).toEqual(['12', 0]);

    // 2. Qwen-Image-Edit with TextEncodeQwenImageEdit node present
    const qwenEdit = buildImg2ImgWorkflow({
      prompt: 'Change the car paint color to matte forest green',
      checkpoint: '',
      architecture: 'qwen-image-edit',
      unetName: 'qwen_image_edit_fp8.safetensors',
      clipName: 'qwen_2.5_vl_7b_fp8_scaled.safetensors',
      vaeName: 'qwen_image_vae.safetensors',
      inputImageName: 'car.png',
      hasQwenImageEditNode: true,
      hasAuraFlowShift: true,
    });
    expect(validateCustomWorkflowJson(qwenEdit).ok).toBe(true);
    expect(qwenEdit['10'].class_type).toBe('UNETLoader');
    expect(qwenEdit['2'].class_type).toBe('TextEncodeQwenImageEdit');
    expect(qwenEdit['2'].inputs.image).toEqual(['4', 0]);

    // 3. Flux with DualCLIPLoader + FluxGuidance
    const fluxGraph = buildTxt2ImgWorkflow({
      prompt: 'Architectural photograph of a glass cabin in snowy pines',
      checkpoint: '',
      architecture: 'flux',
      unetName: 'flux1-dev-fp8.safetensors',
      clipName: 't5xxl_fp8_e4m3fn.safetensors',
      clipName2: 'clip_l.safetensors',
      vaeName: 'ae.safetensors',
      guidance: 4.0,
      hasFluxGuidance: true,
    });
    expect(validateCustomWorkflowJson(fluxGraph).ok).toBe(true);
    expect(fluxGraph['11'].class_type).toBe('DualCLIPLoader');
    expect(fluxGraph['11'].inputs.type).toBe('flux');
    expect(fluxGraph['14'].class_type).toBe('FluxGuidance');
    expect(fluxGraph['14'].inputs.guidance).toBe(4.0);
    expect(fluxGraph['5'].inputs.positive).toEqual(['14', 0]);
    expect(fluxGraph['4'].class_type).toBe('EmptySD3LatentImage');

    // 4. SD 3.5 inpaint with split loaders
    const sd35Inpaint = buildInpaintWorkflow({
      prompt: 'Replace sky with golden sunset clouds',
      checkpoint: '',
      architecture: 'sd35',
      unetName: 'sd3.5_large.safetensors',
      clipName: 't5xxl_fp8_e4m3fn.safetensors',
      clipName2: 'clip_l.safetensors',
      vaeName: 'sd3_vae.safetensors',
      inputImageName: 'landscape.png',
      maskImageName: 'sky_mask.png',
    });
    expect(validateCustomWorkflowJson(sd35Inpaint).ok).toBe(true);
    expect(sd35Inpaint['11'].class_type).toBe('DualCLIPLoader');
    expect(sd35Inpaint['11'].inputs.type).toBe('sd3');
    expect(sd35Inpaint['6'].inputs.vae).toEqual(['12', 0]);
  });

  it('NEGATIVE: fails closed when split-loader models are missing or GGUF loader nodes are unavailable', async () => {
    // Missing UNET
    expect(() =>
      buildTxt2ImgWorkflow({
        prompt: 'test',
        checkpoint: '',
        architecture: 'qwen-image',
        clipName: 'qwen_2.5_vl_7b.safetensors',
        vaeName: 'qwen_image_vae.safetensors',
      }),
    ).toThrow(/UNET model is required/i);

    // Missing CLIP
    expect(() =>
      buildTxt2ImgWorkflow({
        prompt: 'test',
        checkpoint: '',
        architecture: 'flux',
        unetName: 'flux1-dev.safetensors',
        vaeName: 'ae.safetensors',
      }),
    ).toThrow(/Text Encoder \(CLIP\) model is required/i);

    // GGUF UNET without UnetLoaderGGUF installed
    expect(() =>
      buildTxt2ImgWorkflow({
        prompt: 'test',
        checkpoint: '',
        architecture: 'qwen-image',
        unetName: 'qwen-image-Q4_K_M.gguf',
        clipName: 'qwen_2.5_vl_7b.safetensors',
        vaeName: 'qwen_image_vae.safetensors',
        hasGgufLoader: false,
      }),
    ).toThrow(/ComfyUI-GGUF.*UnetLoaderGGUF/i);

    // GGUF CLIP without CLIPLoaderGGUF installed
    expect(() =>
      buildTxt2ImgWorkflow({
        prompt: 'test',
        checkpoint: '',
        architecture: 'qwen-image',
        unetName: 'qwen_image_fp8.safetensors',
        clipName: 'Qwen2.5-VL-7B-Q4_K_M.gguf',
        vaeName: 'qwen_image_vae.safetensors',
        hasGgufClipLoader: false,
      }),
    ).toThrow(/ComfyUI-GGUF.*CLIPLoaderGGUF/i);

    // Agent tool rejects invalid architecture before touching ComfyUI
    const badArch = await comfyuiGenerateImageTool.execute(
      { architecture: 'not-a-real-arch', prompt: 'hello' },
      { cwd: os.tmpdir(), messageId: 'test-msg' } as never,
    );
    expect(badArch.success).toBe(false);
    expect(badArch.output).toMatch(/Unsupported image architecture/i);
  });

  it('POSITIVE & NEGATIVE: unloads same-host loopback Ollama models and skips remote ComfyUI / remote Ollama hosts', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/ps')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen3:32b' }] }), { status: 200 });
      }
      if (url.endsWith('/api/generate')) {
        return new Response(JSON.stringify({ done: true }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    });

    const client = new ComfyUIClient();

    // NEGATIVE: remote ComfyUI host MUST skip Ollama unload completely (zero network calls)
    const remoteComfy = await client.unloadSameHostOllamaModels(
      'https://colab-gpu.example.com',
      'http://127.0.0.1:11434',
    );
    expect(remoteComfy).toEqual({ unloaded: [], skippedReason: 'remote-comfyui' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // NEGATIVE: remote Ollama host MUST also be skipped
    const remoteOllama = await client.unloadSameHostOllamaModels(
      'http://127.0.0.1:8188',
      'http://192.168.1.50:11434',
    );
    expect(remoteOllama).toEqual({ unloaded: [], skippedReason: 'remote-ollama' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // POSITIVE: same-host loopback ComfyUI + loopback Ollama unloads resident model with keep_alive: 0
    const localHandoff = await client.unloadSameHostOllamaModels(
      'http://127.0.0.1:8188',
      'http://127.0.0.1:11434',
    );
    expect(localHandoff.unloaded).toEqual(['qwen3:32b']);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const secondCallInit = fetchSpy.mock.calls[1][1] as RequestInit;
    expect(JSON.parse(String(secondCallInit.body))).toEqual({ model: 'qwen3:32b', keep_alive: 0 });
  });
});
