/**
 * biometric — device biometric/passcode gate for high-trust actions (the darkwarden
 * kill-switch in C3, identity access). Backed by expo-local-authentication (Face ID /
 * fingerprint / device passcode). Fails CLOSED: if no biometric is available/enrolled, a
 * high-trust action is denied rather than silently allowed.
 */
import * as LocalAuthentication from 'expo-local-authentication';

export async function requireBiometric(reason: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const hasHardware = await LocalAuthentication.hasHardwareAsync();
    const enrolled = await LocalAuthentication.isEnrolledAsync();
    if (!hasHardware || !enrolled) {
      return { ok: false, error: 'No biometric/passcode enrolled — this high-trust action is blocked.' };
    }
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: reason,
      requireConfirmation: true,
      cancelLabel: 'Cancel',
    });
    return result.success ? { ok: true } : { ok: false, error: 'Authentication cancelled/failed.' };
  } catch (err: unknown) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
