// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ToolDetector, { normalizeDetectedTools } from './ToolDetector';

describe('normalizeDetectedTools', () => {
  it('parses the Record<string, { found, path }> map returned by tools:detect IPC', () => {
    const map = normalizeDetectedTools({
      gdb: { found: true, path: '/usr/bin/gdb' },
      ghidra: { found: false, path: null },
      objdump: { found: true, path: '   ' },
    });
    expect(map).toEqual({
      gdb: { found: true, path: '/usr/bin/gdb' },
      ghidra: { found: false, path: null },
      objdump: { found: true, path: null },
    });
  });

  it('handles null, primitive, and legacy array inputs safely without throwing', () => {
    expect(normalizeDetectedTools(null)).toEqual({});
    expect(normalizeDetectedTools('unexpected')).toEqual({});
    expect(normalizeDetectedTools([{ name: 'gdb', found: true, path: '/usr/bin/gdb' }])).toEqual({
      gdb: { found: true, path: '/usr/bin/gdb' },
    });
  });
});

describe('ToolDetector component', () => {
  const detectTools = vi.fn();
  const openExternal = vi.fn();
  const writeText = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    writeText.mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { detectTools, openExternal });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders detected and missing tools from the Record payload without throwing', async () => {
    detectTools.mockResolvedValue({
      success: true,
      tools: {
        gdb: { found: true, path: '/usr/bin/gdb' },
        ghidra: { found: false, path: null },
        strace: { found: false, path: null },
      },
    });

    render(<ToolDetector />);

    expect(await screen.findByText('1/3 found')).toBeTruthy();
    expect(screen.getByText('/usr/bin/gdb')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    // Clicking URL install hint calls openExternal; clicking CLI command copies to clipboard instead
    fireEvent.click(screen.getByText('https://ghidra-sre.org/'));
    expect(openExternal).toHaveBeenCalledWith('https://ghidra-sre.org/');

    fireEvent.click(screen.getByText('sudo apt install strace'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('sudo apt install strace'));
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it('displays an alert when detectTools reports failure', async () => {
    detectTools.mockResolvedValue({ success: false, error: 'PATH lookup failed' });

    render(<ToolDetector />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('PATH lookup failed');
  });
});
