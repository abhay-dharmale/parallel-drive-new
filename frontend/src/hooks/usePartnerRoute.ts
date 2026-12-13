/**
 * usePartnerRoute — the ONE fetch lifecycle for both partner map
 * modes (PR #33, audit §4 step 1). Meet and their-route used to be
 * two hand-rolled effects whose divergences (error state vs none,
 * clear-on-exit vs not, throttle vs not, connected gate vs not)
 * became defects D2/D6/D15. Now they are parameterisations:
 *
 *   meet   — my route to the partner, via them when a destination
 *            is set (partnerPoint 'via' / 'destination', purpose
 *            'meet'); needs my fix + partner fix.
 *   theirs — partner's route to the destination (partnerPoint
 *            'origin', purpose 'partner'); needs partner fix +
 *            destination.
 *
 * Guarantees: generation token (a superseded fetch can never apply
 * or clear the loading flag, D5/L2), trailing-edge throttle (D6),
 * error state + backoff auto-retry + manual retry (D2), fetched-for
 * tag (D4), staleness gate — no routing to a ghost (D3), clear +
 * cancel on exit/unmount/partner change (D15/L6), no fetching while
 * `enabled` is false (background / music tab / modal, D13) with an
 * immediate catch-up fetch on re-enable.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchDrivingRoute,
  cancelPendingRouteRequest,
  RouteResult,
} from '../services/routingService';
import {
  decidePartnerRouteFetch,
  makeFetchedFor,
  partnerFreshness,
  retryDelayMs,
  tagMatchesDestination,
  DestinationLike,
  FetchedFor,
  LatLng,
  PartnerRouteStatus,
} from '../utils/partnerRoute';

export interface UsePartnerRouteArgs {
  mode: 'meet' | 'theirs';
  /** This mode is the active partnerMapMode. */
  active: boolean;
  /** Fetching allowed right now (foreground + visible/guiding). */
  enabled: boolean;
  myLocation: (LatLng & { accuracy?: number | null }) | null;
  partnerLocation: LatLng | null;
  partnerLastFixAt: number | null;
  /** Identity guard: a different partner resets the machine. */
  partnerId: string | null;
  destination: DestinationLike | null;
  /** 1s freshness tick from the screen so staleness is live. */
  now: number;
}

export interface UsePartnerRouteResult {
  status: PartnerRouteStatus;
  route: RouteResult | null;
  fetchedFor: FetchedFor | null;
  /** Route numbers may be quoted for the current destination. */
  tagCurrent: boolean;
  loading: boolean;
  retry: () => void;
}

