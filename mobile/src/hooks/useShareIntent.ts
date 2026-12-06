import { useEffect } from 'react';
import { Linking } from 'react-native';
import { File } from 'expo-file-system';
import { useEditorStore } from '../stores/editorStore';

function getNameFromUri(uri: string): string {
  const cleaned = uri.replace(/\/+$/, '');
  const lastSegment = cleaned.split('/').pop() || 'shared-file';
  try {
    return decodeURIComponent(lastSegment);
  } catch {
    return lastSegment;
  }
}

/**
 * Handles incoming share intents (files shared from other apps).
 * On Android, when another app shares a file with Vibe Mobile,
 * it arrives as a content:// URI via deep linking.
 */
export function useShareIntent() {
  const addFile = useEditorStore(s => s.addFile);

  useEffect(() => {
    async function handleUrl(url: string) {
      if (!url) return;

      try {
        const file = new File(url);
        if (!file.exists) {
          console.warn('Shared file does not exist:', url);
          return;
        }

        const name = getNameFromUri(url);
        const content = await file.text();

        addFile({
          name,
          path: url,
          content,
          language: '',
          isModified: false,
        });
      } catch (err) {
        console.warn('Failed to open shared file:', err);
      }
    }

    // Handle URL that launched the app
    Linking.getInitialURL().then((url) => {
      if (url) handleUrl(url);
    });

    // Handle URLs while app is running
    const sub = Linking.addEventListener('url', (event) => {
      handleUrl(event.url);
    });

    return () => sub.remove();
  }, [addFile]);
}
