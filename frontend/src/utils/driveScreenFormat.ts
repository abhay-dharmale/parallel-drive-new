/**
 * driveScreenFormat.ts — pure formatting for the redesigned drive
 * screen (PR #39, user-approved mockup 2026-12-14).
 *
 * Pure logic only: no React, no network. Every string the new
 * destination / partner cards and the on-map route time labels show
 * is derived here so the unit tests can pin the honesty rules:
 * arrival is now + route duration, via-road only when the route
 * actually carries one, partner arrival/gap only when a real
 * partner-route duration exists — never invented numbers.
 */

export interface RouteLike {
  durationSeconds: number;
  distanceMeters: number;
  summary?: string | null;
  title?: string | null;
}

/** Whole minutes, never below 1 for a real route. */
export function routeMinutes(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return 0;
  return Math.max(1, Math.round(durationSeconds / 60));
}

/** "38 min" / "1 h 5 min" / "2 h". */
export function formatRouteDuration(durationSeconds: number): string {
  const mins = routeMinutes(durationSeconds);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/**
 * On-map route label: the selected route carries distance too
 * ("38 min · 15.8 km"), alternates stay time-only ("41 min") so the
 * map stays readable and the selected line is unmistakable.
 */
export function routeBadgeLabel(route: RouteLike, isSelected: boolean): string {
  const time = formatRouteDuration(route.durationSeconds);
  if (!isSelected) return time;
  return `${time} · ${(route.distanceMeters / 1000).toFixed(1)} km`;
}

/** "11:28 PM" for now + duration. */
export function formatArrivalTime(nowMs: number, durationSeconds: number): string {
  const at = new Date(nowMs + Math.max(0, durationSeconds) * 1000);
  let hours = at.getHours();
  const minutes = at.getMinutes().toString().padStart(2, '0');
  const suffix = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return `${hours}:${minutes} ${suffix}`;
}

/**
 * Via-road from the route summary ("Via Mumbai–Pune Hwy" → the road).
 * Returns null for generic summaries ("Fastest", "Alt 1", …) so the
 * card omits the segment instead of dressing up a label as a road.
 */
export function viaRoad(route: RouteLike | null | undefined): string | null {
  const summary = route?.summary?.trim();
  if (!summary) return null;
  const match = /^via\s+(.+)$/i.exec(summary);
  if (!match) return null;
  const road = match[1].trim();
  return road.length > 0 ? road : null;
}

/**
 * Destination card subtitle: "38 min · arrive 11:28 PM · via <road>".
 * Segments drop out honestly when their data is missing.
 */
export function destinationSubtitle(args: {
  route: RouteLike | null;
  nowMs: number;
  updating?: boolean;
  viaPartnerName?: string | null;
}): string {
  if (args.updating) return 'Updating route…';
  if (!args.route) return 'Route unavailable';
  const parts = [
    formatRouteDuration(args.route.durationSeconds),
    `arrive ${formatArrivalTime(args.nowMs, args.route.durationSeconds)}`,
  ];
  if (args.viaPartnerName) {
    parts.push(`via ${args.viaPartnerName}`);
  } else {
    const road = viaRoad(args.route);
    if (road) parts.push(`via ${road}`);
  }
  return parts.join(' · ');
}

export function formatGapDistance(distanceMeters: number | null): string | null {
  if (distanceMeters == null || !Number.isFinite(distanceMeters)) return null;
  if (distanceMeters < 25) return 'Together · <25 m';
  // Bucketed (nearest 5m/10m) so digits only change at bucket edges,
  // not on every GPS fix — the anti-flicker contract from PR #21.
  const bucketed =
    distanceMeters < 100
      ? Math.round(distanceMeters / 5) * 5
      : distanceMeters < 1000
        ? Math.round(distanceMeters / 10) * 10
        : distanceMeters;
  if (bucketed < 1000) return `${bucketed} m away`;
  return `${(bucketed / 1000).toFixed(1)} km away`;
}

/**
 * Partner card subtitle. With a real partner-route duration AND my
 * own duration it can say who arrives when and by how much
 * ("1.2 km away · arrives 11:34 PM · +6 min" — positive gap means
 * the partner arrives after me). Without them it shows distance
 * only; it never guesses a gap from straight-line distance.
 */
export function partnerSubtitle(args: {
  distanceMeters: number | null;
  partnerDurationSeconds: number | null;
  myDurationSeconds: number | null;
  nowMs: number;
  staleLabel?: string | null;
}): string {
  const parts: string[] = [];
  const distance = formatGapDistance(args.distanceMeters);
  if (distance) parts.push(distance);
  if (
    args.partnerDurationSeconds != null &&
    args.partnerDurationSeconds > 0
  ) {
    parts.push(
      `arrives ${formatArrivalTime(args.nowMs, args.partnerDurationSeconds)}`
    );
    if (args.myDurationSeconds != null && args.myDurationSeconds > 0) {
      const gapMin = Math.round(
        (args.partnerDurationSeconds - args.myDurationSeconds) / 60
      );
      if (gapMin !== 0) {
        parts.push(gapMin > 0 ? `+${gapMin} min` : `${gapMin} min`);
      } else {
        parts.push('same time as you');
      }
    }
  }
  if (args.staleLabel) parts.push(args.staleLabel);
  return parts.length > 0 ? parts.join(' · ') : 'Location updating…';
}

/** Approved T3 button treatment (user pick, 2026-12-14): soft
 *  transparent sage wash, white text. Buttons ONLY — the app theme
 *  (navy surfaces, blue route, vibe colours) is untouched. */
export const SAGE_WASH_BUTTON = {
  backgroundColor: 'rgba(154,167,155,0.22)',
  borderColor: 'rgba(154,167,155,0.3)',
  borderWidth: 1,
  color: '#FFFFFF',
} as const;

export const GHOST_BUTTON = {
  backgroundColor: 'rgba(255,255,255,0.04)',
  borderColor: 'rgba(255,255,255,0.12)',
  borderWidth: 1,
  color: '#FFFFFF',
} as const;

/**
 * PR #41 light-mode variants. The approved T3 treatment (sage wash +
 * white text) was designed on the dark navy card; on a white light
 * card white text on a 22% sage wash is unreadable. Dark values are
 * byte-identical to the approved constants; light keeps the same
 * transparent sage idea with ink text and a firmer wash/border.
 */
export function sageWashButton(isDark: boolean) {
  return isDark
    ? SAGE_WASH_BUTTON
    : {
        backgroundColor: 'rgba(95,125,102,0.16)',
        borderColor: 'rgba(95,125,102,0.45)',
        borderWidth: 1,
        color: '#22301F',
      };
}

export function ghostButton(isDark: boolean) {
  return isDark
    ? GHOST_BUTTON
    : {
        backgroundColor: 'rgba(10,18,48,0.04)',
        borderColor: 'rgba(10,18,48,0.16)',
        borderWidth: 1,
        color: '#0A1230',
      };
}

/** The vibe badge sits beside one driver's name, so it shows only
 *  for that driver's vibe. No sender id (older app) is a pair. */
export function badgeBelongsTo(
  senderId: string | null | undefined,
  shownId: string | null | undefined
): boolean {
  return !senderId || senderId === shownId;
}

/** 416dp map, less on a phone shorter than 756dp: the cards below
 *  need about 340dp for themselves, the header and the tab dock. */
export function driveMapHeight(windowHeight: number): number {
  return Math.max(220, Math.min(416, Math.round(windowHeight - 340)));
}