export function usePartnerRoute(args: UsePartnerRouteArgs): UsePartnerRouteResult {
  const { mode, active, enabled, destination, partnerLastFixAt, now } = args;
  const [route, setRoute] = useState<RouteResult | null>(null);
  const [fetchedFor, setFetchedFor] = useState<FetchedFor | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const generationRef = useRef(0);
  const lastSuccessRef = useRef<FetchedFor | null>(null);
  const failuresRef = useRef(0);
  const trailingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputsRef = useRef(args);
  inputsRef.current = args;
  const wasEnabledRef = useRef(enabled);
  const inFlightRef = useRef<{ generation: number; destKey: string } | null>(null);
  const lastAttemptRef = useRef(0);

  const purpose = mode === 'meet' ? 'meet' : 'partner';

  const clearTimers = useCallback(() => {
    if (trailingTimerRef.current) clearTimeout(trailingTimerRef.current);
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    trailingTimerRef.current = null;
    retryTimerRef.current = null;
  }, []);

  const reset = useCallback(() => {
    generationRef.current += 1;
    clearTimers();
    cancelPendingRouteRequest(purpose);
    lastSuccessRef.current = null;
    failuresRef.current = 0;
    inFlightRef.current = null;
    lastAttemptRef.current = 0;
    setRoute(null);
    setFetchedFor(null);
    setLoading(false);
    setError(false);
  }, [clearTimers, purpose]);

  const runFetch = useCallback(
    (force: boolean) => {
      const input = inputsRef.current;
      if (!input.active || !input.enabled) return;
      const partner = input.partnerLocation;
      const me = input.myLocation;
      const dest = input.destination;
      if (!partner) return;
      if (mode === 'meet' && !me) return;
      if (mode === 'theirs' && !dest) return;
      // Staleness gate: never route to a ghost (D3). 'stale' (15-60s)
      // still routes — the chip says last-seen — beyond that we pause.
      const fresh = partnerFreshness(input.partnerLastFixAt, Date.now());
      if (fresh === 'paused' || fresh === 'offline' || fresh === 'none') return;

      const decision = decidePartnerRouteFetch({
        mode,
        last: lastSuccessRef.current,
        me,
        partner,
        destination: dest,
        now: Date.now(),
        force,
        myAccuracyMeters: me?.accuracy,
      });
      if (decision.action === 'skip') return;
      if (decision.action === 'wait') {
        // Trailing edge (D6): one timer, re-evaluated with the
        // latest inputs when the throttle expires.
        if (trailingTimerRef.current) clearTimeout(trailingTimerRef.current);
        trailingTimerRef.current = setTimeout(() => {
          trailingTimerRef.current = null;
          runFetch(false);
        }, decision.retryInMs);
        return;
      }

      const destKey = dest ? `${dest.lat},${dest.lng}` : 'partner';
      if (!force && inFlightRef.current && inFlightRef.current.destKey === destKey) {
        return; // same journey already fetching; GPS ticks must not restart it
      }
      if (
        !force &&
        failuresRef.current > 0 &&
        Date.now() - lastAttemptRef.current < retryDelayMs(failuresRef.current)
      ) {
        return; // backing off; the retry timer owns the next attempt
      }
      lastAttemptRef.current = Date.now();
      const generation = ++generationRef.current;
      inFlightRef.current = { generation, destKey };
      const origin: LatLng =
        mode === 'meet'
          ? { latitude: me!.latitude, longitude: me!.longitude }
          : { latitude: partner.latitude, longitude: partner.longitude };
      const partnerPoint = { latitude: partner.latitude, longitude: partner.longitude };
      setLoading(true);
      const request =
        mode === 'theirs'
          ? fetchDrivingRoute(origin, { latitude: dest!.lat, longitude: dest!.lng }, {
              purpose: 'partner',
              partnerPoint: 'origin',
            })
          : dest
            ? fetchDrivingRoute(
                origin,
                { latitude: dest.lat, longitude: dest.lng },
                {
                  purpose: 'meet',
                  via: { latitude: partnerPoint.latitude, longitude: partnerPoint.longitude },
                  partnerPoint: 'via' as const,
                }
              )
            : fetchDrivingRoute(origin, partnerPoint, {
                purpose: 'meet',
                partnerPoint: 'destination' as const,
              });

      request
        .then((res) => {
          if (generation !== generationRef.current) return; // superseded (D5)
          if (res) {
            const tag = makeFetchedFor({
              mode,
              origin,
              partner: partnerPoint,
              destination: dest,
              fetchedAt: Date.now(),
            });
            lastSuccessRef.current = tag;
            failuresRef.current = 0;
            setRoute(res);
            setFetchedFor(tag);
            setError(false);
          } else {
            failuresRef.current += 1;
            setError(true);
            // Keep the old route ONLY if it still describes the
            // current destination; a mislabelled journey is worse
            // than none (D4).
            if (!tagMatchesDestination(lastSuccessRef.current, inputsRef.current.destination)) {
              lastSuccessRef.current = null;
              setRoute(null);
              setFetchedFor(null);
            }
            // Auto-retry with backoff while the mode stays active
            // and visible (D2) — no eternal Loading, no tap needed.
            if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
            retryTimerRef.current = setTimeout(() => {
              retryTimerRef.current = null;
              runFetch(true);
            }, retryDelayMs(failuresRef.current));
          }
        })
        .catch(() => {
          if (generation !== generationRef.current) return;
          failuresRef.current += 1;
          setError(true);
          if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            runFetch(true);
          }, retryDelayMs(failuresRef.current));
        })
        .finally(() => {
          // Only the current generation may clear loading (L2).
          if (inFlightRef.current?.generation === generation) inFlightRef.current = null;
          if (generation === generationRef.current) setLoading(false);
        });
    },
    [mode]
  );

  const retry = useCallback(() => {
    failuresRef.current = 0;
    runFetch(true);
  }, [runFetch]);

  // Exit / partner change / unmount: clear + cancel (D15). Re-entry
  // therefore always fetches fresh — no stale-within-throttle route
  // and no persisted failure (cases #19/#25).
  const partnerIdRef = useRef(args.partnerId);
  useEffect(() => {
    if (!active) {
      reset();
      return;
    }
    if (partnerIdRef.current !== args.partnerId) {
      partnerIdRef.current = args.partnerId;
      reset();
    }
  }, [active, args.partnerId, reset]);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      clearTimers();
      cancelPendingRouteRequest(purpose);
    };
  }, [clearTimers, purpose]);

  // Main evaluation: runs whenever an input that can change the
  // decision moves. Re-enabling (foreground / tab return) forces a
  // catch-up fetch so a paused journey never presents as current.
  useEffect(() => {
    if (!active) return;
    const justEnabled = enabled && !wasEnabledRef.current;
    wasEnabledRef.current = enabled;
    if (!enabled) {
      // Pause unseen fetching (D13): cancel in-flight + timers; the
      // route stays but the screen marks it stale while paused.
      generationRef.current += 1;
      clearTimers();
      cancelPendingRouteRequest(purpose);
      setLoading(false);
      return;
    }
    runFetch(justEnabled);
  }, [
    active,
    enabled,
    args.myLocation,
    args.partnerLocation,
    destination,
    partnerLastFixAt,
    runFetch,
    clearTimers,
    purpose,
  ]);

  const freshness = partnerFreshness(partnerLastFixAt, now);
  const tagCurrent = tagMatchesDestination(fetchedFor, destination);
  let status: PartnerRouteStatus = 'idle';
  if (active) {
    if (freshness === 'paused' || freshness === 'offline') status = 'stale';
    else if (error && !route) status = 'error';
    else if (loading && !route) status = 'loading';
    else if (route && tagCurrent) status = 'ready';
    else if (route && !tagCurrent) status = 'loading';
    else if (error) status = 'error';
    else status = 'loading';
  }

  return { status, route, fetchedFor, tagCurrent, loading, retry };
}
