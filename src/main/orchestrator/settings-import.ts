import { saveConfig } from '../ipc/shared';

/** Providers are already saved and active. Report a partial import explicitly
 * instead of rolling back settings that chat handlers can already read. */
export function finishProviderImport(legacy?: Record<string, string>) {
  try {
    if (legacy) saveConfig(legacy);
    return { success: true };
  } catch {
    return { success: false, error: 'Provider settings were applied, but the legacy config could not be saved. Check permissions on ~/.vibe_config.json.' };
  }
}
