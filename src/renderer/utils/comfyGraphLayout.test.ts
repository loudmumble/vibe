import { describe, it, expect } from 'vitest';
import {
  classifyComfyNode,
  getInputPortPosition,
  getOutputPortPosition,
  parseAndLayoutComfyGraph,
} from './comfyGraphLayout';

describe('ComfyUI Visual Graph Parser & Auto-Layout (positive & negative)', () => {
  it('POSITIVE: lays out a standard ComfyUI API pipeline left-to-right with wires and port anchors', () => {
    const graph = {
      '1': { class_type: 'CheckpointLoaderSimple', _meta: { title: 'Load Checkpoint' }, inputs: { ckpt_name: 'sdxl.safetensors' } },
      '2': { class_type: 'CLIPTextEncode', _meta: { title: 'Positive Prompt' }, inputs: { text: 'cyberpunk cityscape', clip: ['1', 1] } },
      '3': { class_type: 'CLIPTextEncode', _meta: { title: 'Negative Prompt' }, inputs: { text: 'blurry', clip: ['1', 1] } },
      '4': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
      '5': {
        class_type: 'KSampler',
        inputs: {
          model: ['1', 0],
          positive: ['2', 0],
          negative: ['3', 0],
          latent_image: ['4', 0],
          seed: 42,
          steps: 24,
        },
      },
      '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
      '7': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'vibe' } },
    };

    const res = parseAndLayoutComfyGraph(JSON.stringify(graph));
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.layout.nodes).toHaveLength(7);
    expect(res.layout.edges).toHaveLength(9);

    const byId = new Map(res.layout.nodes.map((n) => [n.id, n]));
    expect(byId.get('1')!.column).toBe(0);
    expect(byId.get('2')!.column).toBe(1);
    expect(byId.get('5')!.column).toBe(2);
    expect(byId.get('6')!.column).toBe(3);
    expect(byId.get('7')!.column).toBe(4);
    expect(byId.get('1')!.x).toBeLessThan(byId.get('5')!.x);
    expect(byId.get('5')!.x).toBeLessThan(byId.get('7')!.x);
    expect(byId.get('1')!.outputCount).toBe(3); // slots 0, 1, 2

    const outPt = getOutputPortPosition(byId.get('1')!, 0);
    const inPt = getInputPortPosition(byId.get('5')!, 0);
    expect(outPt.x).toBeLessThan(inPt.x);
    expect(classifyComfyNode('KSampler')).toBe('sampler');
    expect(classifyComfyNode('SaveImage')).toBe('output');
    expect(classifyComfyNode('VHS_VideoCombine')).toBe('output');
  });

  it('POSITIVE: handles cyclic node references safely without infinite recursion', () => {
    const cyclic = {
      '1': { class_type: 'CustomA', inputs: { prev: ['2', 0] } },
      '2': { class_type: 'CustomB', inputs: { prev: ['1', 0] } },
    };
    const res = parseAndLayoutComfyGraph(cyclic);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.layout.nodes).toHaveLength(2);
      expect(res.layout.edges).toHaveLength(2);
    }
  });

  it('NEGATIVE: rejects UI-format graphs, invalid JSON, empty graphs, arrays, and reserved keys', () => {
    expect(parseAndLayoutComfyGraph('').ok).toBe(false);
    expect(parseAndLayoutComfyGraph('{bad json').ok).toBe(false);
    expect(parseAndLayoutComfyGraph('[]').ok).toBe(false);
    expect(parseAndLayoutComfyGraph('{}').ok).toBe(false);

    const uiFormat = parseAndLayoutComfyGraph(JSON.stringify({ nodes: [{ id: 1 }], links: [] }));
    expect(uiFormat.ok).toBe(false);
    if (!uiFormat.ok) expect(uiFormat.error).toMatch(/API Format/i);

    const protoAttack = parseAndLayoutComfyGraph('{"__proto__":{"class_type":"KSampler","inputs":{}}}');
    expect(protoAttack.ok).toBe(false);
  });
});
