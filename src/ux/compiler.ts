/** Sealing, validation and finite case compilation for the UX journey graph —
 * specs/019-ux-journey-graph, UXG-01..UXG-03. Increment 1: the compiler is
 * fail-closed — any diagnostic prevents a plan; blocked cases come only from
 * declared gaps. Browser bindings (UXG-04) and Flow 3 acceptance wiring
 * (UXG-06) are later increments, so nothing imports this module yet by design. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  canonicalGraph,
  canonicalJson,
  graphDigest,
  type UxAssertion,
  type UxJourney,
  type UxJourneyGraph,
  type UxState,
  type UxTransition,
  type UxTrigger,
} from './graph.js';

export interface UxDiagnostic {
  /** Stable diagnostic code, one per contract clause (e.g. `uxg.reference`). */
  code: string;
  /** Path to the offending record, e.g. `submit-and-review/transition[submit]`. */
  subject: string;
  message: string;
  remedy: string;
}

export interface UxSealedSource {
  id: string;
  kind: string;
  locator: string;
  /** Content hash of the document at the locator path (anchor is the reference inside it). */
  sha256: string;
}

export interface UxCaseStep {
  transition: string;
  from: string;
  to: string;
  actor: string;
  /** Destination actor; differs from `actor` only on handoff steps, which switch to the destination actor's isolated session (UXG-04). */
  toActor: string;
  trigger: UxTrigger;
  captures?: Record<string, string>;
  /** Full assertion records: the replay executes them, so they carry kind, target and expected value. */
  assertions: UxAssertion[];
}

/** One finite replayable case, compiled from exactly one explicit variant (UXG-03). */
export interface UxCase {
  /** Stable, readable case ID: equivalent graph input always yields the same ID. */
  id: string;
  journey: string;
  variant: string;
  goal: string;
  required: boolean;
  fixture: string;
  faultMode: string;
  profiles: Record<string, string>;
  entryState: string;
  steps: UxCaseStep[];
  outcome: { state: string; kind: 'success' | 'exit' };
  /** Unresolved gap decision that blocks this case; it still counts in the required denominator. */
  blockedBy?: string;
}

export interface UxSealedPlan {
  schemaVersion: 1;
  graphDigest: string;
  /** Hash over the canonical graph, the sealed sources and the compiled cases. */
  planDigest: string;
  sources: UxSealedSource[];
  cases: UxCase[];
  /** Disjoint counts (UXG-03): blocked required cases remain in the required denominator. */
  requiredCount: number;
  advisoryCount: number;
}

export interface UxSealResult {
  plan: UxSealedPlan | null;
  diagnostics: UxDiagnostic[];
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TRIGGER_KINDS: readonly string[] = ['action', 'event', 'handoff'];
const ASSERTION_KINDS: readonly string[] = ['visible', 'equals'];
const SOURCE_KINDS: readonly string[] = ['requirement', 'acceptance', 'story', 'design', 'documentation', 'policy'];
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null);
const idText = (value: unknown): string | null => {
  const raw = text(value);
  return raw && ID.test(raw) ? raw : null;
};

