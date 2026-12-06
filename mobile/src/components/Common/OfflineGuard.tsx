import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import type { NetworkState } from '../../hooks/useNetworkStatus';
import { colors } from '../../theme/colors';

interface OfflineGuardProps {
  networkState: NetworkState;
  panelName: string;
  children: React.ReactNode;
}

/**
 * Wraps remote-dependent panels. Shows a clean offline state
 * instead of letting connection errors propagate as ugly UI.
 */
export function OfflineGuard({ networkState, panelName, children }: OfflineGuardProps) {
  if (networkState === 'online' || networkState === 'checking') {
    return <>{children}</>;
  }

  return (
    <View style={styles.container}>
      <Text style={styles.icon}>📡</Text>
      <Text style={styles.title}>{panelName} — Offline</Text>
      <Text style={styles.desc}>
        Cannot reach the desktop server. Check that your phone
        is on the same network and the Vibe desktop app is running.
      </Text>
      <View style={styles.statusRow}>
        <View style={styles.statusDot} />
        <Text style={styles.statusText}>Waiting for connection...</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: colors.base,
    padding: 32,
    gap: 12,
  },
  icon: {
    fontSize: 36,
    opacity: 0.4,
  },
  title: {
    color: colors.text,
    fontSize: 16,
    fontWeight: '700',
  },
  desc: {
    color: colors.subtext0,
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 18,
    maxWidth: 280,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 8,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.yellow,
  },
  statusText: {
    color: colors.yellow,
    fontSize: 11,
    fontWeight: '600',
  },
});
