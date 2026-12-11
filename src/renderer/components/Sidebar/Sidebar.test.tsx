// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Sidebar from './Sidebar';
import { useEditorStore } from '../../stores/editorStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

describe('Sidebar Explorer toolbar', () => {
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

  it('renders toolbar in order: folder-button | Back | Parent Directory | New File | Open File | Open Directory', async () => {
    const { container } = render(
      <Sidebar currentPath="/home/user/vibe" onFileSelect={vi.fn()} onOpenFolder={vi.fn()} />,
    );

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/vibe'));

    const toolbar = container.querySelector('.flex.items-center.gap-1.px-2');
    expect(toolbar).not.toBeNull();
    const buttons = Array.from(toolbar!.querySelectorAll('button'));
    expect(buttons).toHaveLength(6);

    expect(buttons[0].textContent).toContain('vibe');
    expect(buttons[1].getAttribute('aria-label')).toBe('Back');
    expect(buttons[2].getAttribute('aria-label')).toBe('Parent Directory');
    expect(buttons[3].getAttribute('aria-label')).toBe('New File');
    expect(buttons[4].getAttribute('aria-label')).toBe('Open File');
    expect(buttons[5].getAttribute('aria-label')).toBe('Open Directory');
  });

  it('navigates up to parent directory and back via history', async () => {
    render(<Sidebar currentPath="/home/user/vibe" onFileSelect={vi.fn()} onOpenFolder={vi.fn()} />);

    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/vibe'));

    const backBtn = screen.getByLabelText('Back') as HTMLButtonElement;
    const upBtn = screen.getByLabelText('Parent Directory') as HTMLButtonElement;

    expect(backBtn.disabled).toBe(true);
    expect(upBtn.disabled).toBe(false);

    fireEvent.click(upBtn);
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user'));
    expect(backBtn.disabled).toBe(false);

    fireEvent.click(backBtn);
    await waitFor(() => expect(listDir).toHaveBeenLastCalledWith('/home/user/vibe'));
    expect(backBtn.disabled).toBe(true);
  });

  it('creates a new file, opens a file, and selects a directory', async () => {
    const onFileSelect = vi.fn();
    const onOpenFolder = vi.fn();

    render(<Sidebar currentPath="/home/user/vibe" onFileSelect={onFileSelect} onOpenFolder={onOpenFolder} />);
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/vibe'));

    // New File
    fireEvent.click(screen.getByLabelText('New File'));
    expect(useEditorStore.getState().files).toHaveLength(1);
    expect(useEditorStore.getState().files[0].name).toBe('Untitled');

    // Open File
    openFileDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/home/user/vibe/README.md'] });
    fireEvent.click(screen.getByLabelText('Open File'));
    await waitFor(() => expect(onFileSelect).toHaveBeenCalledWith('/home/user/vibe/README.md'));

    // Folder button on the left opens directory picker and links project
    openFileDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/home/user/other-repo'] });
    fireEvent.click(screen.getByTitle(/Linked project:/));
    await waitFor(() => expect(onOpenFolder).toHaveBeenCalledWith('/home/user/other-repo'));
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('/home/user/other-repo'));
  });
});
