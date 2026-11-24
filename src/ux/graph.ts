/** UX journey graph contract — specs/019-ux-journey-graph, UXG-01/UXG-02.
 * Increment 1 of the spec's implementation order: the typed graph input, its
 * canonical form and digest. Sealing, validation and finite case compilation
 * live in ./compiler.ts; browser bindings and Flow 3 wiring land in later
 * increments (UXG-04/UXG-06). Nothing else imports this module yet by design:
 * the spec wires it into acceptance in Increment 3. */
import { createHash } from 'node:crypto';

export type UxSourceKind = 'requirement' | 'acceptance' | 'story' | 'design' | 'documentation' | 'policy';

/** Authority record: a repository-relative document with a precise reference. */
export interface UxGraphSource {
  id: string;
  kind: UxSourceKind;
  /** Repository-relative document path, optionally with a `#anchor` reference. */
  locator: string;
}

/** A person participating in the journey; an environment resolves the role to a disposable session. */
export interface UxActor {
  id: string;
  role: string;
}

/** A named touchpoint; routes and locators are bindings that change independently of it. */
export interface UxSurface {
  id: string;
  name: string;
}

/** What the current actor asks themselves and what should stand out in the state. */
export interface UxIntent {
  question: string;
  emphasis: string;
}

/** A completed outcome or an intentional exit. */
export interface UxOutcome {
  kind: 'success' | 'exit';
  required?: boolean;
}

export interface UxState {
  id: string;
  actor: string;
  surface: string;
  intent: UxIntent;
  outcome?: UxOutcome;
}

export type UxTriggerKind = 'action' | 'event' | 'handoff';

export interface UxTrigger {
  kind: UxTriggerKind;
  /** Adapter binding name; version one uses a fixed action/assertion vocabulary. */
  binding: string;
  /** Context values the recipient state needs before the trigger runs. */
  requires?: string[];
}

export interface UxAssertion {
  id: string;
  /** Version-one vocabulary: `visible` waits for a target, `equals` compares a normalized value. */
  kind: 'visible' | 'equals';
  /** Adapter binding for the observed target. */
  target: string;
  value?: string | number;
  valueRef?: string;
  /** Governing source ID from the graph's `sources`. */
  source: string;
}

export interface UxTransition {
  id: string;
  from: string;
  to: string;
  trigger: UxTrigger;
  /** Value names bound to observed values for this step, usable by same-step and downstream assertions. */
  captures?: Record<string, string>;
  /** Ordered: entering the destination state means these were observed in order. */
  assertions: UxAssertion[];
  /** Bound on visits per finite case when a required route repeats this edge. Default is 1. */
  maxVisits?: number;
}

export interface UxVariant {
  id: string;
  priority: 'required' | 'advisory';
  fixture: string;
  faultMode: string;
  /** Explicit participant-to-profile bindings keyed by actor ID. */
  profiles: Record<string, string>;
  /** Ordered transition IDs; the path starts at the journey's initial state. */
  path: string[];
}

export interface UxJourney {
  id: string;
  goal: string;
  entryState: string;
  states: UxState[];
  transitions: UxTransition[];
  variants: UxVariant[];
}

/** An unresolved requirements decision; affected required variants compile to blocked cases. */
export interface UxGap {
  id: string;
  journeys?: string[];
  variants?: string[];
  sources?: string[];
  decision: string;
}

export interface UxJourneyGraph {
  schemaVersion: 1;
  sources: UxGraphSource[];
  actors: UxActor[];
  surfaces: UxSurface[];
  journeys: UxJourney[];
  gaps?: UxGap[];
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * Stable JSON: object keys are sorted, arrays keep their order. Together with
 * `canonicalGraph` this makes the digest invariant under reordering object
 * keys and unordered record collections (spec AC-01).
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const byId = <T extends { id: string }>(items: T[]): T[] =>
  [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

/**
 * Canonical form: record collections (sources, actors, surfaces, journeys,
 * states, transitions, variants, gaps) are normalized by ID; ordered steps,
 * assertion sequences and `requires` sets are preserved or set-normalized.
 * Never reorders a variant's `path` or a transition's `assertions`.
 */
export function canonicalGraph(value: UxJourneyGraph): UxJourneyGraph {
  const transition = (item: UxTransition): UxTransition =>
    item.trigger.requires
      ? { ...item, trigger: { ...item.trigger, requires: [...item.trigger.requires].sort() } }
      : item;
  return {
    ...value,
    sources: byId(value.sources),
    actors: byId(value.actors),
    surfaces: byId(value.surfaces),
    journeys: byId(value.journeys).map((journey) => ({
      ...journey,
      states: byId(journey.states),
      transitions: byId(journey.transitions).map(transition),
      variants: byId(journey.variants),
    })),
    ...(value.gaps ? { gaps: byId(value.gaps) } : {}),
  };
}

/** Content hash of the canonical graph; editing required content creates a new revision (UXG-01). */
export function graphDigest(value: UxJourneyGraph): string {
  return digest(canonicalJson(canonicalGraph(value)));
}
