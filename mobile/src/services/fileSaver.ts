import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

/**
 * Save a file's content to device storage via the system share sheet.
 * On Android, this opens the native "Save to" dialog allowing the user
 * to choose Downloads, Google Drive, etc.
 *
 * Flow: write to temp file → open share sheet → user picks destination.
 */
export async function saveFileToDevice(
  fileName: string,
  content: string,
): Promise<{ success: boolean; error?: string }> {
  try {
    // Write to a temp location first
    const tempPath = `${Paths.cache.uri}/${fileName}`;
    const tempFile = new File(tempPath);
    tempFile.write(content);

    // Check if sharing is available (won't be on some emulators)
    const available = await Sharing.isAvailableAsync();
    if (!available) {
      return { success: false, error: 'Sharing not available on this device' };
    }

    // Open native share sheet — user can "Save to Files", share via apps, etc.
    await Sharing.shareAsync(tempPath, {
      mimeType: getMimeType(fileName),
      dialogTitle: `Save ${fileName}`,
    });

    return { success: true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function getMimeType(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() || '';
  const mimeMap: Record<string, string> = {
    ts: 'text/typescript',
    tsx: 'text/typescript',
    js: 'text/javascript',
    jsx: 'text/javascript',
    py: 'text/x-python',
    go: 'text/x-go',
    rs: 'text/x-rust',
    json: 'application/json',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    md: 'text/markdown',
    html: 'text/html',
    css: 'text/css',
    sh: 'text/x-shellscript',
    sql: 'text/x-sql',
    txt: 'text/plain',
  };
  return mimeMap[ext] || 'text/plain';
}
