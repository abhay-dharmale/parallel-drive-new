/**
 * navGuidance.ts — what the driver sees and hears at each moment of
 * turn-by-turn guidance (pure, unit-tested). The screen, the voice, the
 * minimised banner and the notification all read from here, so they can
 * never disagree.
 */

import type { IconName } from '../components/iconRegistry';

interface GuidanceStep {
  name?: string;
  maneuver?: { type?: string; modifier?: string; instruction?: string };
}

export interface GuidanceNames {
  destinationName?: string | null;
  partnerName: string;
  /** False when the partner is the journey's end. */
  hasDestination: boolean;
}

export function formatNavDistance(meters: number): string {
  const rounded = Math.max(0, Math.round(meters / 10) * 10);
  if (rounded < 1000) return `${rounded} m`;
  const km = meters / 1000;
  return `${km < 10 ? km.toFixed(1) : Math.round(km)} km`;
}

function spokenDistance(meters: number): string {
  if (meters < 950) {
    const step = meters < 300 ? 10 : 50;
    return `${Math.max(step, Math.round(meters / step) * step)} metres`;
  }
  const km = Math.round(meters / 100) / 10;
  return km === 1 ? '1 kilometre' : `${km} kilometres`;
}

export function maneuverIconName(type?: string, modifier?: string): IconName {
  const t = (type || '').toLowerCase();
  const m = (modifier || '').toLowerCase();
  if (t === 'arrive') return 'finish-flag';
  if (t === 'depart') return 'navigate';
  if (t.includes('roundabout') || t.includes('rotary')) return 'roundabout';
  if (m === 'uturn' || m === 'u-turn') return 'u-turn';
  if (m === 'slight left') return 'keep-left';
  if (m === 'slight right') return 'keep-right';
  if (m.includes('left')) return 'turn-left';
  if (m.includes('right')) return 'turn-right';
  return 'go-straight';
}

const endName = (n: GuidanceNames): string =>
  n.hasDestination ? n.destinationName || 'your destination' : n.partnerName;

/** An arrive step before the last one is the stop at the partner. */
function stepText(step: GuidanceStep | undefined, isLast: boolean, n: GuidanceNames): string {
  if (step?.maneuver?.type === 'arrive') {
    return isLast && n.hasDestination ? `Arrive at ${endName(n)}` : `Reach ${n.partnerName}`;
  }
  return step?.maneuver?.instruction || step?.name || 'Follow the route';
}

const FAR_SECONDS = 30;
const NEAR_SECONDS = 7;

export interface SpokenPrompts {
  /** Step index last announced early / at the turn; -1 = none. */
  far: number;
  near: number;
}

/**
 * The prompt due now, if any. Each turn is announced about half a minute
 * ahead and again at the turn, at any speed. One first seen when it is
 * already close is said once.
 */
export function nextPrompt(
  input: GuidanceNames & {
    step: GuidanceStep | undefined;
    stepIndex: number;
    isLast: boolean;
    distanceMeters: number | null | undefined;
    speedMps: number | null | undefined;
    spoken: SpokenPrompts;
  }
): { stage: 'far' | 'near'; text: string } | null {
  const { step, stepIndex, isLast, distanceMeters: d, spoken } = input;
  if (!step?.maneuver || d == null || !Number.isFinite(d)) return null;
  const speed = Math.max(0, input.speedMps ?? 0);
  const near = Math.max(35, speed * NEAR_SECONDS);
  const far = Math.min(1500, Math.max(120, speed * FAR_SECONDS));

  if (step.maneuver.type === 'arrive') {
    // Arriving itself is announced when it happens.
    if (spoken.far === stepIndex || d > far) return null;
    const goal =
      isLast && input.hasDestination
        ? `arrive at ${endName(input)}`
        : `reach ${input.partnerName}`;
    return { stage: 'far', text: `In ${spokenDistance(d)}, you will ${goal}` };
  }

  const text = stepText(step, isLast, input);
  if (d <= near) return spoken.near === stepIndex ? null : { stage: 'near', text };
  // Just outside the turn itself: wait for that prompt instead of
  // saying the same thing twice in a row.
  if (d > far || d <= near * 1.6 || spoken.far === stepIndex) return null;
  return {
    stage: 'far',
    text: `In ${spokenDistance(d)}, ${text.charAt(0).toLowerCase()}${text.slice(1)}`,
  };
}

export interface GuidanceView {
  icon: IconName;
  title: string;
  /** "in 300 m", or null when no distance is known to be true. */
  distance: string | null;
  then: { icon: IconName; text: string } | null;
}

export function guidanceView(
  input: GuidanceNames & {
    steps: readonly GuidanceStep[];
    stepIndex: number;
    distanceToNextMeters: number | null | undefined;
    arrived: boolean;
    updating: boolean;
    offRoute: boolean;
    gpsLost: boolean;
  }
): GuidanceView {
  const state = (icon: IconName, title: string): GuidanceView => ({
    icon,
    title,
    distance: null,
    then: null,
  });
  if (input.arrived) {
    return state(
      'finish-flag',
      input.hasDestination
        ? `You have arrived at ${endName(input)}`
        : `You have met ${input.partnerName}`
    );
  }
  if (input.gpsLost) return state('location', 'GPS signal lost');
  if (input.offRoute) return state('navigate', 'Finding a new route…');
  if (input.updating) return state('navigate', 'Updating route…');

  const last = input.steps.length - 1;
  const at = Math.min(Math.max(0, input.stepIndex), Math.max(0, last));
  const step = input.steps[at];
  const next = input.steps[at + 1];
  return {
    icon: maneuverIconName(step?.maneuver?.type, step?.maneuver?.modifier),
    title: stepText(step, at === last, input),
    distance:
      input.distanceToNextMeters != null
        ? `in ${formatNavDistance(input.distanceToNextMeters)}`
        : null,
    then: next
      ? {
          icon: maneuverIconName(next.maneuver?.type, next.maneuver?.modifier),
          text: stepText(next, at + 1 === last, input),
        }
      : null,
  };
}

/**
 * Notification line. The distance moves in coarse steps so the shade is
 * updated a few times per turn, not on every position.
 */
export function navNotificationLine(input: {
  title: string;
  distanceMeters: number | null | undefined;
}): string {
  const d = input.distanceMeters;
  if (d == null || !Number.isFinite(d)) return input.title;
  if (d < 75) return `${input.title} · now`;
  if (d >= 950) return `${input.title} · ${Math.round(d / 1000)} km`;
  const bucket = [100, 200, 300, 500, 750].reduce((best, b) =>
    Math.abs(b - d) < Math.abs(best - d) ? b : best
  );
  return `${input.title} · ${bucket} m`;
}

const ZOOM_NEAR = 17.5;
const ZOOM_FAR = 15.9;

/** Follow-camera zoom: close in town, further out at speed. */
export function followZoom(speedMps: number | null | undefined, previous: number | null): number {
  if (speedMps == null || !Number.isFinite(speedMps)) return previous ?? ZOOM_NEAR;
  const t = Math.min(1, Math.max(0, (speedMps * 3.6 - 20) / 80));
  const zoom = ZOOM_NEAR - t * (ZOOM_NEAR - ZOOM_FAR);
  // Small speed changes must not make the map breathe.
  return previous !== null && Math.abs(zoom - previous) < 0.1 ? previous : zoom;
}
