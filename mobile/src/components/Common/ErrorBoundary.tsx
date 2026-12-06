import React from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet } from 'react-native';
import { colors } from '../../theme/colors';

interface ErrorBoundaryProps {
  /** Label of the area being guarded (shown in the fallback). */
  panelName: string;
  /**
   * When this value changes the boundary resets — pass the active route so navigating to a
   * different panel clears a previous crash instead of stranding the user on the error card.
   */
  resetKey?: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches render/lifecycle errors in a panel subtree and shows a recovery card with the
 * message + a "Try again" reset, instead of letting one panel crash unmount the whole app
 * (React Native's default for an uncaught render error is a blank red/again-white screen).
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Surface to the dev console; no remote telemetry (local-first, no external calls).
    console.error(`[ErrorBoundary:${this.props.panelName}]`, error, info.componentStack);
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private reset = (): void => this.setState({ error: null });

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <View style={styles.container}>
        <Text style={styles.icon}>{'⚠️'}</Text>
        <Text style={styles.title}>{this.props.panelName} crashed</Text>
        <Text style={styles.desc}>
          Something went wrong rendering this panel. The rest of the app is still running.
        </Text>
        <ScrollView style={styles.errorBox} contentContainerStyle={styles.errorBoxContent}>
          <Text style={styles.errorText}>{error.message || String(error)}</Text>
        </ScrollView>
        <TouchableOpacity style={styles.retryBtn} onPress={this.reset}>
          <Text style={styles.retryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }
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
  icon: { fontSize: 36, opacity: 0.5 },
  title: { color: colors.text, fontSize: 16, fontWeight: '700' },
  desc: {
    color: colors.subtext0,
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 18,
    maxWidth: 280,
  },
  errorBox: {
    maxHeight: 120,
    alignSelf: 'stretch',
    backgroundColor: colors.mantle,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: colors.surface0,
  },
  errorBoxContent: { padding: 10 },
  errorText: { color: colors.red, fontSize: 11, fontFamily: 'monospace' },
  retryBtn: {
    marginTop: 4,
    paddingVertical: 8,
    paddingHorizontal: 20,
    borderRadius: 6,
    backgroundColor: colors.mauve,
  },
  retryText: { color: colors.crust, fontSize: 13, fontWeight: '700' },
});
