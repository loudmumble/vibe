// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import SQLInjectionHelper, { stripPayloadAnnotation } from './SQLInjectionHelper';

describe('SQLInjectionHelper (D-05 shell quoting & D-44 sqlmap cmd copy)', () => {
  const originalElectronAPI = window.electronAPI;
  const originalClipboard = navigator.clipboard;
  let executeMock: ReturnType<typeof vi.fn>;
  let writeTextMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    executeMock = vi.fn().mockResolvedValue({ success: true, stdout: 'OK', stderr: '' });
    writeTextMock = vi.fn().mockResolvedValue(undefined);

    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: {
        execute: executeMock,
      },
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: {
        writeText: writeTextMock,
      },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      writable: true,
      value: originalElectronAPI,
    });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      writable: true,
      value: originalClipboard,
    });
    vi.restoreAllMocks();
  });

  it('strips trailing prose annotations from built-in payloads', () => {
    expect(stripPayloadAnnotation("' AND 1=1 --   (true)")).toBe("' AND 1=1 --");
    expect(stripPayloadAnnotation("' AND @@version --   (MySQL/MSSQL)")).toBe("' AND @@version --");
    expect(stripPayloadAnnotation("' OR '1'='1")).toBe("' OR '1'='1");
  });

  it('copies shell-quoted sqlmap command to clipboard on "📋 sqlmap cmd" without calling execute', async () => {
    render(<SQLInjectionHelper />);

    const urlInput = screen.getByPlaceholderText('http://target.com/page.php');
    const paramInput = screen.getByPlaceholderText('param');

    fireEvent.change(urlInput, { target: { value: "http://example.com/item?x=$(whoami)'a" } });
    fireEvent.change(paramInput, { target: { value: "id;rm -rf /" } });

    const copyBtn = screen.getByRole('button', { name: /sqlmap cmd/i });
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(writeTextMock).toHaveBeenCalledTimes(1);
    });

    expect(executeMock).not.toHaveBeenCalled();

    const copiedCmd = writeTextMock.mock.calls[0][0] as string;
    expect(copiedCmd).toContain("sqlmap -u 'http://example.com/item?x=$(whoami)'\\''a'");
    expect(copiedCmd).toContain("-p 'id;rm -rf /'");
  });

  it('safely shell-quotes target URL and strips prose annotation when testing a payload', async () => {
    render(<SQLInjectionHelper />);

    const urlInput = screen.getByPlaceholderText('http://target.com/page.php');
    fireEvent.change(urlInput, { target: { value: 'http://target.local/test.php?a=$(id)' } });

    // Switch to DB fingerprint category which has prose annotations like "   (true)"
    fireEvent.click(screen.getByRole('button', { name: 'DB fingerprint' }));

    const runButtons = screen.getAllByTitle('Test this payload');
    fireEvent.click(runButtons[0]);

    await waitFor(() => {
      expect(executeMock).toHaveBeenCalledTimes(1);
    });

    const cmd = executeMock.mock.calls[0][0] as string;
    // URL is single-quoted after -- so $(id) cannot be expanded by /bin/sh
    expect(cmd).toContain("-- 'http://target.local/test.php?a=$(id)&id=");
    // Annotation "(true)" was stripped before encoding
    expect(cmd).not.toContain('true');
  });
});
