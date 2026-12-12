import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { Colors, Typography, Spacing, BorderRadius } from '../utils/tokens';
import BrandLogo from './BrandLogo';

interface State {
  hasError: boolean;
  errorMessage?: string;
  errorStack?: string;
  resetKey: number;
}

function sanitizeErrorMessage(msg?: string): string {
  if (!msg) return '';
  return msg
    .replace(/Bearer\s+[A-Za-z0-9\-_.]+/gi, 'Bearer [REDACTED]')
    .replace(/sb_[a-zA-Z0-9_\-]+/gi, '[REDACTED_KEY]')
    .replace(/eyJ[A-Za-z0-9\-_.]+/g, '[REDACTED_JWT]');
}

export default class ErrorBoundary extends React.Component<React.PropsWithChildren, State> {
  state: State = { hasError: false, resetKey: 0 };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      errorMessage: sanitizeErrorMessage(error?.message),
      errorStack: error?.stack ?? '',
      resetKey: 0,
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Always log to native console — visible in Metro and adb logcat
    console.error(
      '[ErrorBoundary] Caught exception:\n' +
      'MESSAGE: ' + (error?.message ?? 'unknown') + '\n' +
      'STACK: ' + (error?.stack ?? 'none') + '\n' +
      'COMPONENT STACK: ' + (info?.componentStack ?? 'none')
    );
  }

  handleReset = (): void => {
    // Attempt safe cleanup of background resources
    try {
      const locationService = require('../services/locationService');
      void locationService.stopLocationTracking?.();
    } catch {}
    try {
      const audioService = require('../services/audioPlayerService');
      audioService.unloadAudio?.();
    } catch {}

    // Increment resetKey to force unmount & fresh remount of the entire subtree
    this.setState((prev) => ({
      hasError: false,
      errorMessage: undefined,
      errorStack: undefined,
      resetKey: prev.resetKey + 1,
    }));
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return (
        <React.Fragment key={this.state.resetKey}>
          {this.props.children}
        </React.Fragment>
      );
    }

    return (
      <View style={styles.container}>
        <BrandLogo size={68} showWordmark={false} animated={false} />
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.body}>
          Parallel Drive hit an unexpected problem. Your drive data is still private.
        </Text>
        {__DEV__ && this.state.errorMessage ? (
          <View style={styles.debugBox}>
            <Text style={styles.debugTitle}>Debug Details (Dev Only):</Text>
            <Text style={styles.debugText} numberOfLines={4}>
              {this.state.errorMessage}
            </Text>
          </View>
        ) : null}
        <TouchableOpacity
          onPress={this.handleReset}
          activeOpacity={0.85}
          style={styles.button}
          accessibilityRole="button"
          accessibilityLabel="Reload the app"
        >
          <Text style={styles.buttonText}>Reload</Text>
        </TouchableOpacity>
      </View>
    );
  }
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.xl,
  },
  title: {
    ...Typography.headlineLg,
    color: Colors.onBackground,
    marginTop: Spacing.xl,
    marginBottom: Spacing.sm,
    textAlign: 'center',
  },
  body: {
    ...Typography.bodyMd,
    color: Colors.onSurfaceVariant,
    textAlign: 'center',
    maxWidth: 320,
    lineHeight: 22,
  },
  button: {
    marginTop: Spacing.xl,
    paddingHorizontal: Spacing.xxl,
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.xl,
    backgroundColor: Colors.primary,
  },
  buttonText: {
    ...Typography.labelLg,
    color: Colors.onPrimary,
  },
  debugBox: {
    marginTop: Spacing.lg,
    padding: Spacing.md,
    borderRadius: BorderRadius.md,
    backgroundColor: 'rgba(186, 26, 26, 0.08)',
    maxWidth: 340,
    borderWidth: 1,
    borderColor: 'rgba(186, 26, 26, 0.2)',
  },
  debugTitle: {
    ...Typography.labelMd,
    color: Colors.error,
    fontWeight: '700',
    marginBottom: 4,
  },
  debugText: {
    ...Typography.bodySm,
    color: Colors.onSurface,
    fontSize: 11,
    lineHeight: 16,
  },
});
