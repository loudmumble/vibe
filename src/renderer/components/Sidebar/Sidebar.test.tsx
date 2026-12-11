// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Sidebar from './Sidebar';
import { useEditorStore } from '../../stores/editorStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

describe('Sidebar Explorer single-row toolbar', () => {
  const listDir = vi.fn();
  const openFileDialog = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    listDir.mockResolvedValue({ success: true, files: [] });
    openFileDialog.mockResolvedValue({ canceled: true, filePaths: [] });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      listDir,
      openFileDialog,
    };

    useOrchestratorStore.setState({ cwd: '/home/user/vibe' });
    useEditorStore.setState({ files: [], activeFileId: null });
  });

  it('renders a single header row in order: linked-folder button | Back | Parent Directory | New File | Open Directory | Refresh (no Open File button or extra row)', async () => {
    const { container } = render(
      <Sidebar currentPath="/home/user/vibe" onFileSelect={vi.fn()} onOpenFolder={vi.fn()} />,
    );

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/vibe'));

    // Single header row — no separate "Explorer" title row above it
    expect(screen.queryByText('Explorer')).toBeNull();
    const headerRows = container.querySelectorAll('.border-b');
    expect(headerRows).toHaveLength(1);

    const toolbar = screen.getByTestId('explorer-toolbar');
    const buttons = Array.from(toolbar.querySelectorAll('button'));
    expect(buttons).toHaveLength(6);

    expect(buttons[0].textContent).toContain('vibe');
    expect(buttons[0].getAttribute('title')).toContain('Linked project: /home/user/vibe');
    expect(buttons[1].getAttribute('aria-label')).toBe('Back');
    expect(buttons[2].getAttribute('aria-label')).toBe('Parent Directory');
    expect(buttons[3].getAttribute('aria-label')).toBe('New File');
    expect(buttons[4].getAttribute('aria-label')).toBe('Open Directory');
    expect(buttons[5].getAttribute('aria-label')).toBe('Refresh');
    expect(screen.queryByLabelText('Open File')).toBeNull();
  });

  it('shows Link Project state on the linked-folder button when no orchestrator cwd is linked', () => {
    useOrchestratorStore.setState({ cwd: '' });
    render(<Sidebar currentPath={null} onFileSelect={vi.fn()} onOpenFolder={vi.fn()} />);

    const folderBtn = screen.getByTitle(/No project folder linked/);
    expect(folderBtn.textContent).toContain('Link Project');
  });

  it('navigates up to parent directory (handling POSIX backslashes) and back via history', async () => {
    render(<Sidebar currentPath={'/home/user/a\\b'} onFileSelect={vi.fn()} onOpenFolder={vi.fn()} />);

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/a\\b'));

    const backBtn = screen.getByLabelText('Back') as HTMLButtonElement;
    const upBtn = screen.getByLabelText('Parent Directory') as HTMLButtonElement;

    expect(backBtn.disabled).toBe(true);
    expect(upBtn.disabled).toBe(false);

    fireEvent.click(upBtn);
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user'));
    expect(backBtn.disabled).toBe(false);

    fireEvent.click(backBtn);
    await waitFor(() => expect(listDir).toHaveBeenLastCalledWith('/home/user/a\\b'));
    expect(backBtn.disabled).toBe(true);
  });

  it('ignores stale out-of-order listDir responses when navigating rapidly', async () => {
    let resolveParent!: (v: { success: boolean; files: Array<{ name: string; isDirectory: boolean; path: string }> }) => void;
    let resolveBack!: (v: { success: boolean; files: Array<{ name: string; isDirectory: boolean; path: string }> }) => void;

    listDir
      .mockResolvedValueOnce({ success: true, files: [{ name: 'initial.ts', isDirectory: false, path: '/home/user/vibe/initial.ts' }] })
      .mockImplementationOnce(() => new Promise((res) => { resolveParent = res; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveBack = res; }));

    render(<Sidebar currentPath="/home/user/vibe" onFileSelect={vi.fn()} onOpenFolder={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('initial.ts')).toBeTruthy());

    // Click Parent Directory then immediately Back before Parent finishes loading
    fireEvent.click(screen.getByLabelText('Parent Directory'));
    fireEvent.click(screen.getByLabelText('Back'));

    // Back resolves first, then stale Parent resolves later
    resolveBack({ success: true, files: [{ name: 'restored.ts', isDirectory: false, path: '/home/user/vibe/restored.ts' }] });
    await waitFor(() => expect(screen.getByText('restored.ts')).toBeTruthy());

    resolveParent({ success: true, files: [{ name: 'stale-parent.ts', isDirectory: false, path: '/home/user/stale-parent.ts' }] });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('stale-parent.ts')).toBeNull();
    expect(screen.getByText('restored.ts')).toBeTruthy();
  });

  it('creates a new file, opens a file by clicking in the list, and selects a directory via the linked-folder button', async () => {
    const onFileSelect = vi.fn();
    const onOpenFolder = vi.fn();
    listDir.mockResolvedValueOnce({
      success: true,
      files: [{ name: 'README.md', isDirectory: false, path: '/home/user/vibe/README.md' }],
    });

    render(<Sidebar currentPath="/home/user/vibe" onFileSelect={onFileSelect} onOpenFolder={onOpenFolder} />);
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());

    // Clicking a file in the list opens it
    fireEvent.click(screen.getByText('README.md'));
    expect(onFileSelect).toHaveBeenCalledWith('/home/user/vibe/README.md');

    // New File
    fireEvent.click(screen.getByLabelText('New File'));
    expect(useEditorStore.getState().files).toHaveLength(1);
    expect(useEditorStore.getState().files[0].name).toBe('Untitled');

    // Linked-folder button opens directory picker and links project
    openFileDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/home/user/other-repo'] });
    fireEvent.click(screen.getByTitle(/Linked project:/));
    await waitFor(() => expect(onOpenFolder).toHaveBeenCalledWith('/home/user/other-repo'));
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/other-repo'));
  });
});
