import React, {
  createContext,
  useContext,
  useState,
  useRef,
  useCallback,
  useMemo,
  useEffect,
} from 'react';

export type NotificationPriority = 'low' | 'normal' | 'high' | 'critical';

export interface NotificationAction {
  label: string;
  onPress: () => void;
  style?: 'default' | 'cancel' | 'primary' | 'destructive';
}

export interface AppNotification {
  id: string; // unique eventId
  message: string;
  title?: string;
  type?: 'session' | 'location' | 'network' | 'destination' | 'music' | 'route' | 'app' | 'info';
  icon?: string;
  priority?: NotificationPriority;
  duration?: number; // ms before auto-dismiss (0 = indefinite)
  actions?: NotificationAction[];
  timestamp?: number;
  sourceUserId?: string;
  onPress?: () => void;
  targetTab?: 'drive' | 'music';
}

export type NavigationTarget = 'drive' | 'music' | 'route' | 'destination' | 'partner';

interface NotificationContextType {
  activeNotification: AppNotification | null;
  notify: (notification: AppNotification) => void;
  dismiss: (id?: string) => void;
  clearAll: () => void;
  registerNavigationHandler: (handler: (target: NavigationTarget) => void) => () => void;
  navigateToTarget: (target: NavigationTarget) => void;
}

const NotificationContext = createContext<NotificationContextType>({
  activeNotification: null,
  notify: () => {},
  dismiss: () => {},
  clearAll: () => {},
  registerNavigationHandler: () => () => {},
  navigateToTarget: () => {},
});

const PRIORITY_MAP: Record<NotificationPriority, number> = {
  critical: 4,
  high: 3,
  normal: 2,
  low: 1,
};

export function NotificationProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const [activeNotification, setActiveNotification] = useState<AppNotification | null>(null);
  const navigationHandlerRef = useRef<((target: NavigationTarget) => void) | null>(null);

  const registerNavigationHandler = useCallback((handler: (target: NavigationTarget) => void) => {
    navigationHandlerRef.current = handler;
    return () => {
      if (navigationHandlerRef.current === handler) {
        navigationHandlerRef.current = null;
      }
    };
  }, []);

  const navigateToTarget = useCallback((target: NavigationTarget) => {
    try {
      navigationHandlerRef.current?.(target);
    } catch (err) {
      console.warn('[NotificationContext] navigateToTarget error:', err);
    }
  }, []);

  // Queue of pending notifications sorted by priority
  const queueRef = useRef<AppNotification[]>([]);
  // Deduplication set: recent event IDs (max 150)
  const seenIdsRef = useRef<Set<string>>(new Set());
  // Active timer for auto-dismiss
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Stable ref to activeNotification so notify() doesn't need it as a dep
  const activeNotificationRef = useRef<AppNotification | null>(null);
  activeNotificationRef.current = activeNotification;

  const clearTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const showNext = useCallback(() => {
    clearTimer();
    if (queueRef.current.length === 0) {
      setActiveNotification(null);
      return;
    }

    // Sort queue by priority descending, then timestamp ascending
    queueRef.current.sort((a, b) => {
      const pDiff = (PRIORITY_MAP[b.priority ?? 'normal'] || 2) - (PRIORITY_MAP[a.priority ?? 'normal'] || 2);
      if (pDiff !== 0) return pDiff;
      return (a.timestamp ?? 0) - (b.timestamp ?? 0);
    });

    const next = queueRef.current.shift()!;
    setActiveNotification(next);

    const duration = next.duration ?? (next.actions && next.actions.length > 0 ? 6000 : 3500);
    if (duration > 0) {
      timerRef.current = setTimeout(() => {
        showNext();
      }, duration);
    }
  }, [clearTimer]);

  const dismiss = useCallback(
    (id?: string) => {
      if (id && activeNotificationRef.current?.id !== id) {
        // Remove from pending queue if present
        queueRef.current = queueRef.current.filter((n) => n.id !== id);
        return;
      }
      showNext();
    },
    [showNext]
  );

  // notify has NO dependency on activeNotification — uses ref instead.
  // This makes notify() stable across renders, preventing re-subscription chains.
  const notify = useCallback(
    (notification: AppNotification) => {
      const eventId = notification.id;

      // ── Deduplication: never process the same eventId twice ──────
      if (seenIdsRef.current.has(eventId)) {
        return;
      }
      seenIdsRef.current.add(eventId);
      if (seenIdsRef.current.size > 200) {
        // Prune older half of seen set
        const arr = Array.from(seenIdsRef.current);
        seenIdsRef.current = new Set(arr.slice(arr.length - 100));
      }

      const item: AppNotification = {
        ...notification,
        timestamp: notification.timestamp ?? Date.now(),
        priority: notification.priority ?? 'normal',
      };

      const current = activeNotificationRef.current;

      // If nothing is showing right now, show immediately
      if (!current) {
        clearTimer();
        setActiveNotification(item);
        const duration = item.duration ?? (item.actions && item.actions.length > 0 ? 6000 : 3500);
        if (duration > 0) {
          timerRef.current = setTimeout(() => {
            showNext();
          }, duration);
        }
        return;
      }

      // If currently showing a low-priority notification and incoming is critical, supersede
      const currentPriorityVal = PRIORITY_MAP[current.priority ?? 'normal'] || 2;
      const incomingPriorityVal = PRIORITY_MAP[item.priority ?? 'normal'] || 2;

      if (incomingPriorityVal >= 4 && currentPriorityVal < 3) {
        // Put the superseded back into queue
        queueRef.current.unshift(current);
        clearTimer();
        setActiveNotification(item);
        const duration = item.duration ?? 6000;
        if (duration > 0) {
          timerRef.current = setTimeout(() => {
            showNext();
          }, duration);
        }
        return;
      }

      // Otherwise bound queue and add it
      if (queueRef.current.length >= 25) {
        queueRef.current.shift();
      }
      queueRef.current.push(item);
    },
    [clearTimer, showNext]  // No dependency on activeNotification — uses ref
  );

  const clearAll = useCallback(() => {
    clearTimer();
    queueRef.current = [];
    setActiveNotification(null);
  }, [clearTimer]);

  useEffect(() => {
    return () => {
      clearTimer();
    };
  }, [clearTimer]);

  const value = useMemo(
    () => ({
      activeNotification,
      notify,
      dismiss,
      clearAll,
      registerNavigationHandler,
      navigateToTarget,
    }),
    [activeNotification, notify, dismiss, clearAll, registerNavigationHandler, navigateToTarget]
  );

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
}

export function useNotification(): NotificationContextType {
  return useContext(NotificationContext);
}