/** Compile and seal a journey graph. Any diagnostic means no plan (fail closed). */
export function sealUxGraph(input: unknown, options: { root: string }): UxSealResult {
  const diagnostics: UxDiagnostic[] = [];
  const bad = (code: string, subject: string, message: string, remedy: string): void => {
    diagnostics.push({ code, subject, message, remedy });
  };

  if (!isRecord(input)) {
    bad('uxg.shape', 'graph', 'expected a JSON object', 'provide a version 1 journey graph');
    return { plan: null, diagnostics };
  }
  if (input.schemaVersion !== 1) {
    bad('uxg.shape', 'graph', `schemaVersion must be 1 (got ${JSON.stringify(input.schemaVersion)})`, 'declare schemaVersion 1');
    return { plan: null, diagnostics };
  }
  const graph = canonicalGraph(input as unknown as UxJourneyGraph);

  // ---- UXG-02: record shapes -------------------------------------------------
  if (!Array.isArray(input.sources) || !graph.sources.length) {
    bad('uxg.shape', 'sources', 'expected a non-empty sources array', 'declare one authority record per requirement source');
    return { plan: null, diagnostics };
  }
  for (const source of graph.sources) {
    if (!idText(source.id)) bad('uxg.shape', `source[${source.id}]`, 'source needs a valid ID', 'use a short stable identifier such as PILOT-01');
    if (!text(source.locator)) bad('uxg.shape', `source[${source.id}]`, 'source needs a repository-relative locator', 'point at the governing document, optionally with a #anchor');
    else if (!SOURCE_KINDS.includes(String(source.kind))) bad('uxg.shape', `source[${source.id}]`, `unsupported source kind ${JSON.stringify(source.kind)}`, `use one of ${SOURCE_KINDS.join('|')}`);
  }
  for (const [label, collection] of [['actor', graph.actors], ['surface', graph.surfaces]] as const) {
    if (!Array.isArray(collection) || !collection.length) {
      bad('uxg.shape', `${label}s`, `expected a non-empty ${label}s array`, `declare the journey's ${label}s`);
      return { plan: null, diagnostics };
    }
  }
  for (const actor of graph.actors) {
    if (!idText(actor.id)) bad('uxg.shape', `actor[${actor.id}]`, 'actor needs a valid ID', 'use a stable role identifier');
    if (!text(actor.role)) bad('uxg.shape', `actor[${actor.id}]`, 'actor needs a role', 'name the role an environment resolves to a session');
  }
  for (const surface of graph.surfaces) if (!idText(surface.id) || !text(surface.name)) {
    bad('uxg.shape', `surface[${surface.id}]`, 'surface needs a valid ID and name', 'name the touchpoint');
  }

  // ---- UXG-01/UXG-02: duplicate identifiers -----------------------------------
  const seen = new Set<string>();
  const unique = (kind: string, scope: string, id: string): boolean => {
    const key = `${scope}/${id}`;
    if (seen.has(key)) {
      bad('uxg.duplicate', `${kind}[${id}]`, `duplicate ${kind} ID ${id} in ${scope}`, 'give every record a unique identifier');
      return false;
    }
    seen.add(key);
    return true;
  };
  for (const source of graph.sources) unique('source', 'graph', String(source.id));
  for (const actor of graph.actors) unique('actor', 'graph', String(actor.id));
  for (const surface of graph.surfaces) unique('surface', 'graph', String(surface.id));
  for (const gap of graph.gaps ?? []) unique('gap', 'graph', String(gap.id));

  const sourceIds = new Set(graph.sources.map((s) => String(s.id)));
  const actorIds = new Set(graph.actors.map((a) => String(a.id)));
  const surfaceIds = new Set(graph.surfaces.map((s) => String(s.id)));

  // ---- UXG-01: seal the source documents --------------------------------------
  const sealed: UxSealedSource[] = [];
  for (const source of graph.sources) {
    const locator = String(source.locator ?? '');
    const [document] = locator.split('#');
    const path = resolve(options.root, document);
    try {
      sealed.push({ id: String(source.id), kind: String(source.kind), locator, sha256: digest(readFileSync(path, 'utf8')) });
    } catch {
      bad('uxg.source', `source[${source.id}]`, `locator ${document} does not resolve under ${options.root}`, 'point the locator at an existing repository-relative document');
    }
  }

  // ---- per-journey structure ---------------------------------------------------
  type Compiled = { case: UxCase; required: boolean; terminal: string };
  const compiled: Compiled[] = [];
  const requiredOutcomeStates: Array<{ journey: UxJourney; state: UxState }> = [];

  for (const journey of graph.journeys) {
    const scope = String(journey.id);
    if (!idText(journey.id)) bad('uxg.shape', `journey[${journey.id}]`, 'journey needs a valid ID', 'use a stable journey identifier');
    if (!text(journey.goal)) bad('uxg.shape', `journey[${journey.id}]`, 'journey needs a user goal', 'state the customer goal in one sentence');
    if (!Array.isArray(journey.states) || !journey.states.length || !Array.isArray(journey.transitions) || !journey.transitions.length || !Array.isArray(journey.variants) || !journey.variants.length) {
      bad('uxg.shape', `journey[${journey.id}]`, 'a journey needs states, transitions and variants', 'declare at least one of each');
      continue;
    }
    const states = new Map<string, UxState>();
    for (const state of journey.states) {
      unique('state', scope, String(state.id));
      states.set(String(state.id), state);
      if (!actorIds.has(String(state.actor))) bad('uxg.reference', `journey[${journey.id}]/state[${state.id}]`, `state references unknown actor ${JSON.stringify(state.actor)}`, 'declare the actor or fix the reference');
      if (!surfaceIds.has(String(state.surface))) bad('uxg.reference', `journey[${journey.id}]/state[${state.id}]`, `state references unknown surface ${JSON.stringify(state.surface)}`, 'declare the surface or fix the reference');
      if (state.outcome?.required === true) requiredOutcomeStates.push({ journey, state });
    }
    const transitions = new Map<string, UxTransition>();
    const assertionOwner = new Map<string, string>();
    for (const transition of journey.transitions) {
      const subject = `journey[${journey.id}]/transition[${transition.id}]`;
      unique('transition', scope, String(transition.id));
      transitions.set(String(transition.id), transition);
      for (const endpoint of [transition.from, transition.to] as const) {
        if (!states.has(String(endpoint))) bad('uxg.reference', subject, `transition references unknown state ${JSON.stringify(endpoint)}`, `state ${JSON.stringify(endpoint)} must exist in journey ${scope}`);
      }
      const from = states.get(String(transition.from));
      const to = states.get(String(transition.to));
      const trigger: Record<string, unknown> = isRecord(transition.trigger) ? transition.trigger : {};
      if (!TRIGGER_KINDS.includes(String(trigger.kind))) {
        bad('uxg.trigger', subject, `unsupported trigger kind ${JSON.stringify(trigger.kind)}`, `use one of ${TRIGGER_KINDS.join('|')} with an adapter binding`);
      }
      if (!text(trigger.binding)) bad('uxg.trigger', subject, 'trigger needs a binding name', 'name the adapter binding that performs the trigger');
      if (from && to && TRIGGER_KINDS.includes(String(trigger.kind))) {
        // UXG-04: actions and events use the current actor; a handoff is the only edge that changes it.
        if (String(trigger.kind) === 'handoff' && String(from.actor) === String(to.actor)) {
          bad('uxg.actor', subject, 'handoff must change actors', 'a handoff switches to the destination actor\'s isolated session; use an action or event for same-actor moves');
        }
        if (String(trigger.kind) !== 'handoff' && String(from.actor) !== String(to.actor)) {
          bad('uxg.actor', subject, `${String(trigger.kind)} transitions cannot change actors`, 'declare the actor change as a handoff trigger');
        }
      }
      const visits = transition.maxVisits;
      if (visits !== undefined && (!Number.isInteger(visits) || visits < 1)) {
        bad('uxg.visits', subject, `maxVisits must be a positive integer (got ${JSON.stringify(visits)})`, 'set maxVisits to the number of times a finite case may repeat this edge');
      }
      for (const [name, target] of Object.entries(isRecord(transition.captures) ? transition.captures : {})) {
        if (!ID.test(name)) bad('uxg.capture', subject, `capture name ${JSON.stringify(name)} is not a valid identifier`, 'capture names are context identifiers such as caseId');
        if (!text(target)) bad('uxg.capture', subject, `capture ${name} needs a target binding`, 'name the adapter binding that observes the value');
      }
      if (!Array.isArray(transition.assertions) || !transition.assertions.length) {
        bad('uxg.assertion', subject, 'a transition needs at least one assertion', 'assert what entering the destination state means');
        continue;
      }
      transition.assertions.forEach((raw: unknown, index: number) => {
        const assertion = raw as UxAssertion;
        const where = `${subject}/assertion[${String(assertion.id)}]`;
        if (!idText(assertion.id)) bad('uxg.shape', `${subject}/assertion[${index}]`, 'assertion needs a valid ID', 'assertion IDs identify evidence in reports');
        else if (assertionOwner.has(String(assertion.id))) bad('uxg.duplicate', where, `duplicate assertion ID ${String(assertion.id)} in journey ${scope}`, 'assertion IDs must be unique within a journey');
        else assertionOwner.set(String(assertion.id), subject);
        if (!ASSERTION_KINDS.includes(String(assertion.kind))) {
          bad('uxg.assertion', where, `unsupported assertion kind ${JSON.stringify(assertion.kind)}`, `version one supports ${ASSERTION_KINDS.join('|')}`);
          return;
        }
        if (!text(assertion.target)) bad('uxg.assertion', where, 'assertion needs a target binding', 'name the adapter binding that observes the target');
        const hasValue = assertion.value !== undefined;
        const hasRef = assertion.valueRef !== undefined;
        if (assertion.kind === 'equals' && !hasValue && !hasRef) {
          bad('uxg.assertion', where, 'equals assertion needs a value or valueRef', 'declare the expected value, or reference a captured context value');
        }
        if (assertion.kind === 'visible' && (hasValue || hasRef)) {
          bad('uxg.assertion', where, 'visible assertion compares no value', 'remove value/valueRef or use equals');
        }
        if (hasValue && hasRef) {
          bad('uxg.assertion', where, 'value and valueRef are mutually exclusive', 'keep exactly one expected-value form');
        }
        if (!sourceIds.has(String(assertion.source))) {
          bad('uxg.reference', where, `assertion references unknown source ${JSON.stringify(assertion.source)}`, 'declare the governing source in the graph');
        }
      });
    }

    // ---- per-variant finite path (UXG-03) --------------------------------------
    for (const variant of journey.variants) {
      const subject = `journey[${journey.id}]/variant[${variant.id}]`;
      unique('variant', scope, String(variant.id));
      const required = variant.priority === 'required';
      if (variant.priority !== 'required' && variant.priority !== 'advisory') {
        bad('uxg.shape', subject, `variant priority must be required or advisory (got ${JSON.stringify(variant.priority)})`, 'mark every variant required or advisory');
      }
      if (!text(variant.fixture)) bad('uxg.shape', subject, 'variant needs a fixture name', 'name the disposable fixture the case runs against');
      if (!text(variant.faultMode) && variant.faultMode !== 'none') bad('uxg.shape', subject, 'variant needs a fault mode', "declare the fixture fault mode, or 'none'");
      const profiles = isRecord(variant.profiles) ? variant.profiles : {};
      for (const [actor, profile] of Object.entries(profiles)) {
        if (!actorIds.has(actor)) bad('uxg.reference', subject, `profile binds unknown actor ${JSON.stringify(actor)}`, 'profile keys are actor IDs');
        if (!text(profile)) bad('uxg.shape', subject, `profile for ${actor} needs a name`, 'name the participant profile the adapter resolves');
      }
      if (!Array.isArray(variant.path) || !variant.path.length) {
        bad('uxg.shape', subject, 'variant needs an ordered transition path', 'list the transition IDs from the entry state to a declared outcome');
        continue;
      }
      // UXG-04 data flow: first index every context name the path captures, so a
      // use can be checked against captures that appear later in the path.
      const capturedAt = new Map<string, number>();
      for (const [index, transitionId] of variant.path.entries()) {
        const capture = transitions.get(String(transitionId));
        if (!capture) continue;
        for (const name of Object.keys(isRecord(capture.captures) ? capture.captures : {})) {
          if (!capturedAt.has(name)) capturedAt.set(name, index);
        }
      }
      const steps: UxCaseStep[] = [];
      const visited = new Map<string, number>();
      const actors = new Set<string>();
      let previous: string | null = null;
      for (const [index, transitionId] of variant.path.entries()) {
        const transition = transitions.get(String(transitionId));
        if (!transition) {
          bad('uxg.reference', subject, `path step ${index} references unknown transition ${JSON.stringify(String(transitionId))}`, `transition must exist in journey ${scope}`);
          previous = null;
          break;
        }
        const visits = visited.get(String(transitionId)) ?? 0;
        visited.set(String(transitionId), visits + 1);
        const bound = transition.maxVisits ?? 1;
        if (visits + 1 > bound) {
          bad('uxg.visits', subject, `path repeats transition ${String(transitionId)} ${visits + 1} times but its bound is ${bound}`, 'raise the transition maxVisits or shorten the path');
        }
        if (index === 0 && String(transition.from) !== String(journey.entryState)) {
          bad('uxg.continuity', subject, `path must start at the entry state ${JSON.stringify(String(journey.entryState))} (got ${JSON.stringify(String(transition.from))})`, 'begin the path with a transition from the journey entry state');
        } else if (index > 0 && previous !== null && String(transition.from) !== previous) {
          bad('uxg.continuity', subject, `path step ${index} starts at ${JSON.stringify(String(transition.from))} but the previous step ended at ${JSON.stringify(previous)}`, 'order the path so each transition starts where the previous ended');
        }
        // UXG-04 data flow: requires resolves before the trigger; same-step assertions may use this step's captures.
        for (const name of ((isRecord(transition.trigger) ? transition.trigger.requires : undefined) ?? []) as string[]) {
          const provider = capturedAt.get(String(name));
          if (provider !== undefined && provider >= index) {
            bad('uxg.capture', subject, `trigger requires ${JSON.stringify(String(name))} before step ${index} but it is captured at step ${provider}`, 'order the path so the capturing step runs first, or seed the value in the fixture');
          }
        }
        for (const raw of transition.assertions as unknown[]) {
          const assertion = raw as UxAssertion;
          if (assertion.valueRef !== undefined) {
            const provider = capturedAt.get(String(assertion.valueRef));
            if (provider !== undefined && provider > index) {
              bad('uxg.capture', `${subject}/assertion[${String(assertion.id)}]`, `uses valueRef ${String(assertion.valueRef)} captured at a later step`, 'move the capturing step earlier in the path');
            }
          }
        }
        const from = states.get(String(transition.from));
        const to = states.get(String(transition.to));
        if (from) actors.add(String(from.actor));
        if (to) actors.add(String(to.actor));
        if (from && to) steps.push({
          transition: String(transition.id), from: String(transition.from), to: String(transition.to),
          actor: String(from.actor), toActor: String(to.actor),
          trigger: transition.trigger,
          ...(isRecord(transition.captures) && Object.keys(transition.captures).length ? { captures: transition.captures as Record<string, string> } : {}),
          assertions: [...(transition.assertions as UxAssertion[])],
        });
        previous = String(transition.to);
      }
      for (const actor of actors) if (!Object.prototype.hasOwnProperty.call(profiles, actor)) {
        bad('uxg.coverage', subject, `path touches actor ${JSON.stringify(actor)} without a profile binding`, `add a profile for ${actor} to the variant`);
      }
      const terminal = previous !== null ? states.get(previous) : undefined;
      if (previous !== null && (!terminal?.outcome)) {
        bad('uxg.outcome', subject, `path ends at state ${JSON.stringify(previous)} without a declared outcome`, 'end required paths at a state marked as a completed outcome or intentional exit');
      }
      if (diagnostics.length || !terminal?.outcome) continue;
      compiled.push({
        required,
        terminal: String(terminal.id),
        case: {
          id: `ux:v1:${scope}:${String(variant.id)}`,
          journey: scope, variant: String(variant.id), goal: String(journey.goal), required,
          fixture: String(variant.fixture), faultMode: String(variant.faultMode),
          profiles: Object.fromEntries(Object.entries(profiles).sort(([a], [b]) => (a < b ? -1 : 1))) as Record<string, string>,
          entryState: String(journey.entryState),
          steps,
          outcome: { state: String(terminal.id), kind: terminal.outcome.kind },
        },
      });
    }
  }

  // ---- UXG-03: every required outcome is covered by a required case -----------
  for (const { journey, state } of requiredOutcomeStates) {
    const covered = compiled.some((entry) => entry.required && entry.case.journey === String(journey.id) && entry.terminal === String(state.id));
    if (!covered) {
      bad('uxg.coverage', `journey[${journey.id}]/state[${state.id}]`, `required outcome ${JSON.stringify(String(state.id))} is not covered by a required variant`, 'add a required variant whose path ends at this outcome');
    }
  }

  // ---- UXG-02: gaps resolve and block their affected variants ------------------
  for (const gap of graph.gaps ?? []) {
    const subject = `gap[${String(gap.id)}]`;
    if (!text(gap.decision)) bad('uxg.gap', subject, 'gap needs the decision required', 'state the unresolved requirements decision');
    for (const journeyId of gap.journeys ?? []) if (!graph.journeys.some((j) => String(j.id) === String(journeyId))) {
      bad('uxg.reference', subject, `gap references unknown journey ${JSON.stringify(String(journeyId))}`, 'list affected journey IDs');
    }
    for (const variantId of gap.variants ?? []) if (!graph.journeys.some((j) => j.variants.some((v) => String(v.id) === String(variantId)))) {
      bad('uxg.reference', subject, `gap references unknown variant ${JSON.stringify(String(variantId))}`, 'list affected variant IDs');
    }
  }
  for (const entry of compiled) {
    const gap = (graph.gaps ?? []).find((g) =>
      (g.variants ?? []).some((v) => String(v) === entry.case.variant && graph.journeys.find((j) => String(j.id) === entry.case.journey)?.variants.some((x) => String(x.id) === String(v)))
      || (g.journeys ?? []).some((j) => String(j) === entry.case.journey));
    if (gap) entry.case.blockedBy = String(gap.id);
  }

  if (diagnostics.length) return { plan: null, diagnostics };

  const cases = compiled.map((entry) => entry.case).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const sources = [...sealed].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const base = {
    schemaVersion: 1 as const,
    graphDigest: graphDigest(graph),
    sources,
    cases,
    requiredCount: cases.filter((c) => c.required).length,
    advisoryCount: cases.filter((c) => !c.required).length,
  };
  return {
    plan: { ...base, planDigest: digest(canonicalJson(base)) },
    diagnostics: [],
  };
}

/** Guarded entry point for callers that hold untyped graph input. */
export function isJourneyGraphShape(input: unknown): input is UxJourneyGraph {
  return isRecord(input) && input.schemaVersion === 1 && Array.isArray(input.sources) && Array.isArray(input.actors) && Array.isArray(input.surfaces) && Array.isArray(input.journeys);
}
