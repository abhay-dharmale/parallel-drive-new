/**
 * ProPaywallModal.tsx
 *
 * Parallel Drive Pro Paywall Modal.
 * Offers Monthly, Yearly, and Lifetime tiers.
 * Fully compliant with Apple App Store Review Guidelines (Guideline 3.1.1 & 3.1.2)
 * and Google Play Billing requirements.
 */

import React, { useState, useEffect } from 'react';
import {
  Modal,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Linking,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, FontFamilies, Spacing, BorderRadius, Colors } from '../utils/tokens';
import {
  getProPackages,
  purchasePro,
  restorePurchases,
  resetProStatus,
  ProPackageOption,
} from '../services/purchaseService';
import AppIcon from './AppIcon';

interface Props {
  visible: boolean;
  onClose: () => void;
  onSuccess: () => void;
  onResetFree?: () => void;
}

export default function ProPaywallModal({
  visible,
  onClose,
  onSuccess,
  onResetFree,
}: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const [packages, setPackages] = useState<ProPackageOption[]>([]);
  const [selectedId, setSelectedId] = useState<'monthly' | 'yearly' | 'lifetime'>('yearly');
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    if (visible) {
      getProPackages().then(setPackages);
      setStatusMsg(null);
    }
  }, [visible]);

  const handlePurchase = async () => {
    const chosen = packages.find((p) => p.identifier === selectedId);
    if (!chosen) return;

    setLoading(true);
    setStatusMsg(null);
    try {
      const result = await purchasePro(chosen);
      if (result.success) {
        setStatusMsg('Parallel Drive Pro unlocked!');
        onSuccess();
        setTimeout(() => {
          onClose();
        }, 800);
      } else if (result.error) {
        setStatusMsg(result.error);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleRestore = async () => {
    setRestoring(true);
    setStatusMsg(null);
    try {
      const res = await restorePurchases();
      if (res.isPro) {
        setStatusMsg('Active Pro subscription restored!');
        onSuccess();
        setTimeout(() => {
          onClose();
        }, 800);
      } else {
        setStatusMsg('No previous Pro purchases found for this account.');
      }
    } catch {
      setStatusMsg('Failed to restore purchases.');
    } finally {
      setRestoring(false);
    }
  };

  const handleResetDemo = async () => {
    await resetProStatus();
    setStatusMsg('Reset to Free tier. Pro features locked for demo.');
    onResetFree?.();
    setTimeout(() => {
      onClose();
    }, 900);
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={[styles.container, { backgroundColor: isDark ? '#111827' : '#FFFFFF' }]}>
          {/* Header */}
          <View style={styles.header}>
            <TouchableOpacity
              onPress={onClose}
              style={{ position: 'absolute', top: 0, right: 0, padding: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Close Pro paywall"
            >
              <AppIcon name="close" size={20} color={colors.onSurface} />
            </TouchableOpacity>
            <View style={styles.proBadge}>
              <Text style={styles.proBadgeText}>PRO</Text>
            </View>
            <Text style={[styles.title, { color: colors.onSurface }]}>
              Parallel Drive Pro
            </Text>
            <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
              Drive in perfect sync with the world's largest music libraries
            </Text>
          </View>

          <ScrollView style={styles.content} showsVerticalScrollIndicator={false}>
            {/* Feature Highlights */}
            <View style={styles.features}>
              <View style={styles.featureRow}>
                <AppIcon name="music" size={22} color="#1DB954" style={{ marginRight: 12 }} />
                <View style={styles.featureTextContainer}>
                  <Text style={[styles.featureTitle, { color: colors.onSurface }]}>
                    Spotify Connect Sync
                  </Text>
                  <Text style={[styles.featureDesc, { color: colors.onSurfaceVariant }]}>
                    Full Spotify catalog in sync (requires Spotify Premium).
                  </Text>
                </View>
              </View>

              <View style={styles.featureRow}>
                <AppIcon name="play" size={22} color="#FF0000" style={{ marginRight: 12 }} />
                <View style={styles.featureTextContainer}>
                  <Text style={[styles.featureTitle, { color: colors.onSurface }]}>
                    YouTube Music Sync
                  </Text>
                  <Text style={[styles.featureDesc, { color: colors.onSurfaceVariant }]}>
                    Zero extra subscription needed; powered by official player.
                  </Text>
                </View>
              </View>

              <View style={styles.featureRow}>
                <AppIcon name="sparkles" size={22} color="#F59E0B" style={{ marginRight: 12 }} />
                <View style={styles.featureTextContainer}>
                  <Text style={[styles.featureTitle, { color: colors.onSurface }]}>
                    Driver Gold Accents & Badges
                  </Text>
                  <Text style={[styles.featureDesc, { color: colors.onSurfaceVariant }]}>
                    Exclusive gold driver aura and high-bitrate streaming.
                  </Text>
                </View>
              </View>
            </View>

            {/* Pricing Packages */}
            <View style={styles.packagesContainer}>
              {packages.map((pkg) => {
                const isSelected = selectedId === pkg.identifier;
                return (
                  <TouchableOpacity
                    key={pkg.identifier}
                    activeOpacity={0.8}
                    style={[
                      styles.packageCard,
                      {
                        borderColor: isSelected ? Colors.primary : isDark ? '#374151' : '#E5E7EB',
                        backgroundColor: isSelected
                          ? isDark
                            ? '#1E3A8A25'
                            : '#EFF6FF'
                          : isDark
                          ? '#1F2937'
                          : '#F9FAFB',
                      },
                    ]}
                    onPress={() => setSelectedId(pkg.identifier)}
                  >
                    {pkg.badge && (
                      <View style={styles.packageBadge}>
                        <Text style={styles.packageBadgeText}>{pkg.badge}</Text>
                      </View>
                    )}
                    <View style={styles.packageHeader}>
                      <Text
                        style={[
                          styles.packageName,
                          { color: isSelected ? Colors.primary : colors.onSurface },
                        ]}
                      >
                        {pkg.title}
                      </Text>
                      <Text style={[styles.packagePrice, { color: colors.onSurface }]}>
                        {pkg.priceString}
                      </Text>
                    </View>
                    <Text style={[styles.packagePeriod, { color: colors.onSurfaceVariant }]}>
                      {pkg.period}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {statusMsg && (
              <Text
                style={[
                  styles.statusMsg,
                  { color: statusMsg.includes('unlocked') || statusMsg.includes('restored') ? '#10B981' : '#EF4444' },
                ]}
              >
                {statusMsg}
              </Text>
            )}

            {/* Apple Mandatory Disclosures */}
            <Text style={[styles.disclosure, { color: colors.onSurfaceVariant }]}>
              Subscribers can cancel anytime in App Store or Google Play settings.
              Spotify API control requires an active Spotify Premium account.
            </Text>
          </ScrollView>

          {/* Action Buttons */}
          <View style={styles.footer}>
            <TouchableOpacity
              style={[styles.purchaseBtn, { opacity: loading ? 0.7 : 1 }]}
              activeOpacity={0.85}
              disabled={loading || restoring}
              onPress={handlePurchase}
            >
              {loading ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Text style={styles.purchaseBtnText}>
                  Unlock Parallel Drive Pro
                </Text>
              )}
            </TouchableOpacity>

            <View style={styles.footerLinks}>
              <TouchableOpacity
                disabled={loading || restoring}
                onPress={handleRestore}
              >
                {restoring ? (
                  <ActivityIndicator size="small" color={colors.onSurfaceVariant} />
                ) : (
                  <Text style={[styles.linkText, { color: colors.onSurfaceVariant }]}>
                    Restore Purchases
                  </Text>
                )}
              </TouchableOpacity>

              <Text style={{ color: colors.onSurfaceVariant }}>•</Text>

              <TouchableOpacity onPress={onClose}>
                <Text style={[styles.linkText, { color: colors.onSurfaceVariant }]}>
                  Keep Free Version
                </Text>
              </TouchableOpacity>

              <Text style={{ color: colors.onSurfaceVariant }}>•</Text>

              <TouchableOpacity onPress={handleResetDemo}>
                <Text style={[styles.linkText, { color: colors.cobalt }]}>
                  Reset Demo (Free)
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'flex-end',
  },
  container: {
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    paddingTop: Spacing.xl,
    paddingBottom: Spacing.xl,
    maxHeight: '85%',
  },
  header: {
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    marginBottom: Spacing.md,
  },
  proBadge: {
    backgroundColor: '#F59E0B',
    paddingHorizontal: Spacing.md,
    paddingVertical: 2,
    borderRadius: BorderRadius.full,
    marginBottom: Spacing.xs,
  },
  proBadgeText: {
    color: '#000000',
    fontFamily: FontFamilies.bodyBold,
    fontSize: 12,
    letterSpacing: 1,
  },
  title: {
    fontSize: 22,
    fontFamily: FontFamilies.headline,
    fontWeight: '700',
    marginBottom: 4,
  },
  subtitle: {
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 18,
    paddingHorizontal: Spacing.md,
  },
  content: {
    paddingHorizontal: Spacing.lg,
  },
  features: {
    marginVertical: Spacing.md,
    gap: Spacing.sm,
  },
  featureRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.sm,
  },
  featureIcon: {
    fontSize: 20,
    marginTop: 2,
  },
  featureTextContainer: {
    flex: 1,
  },
  featureTitle: {
    fontSize: 14,
    fontWeight: '600',
  },
  featureDesc: {
    fontSize: 12,
    marginTop: 1,
  },
  packagesContainer: {
    gap: Spacing.sm,
    marginVertical: Spacing.md,
  },
  packageCard: {
    borderRadius: BorderRadius.lg,
    borderWidth: 2,
    padding: Spacing.md,
    position: 'relative',
  },
  packageBadge: {
    position: 'absolute',
    top: -10,
    right: 12,
    backgroundColor: '#10B981',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: BorderRadius.sm,
  },
  packageBadgeText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '700',
  },
  packageHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  packageName: {
    fontSize: 16,
    fontWeight: '700',
  },
  packagePrice: {
    fontSize: 16,
    fontWeight: '700',
  },
  packagePeriod: {
    fontSize: 12,
    marginTop: 2,
  },
  statusMsg: {
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '600',
    marginVertical: Spacing.xs,
  },
  disclosure: {
    fontSize: 11,
    textAlign: 'center',
    lineHeight: 15,
    marginVertical: Spacing.sm,
    opacity: 0.8,
  },
  footer: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
  },
  purchaseBtn: {
    backgroundColor: Colors.primary,
    borderRadius: BorderRadius.md,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  purchaseBtnText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700',
  },
  footerLinks: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.md,
  },
  linkText: {
    fontSize: 13,
    textDecorationLine: 'underline',
  },
});
