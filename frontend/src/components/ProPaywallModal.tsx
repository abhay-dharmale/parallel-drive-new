/**
 * ProPaywallModal.tsx
 *
 * Parallel Drive Pro paywall (PR #43, approved 2026-12-19):
 * any one member pays, the whole group (up to 5) rides free. Trip Pass prepaid tiers
 * (3-day ₹79 / 1-week ₹149, top-ups stack, no auto-renew),
 * Monthly ₹249, Yearly ₹999.
 * Checkout is Razorpay web checkout (UPI/cards) opened in the
 * browser; Pro unlocks only after our server verifies payment.
 * Web plans are one payment — no auto-renew, no trial. If the
 * backend says payments are unavailable, the sheet says so
 * honestly — never a fake checkout.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import { FontFamilies, Spacing, BorderRadius } from '../utils/tokens';
import {
  ProPackageOption,
  getProEntitlement,
  getProPackages,
  purchasePro,
  resetProStatus,
  restorePurchases,
} from '../services/purchaseService';
import { ProPackageId } from '../utils/tripPass';
import AppIcon from './AppIcon';

import { PRIVACY_URL, TERMS_URL } from '../utils/appLinks';

interface Props {
  visible: boolean;
  onClose: () => void;
  onSuccess: () => void;
  onResetFree?: () => void;
}

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export default function ProPaywallModal({
  visible,
  onClose,
  onSuccess,
  onResetFree,
}: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const [packages, setPackages] = useState<ProPackageOption[]>([]);
  const [available, setAvailable] = useState(false);
  const [selectedId, setSelectedId] = useState<ProPackageId>('trip_1w');
  const [loading, setLoading] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [statusOk, setStatusOk] = useState(false);
  const [alreadyProUntil, setAlreadyProUntil] = useState<number | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleClose = useCallback(() => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      onClose();
    }, 900);
  }, [onClose]);

  useEffect(() => {
    if (!visible) {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      return;
    }
    setStatusMsg(null);
    let cancelled = false;
    getProPackages().then((res) => {
      if (cancelled) return;
      setPackages(res.packages);
      setAvailable(res.available);
    });
    getProEntitlement().then((ent) => {
      if (!cancelled) setAlreadyProUntil(ent.isPro ? ent.expiresAtMs : null);
    });
    return () => {
      cancelled = true;
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [visible]);

  const selected = packages.find((p) => p.identifier === selectedId);
  // Web checkout needs no store package: the backend order call is
  // the availability check and answers honestly when paused.
  const canBuy = Boolean(selected) && !loading && !restoring;

  const handlePurchase = async () => {
    if (!selected || !canBuy) return;
    setLoading(true);
    setStatusMsg(null);
    try {
      const result = await purchasePro(selected);
      setStatusOk(result.kind === 'success');
      setStatusMsg(result.message);
      if (result.kind === 'success') {
        onSuccess();
        scheduleClose();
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
      setStatusOk(res.isPro);
      setStatusMsg(
        res.isPro
          ? 'Active Pro subscription restored!'
          : res.error ?? 'No previous Pro purchases found for this account.'
      );
      if (res.isPro) {
        onSuccess();
        scheduleClose();
      }
    } finally {
      setRestoring(false);
    }
  };

  const handleResetDemo = async () => {
    await resetProStatus();
    setStatusOk(true);
    setStatusMsg('Reset to Free tier (dev only).');
    onResetFree?.();
    scheduleClose();
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={[styles.container, { backgroundColor: colors.surface }]}>
          <View style={styles.header}>
            <TouchableOpacity
              onPress={onClose}
              style={styles.closeBtn}
              accessibilityRole="button"
              accessibilityLabel="Close Pro paywall"
            >
              <AppIcon name="close" size={20} color={colors.onSurface} />
            </TouchableOpacity>
            <View style={[styles.proBadge, { backgroundColor: colors.mint }]}>
              <Text style={[styles.proBadgeText, { color: colors.moss }]}>PRO</Text>
            </View>
            <Text style={[styles.title, { color: colors.onSurface }]}>Parallel Drive Pro</Text>
            <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
              One person pays, everyone in the drive rides free — up to 5
              cars. Spotify & YouTube music sync for the whole group; core
              driving together stays free for everyone.
            </Text>
            {alreadyProUntil != null && (
              <Text style={[styles.alreadyPro, { color: isDark ? colors.mint : colors.moss }]}>
                Pro is active until {fmtDate(alreadyProUntil)}. A Trip Pass top-up
                adds days on top.
              </Text>
            )}
          </View>

          <ScrollView style={styles.content} showsVerticalScrollIndicator={false}>
            {/* Plans — direct pick; Pro starts on verified payment */}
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
                        borderColor: isSelected ? colors.cobalt : colors.line,
                        backgroundColor: isSelected
                          ? colors.surfaceContainerHigh
                          : colors.surfaceContainer,
                      },
                    ]}
                    onPress={() => setSelectedId(pkg.identifier)}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: isSelected }}
                    accessibilityLabel={`${pkg.title}, ${pkg.priceString}, ${pkg.period}`}
                  >
                    {pkg.badge && (
                      <View style={[styles.packageBadge, { backgroundColor: colors.mint }]}>
                        <Text style={[styles.packageBadgeText, { color: colors.moss }]}>
                          {pkg.identifier === 'yearly' ? 'Best value' : pkg.badge}
                        </Text>
                      </View>
                    )}
                    <View style={styles.packageHeader}>
                      <Text style={[styles.packageName, { color: colors.onSurface }]}>
                        {pkg.title}
                      </Text>
                      <Text style={[styles.packagePrice, { color: colors.onSurface }]}>
                        {pkg.priceString}
                      </Text>
                    </View>
                    <Text style={[styles.packagePeriod, { color: colors.onSurfaceVariant }]}>
                      {pkg.identifier === 'monthly'
                        ? '30 days · one payment, no auto-renew'
                        : pkg.identifier === 'yearly'
                          ? '365 days · one payment, no auto-renew'
                          : pkg.period}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {!available && (
              <Text style={[styles.unavailable, { color: colors.onSurfaceVariant }]}>
                Secure web checkout (UPI, cards, netbanking) opens in your
                browser. Pro unlocks after our server verifies the payment —
                usually a few seconds. Everything free today stays free.
              </Text>
            )}

            <Text style={[styles.disclosure, { color: colors.onSurfaceVariant }]}>
              Every plan here is one payment with no auto-renew and no trial;
              access starts once payment is verified and top-ups add days on
              top. (Yearly bought through Google Play, where offered, includes
              a 7-day free trial and auto-renews there instead.) Nobody else
              in your group needs to pay. Spotify control needs each
              driver's own Spotify Premium.
            </Text>
            <View style={styles.legalRow}>
              <TouchableOpacity hitSlop={LINK_SLOP} accessibilityRole="link" onPress={() => Linking.openURL(TERMS_URL).catch(() => {})}>
                <Text style={[styles.linkText, { color: colors.onSurfaceVariant }]}>
                  Terms
                </Text>
              </TouchableOpacity>
              <Text style={{ color: colors.onSurfaceVariant }}>·</Text>
              <TouchableOpacity hitSlop={LINK_SLOP} accessibilityRole="link" onPress={() => Linking.openURL(PRIVACY_URL).catch(() => {})}>
                <Text style={[styles.linkText, { color: colors.onSurfaceVariant }]}>
                  Privacy
                </Text>
              </TouchableOpacity>
            </View>
          </ScrollView>

          <View style={styles.footer}>
            {statusMsg && (
              <Text
                style={[
                  styles.statusMsg,
                  { color: statusOk ? colors.success : colors.error },
                ]}
              >
                {statusMsg}
              </Text>
            )}

            <TouchableOpacity
              style={[
                styles.purchaseBtn,
                {
                  backgroundColor: canBuy ? colors.cobaltFill : colors.surfaceContainerHigh,
                  opacity: loading ? 0.7 : 1,
                },
              ]}
              activeOpacity={0.85}
              disabled={!canBuy}
              onPress={handlePurchase}
              accessibilityRole="button"
              accessibilityLabel={
                selected
                  ? `Buy ${selected.title} for ${selected.priceString}`
                  : 'Buy Pro'
              }
            >
              {loading ? (
                <ActivityIndicator color={isDark ? colors.ink : '#FFFFFF'} size="small" />
              ) : (
                <Text
                  style={[
                    styles.purchaseBtnText,
                    { color: canBuy ? '#FFFFFF' : colors.onSurfaceVariant },
                  ]}
                >
                  {selected
                    ? `Get ${selected.title} · ${selected.priceString}`
                    : 'Not available yet'}
                </Text>
              )}
            </TouchableOpacity>

            <View style={styles.footerLinks}>
              <TouchableOpacity hitSlop={LINK_SLOP} accessibilityRole="button" accessibilityLabel="Restore Purchases" disabled={loading || restoring} onPress={handleRestore}>
                {restoring ? (
                  <ActivityIndicator size="small" color={colors.onSurfaceVariant} />
                ) : (
                  <Text style={[styles.linkText, { color: colors.onSurfaceVariant }]}>
                    Restore Purchases
                  </Text>
                )}
              </TouchableOpacity>
              <Text style={{ color: colors.onSurfaceVariant }}>·</Text>
              <TouchableOpacity hitSlop={LINK_SLOP} accessibilityRole="button" onPress={onClose}>
                <Text style={[styles.linkText, { color: colors.onSurfaceVariant }]}>
                  Keep Free Version
                </Text>
              </TouchableOpacity>
              {__DEV__ && (
                <>
                  <Text style={{ color: colors.onSurfaceVariant }}>·</Text>
                  <TouchableOpacity onPress={handleResetDemo}>
                    <Text style={[styles.linkText, { color: colors.cobalt }]}>
                      Reset (dev)
                    </Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/** Small text links: 18dp of text, 44dp to touch. */
const LINK_SLOP = { top: 13, bottom: 13, left: 6, right: 6 };

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
  },
  container: {
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    paddingTop: Spacing.xl,
    paddingBottom: Spacing.xl,
    maxHeight: '92%',
  },
  header: {
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    marginBottom: Spacing.md,
  },
  closeBtn: { position: 'absolute', top: 0, right: 8, padding: 8 },
  proBadge: {
    paddingHorizontal: Spacing.md,
    paddingVertical: 2,
    borderRadius: BorderRadius.full,
    marginBottom: Spacing.xs,
  },
  proBadgeText: {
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
  alreadyPro: {
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
    marginTop: Spacing.xs,
    paddingHorizontal: Spacing.md,
  },
  content: { paddingHorizontal: Spacing.lg },
  packagesContainer: { gap: Spacing.sm, marginVertical: Spacing.md },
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
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: BorderRadius.sm,
  },
  packageBadgeText: { fontSize: 10, fontWeight: '700' },
  packageHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  packageName: { fontSize: 16, fontWeight: '700' },
  packagePrice: { fontSize: 16, fontWeight: '700' },
  packagePeriod: { fontSize: 12, marginTop: 2 },
  unavailable: {
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
    marginVertical: Spacing.xs,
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
    opacity: 0.85,
  },
  legalRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: Spacing.sm,
    marginBottom: Spacing.sm,
  },
  footer: { paddingHorizontal: Spacing.lg, paddingTop: Spacing.sm },
  purchaseBtn: {
    borderRadius: BorderRadius.md,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  purchaseBtnText: { fontSize: 16, fontWeight: '700' },
  footerLinks: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.md,
  },
  linkText: { fontSize: 13, textDecorationLine: 'underline' },
});
