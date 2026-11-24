/** AC-01 for specs/019-ux-journey-graph: the reference graph compiles, equivalent
 * reordered input seals to the same digests and case IDs, and each class of
 * invalid input produces an actionable diagnostic with no plan (fail closed). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { sealUxGraph, type UxSealResult } from './compiler.js';
import type { UxJourneyGraph } from './graph.js';

const EXAMPLE = 'specs/019-ux-journey-graph/case-submission.graph.json';
const exampleGraph = (): UxJourneyGraph => JSON.parse(readFileSync(EXAMPLE, 'utf8')) as UxJourneyGraph;
const seal = (graph: unknown, root: string = process.cwd()): UxSealResult => sealUxGraph(graph, { root });
const edit = (graph: UxJourneyGraph, mutate: (g: UxJourneyGraph) => void): UxJourneyGraph => {
  const copy = structuredClone(graph);
  mutate(copy);
  return copy;
};
const expectDiagnostic = (result: UxSealResult, code: string, subject: string): void => {
  assert.equal(result.plan, null, 'invalid input must not compile');
  const hit = result.diagnostics.find((d) => d.code === code && d.subject.includes(subject));
  assert.ok(hit, `expected ${code} on ${subject}; got ${JSON.stringify(result.diagnostics)}`);
  assert.ok(hit.message.length > 0 && hit.remedy.length > 0, 'diagnostics must be actionable');
};

/** Rebuild every object with its keys in reverse order; arrays untouched. */
const shuffledKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(shuffledKeys);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort().reverse()) out[key] = shuffledKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
};

test('compiles the reference graph into two required cases with resolved steps', () => {
  const { plan, diagnostics } = seal(exampleGraph());
  assert.deepEqual(diagnostics, []);
  assert.ok(plan);
  assert.equal(plan.requiredCount, 2);
  assert.equal(plan.advisoryCount, 0);
  assert.deepEqual(plan.cases.map((c) => c.id), [
    'ux:v1:submit-and-review:desktop-happy-path',
    'ux:v1:submit-and-review:phone-lost-response',
  ]);
  const happy = plan.cases[0]!;
  assert.equal(happy.entryState, 'draft');
  assert.deepEqual(happy.steps.map((s) => s.transition), ['submit', 'confirm', 'reload-confirmation', 'handoff', 'open-case']);
  assert.deepEqual(happy.steps[1]!.captures, { caseId: 'requester.confirmation-case-id' });
  assert.equal(happy.steps[3]!.trigger.kind, 'handoff');
  assert.deepEqual(happy.outcome, { state: 'opened', kind: 'success' });
  assert.equal(plan.cases[1]!.steps.length, 7, 'the lost-response variant replays the recovery loop');
  assert.equal(plan.sources.length, 3);
  for (const source of plan.sources) assert.match(source.sha256, /^[a-f0-9]{64}$/);
  assert.match(plan.graphDigest, /^[a-f0-9]{64}$/);
  assert.match(plan.planDigest, /^[a-f0-9]{64}$/);
});

test('reordered keys and unordered records seal to identical digests and case IDs', () => {
  const baseline = seal(exampleGraph()).plan!;
  const reordered = shuffledKeys(exampleGraph()) as UxJourneyGraph;
  reordered.sources.reverse();
  reordered.actors.reverse();
  reordered.surfaces.reverse();
  for (const journey of reordered.journeys) {
    journey.states.reverse();
    journey.transitions.reverse();
    journey.variants.reverse();
  }
  const { plan, diagnostics } = seal(reordered);
  assert.deepEqual(diagnostics, []);
  assert.ok(plan);
  assert.equal(plan.graphDigest, baseline.graphDigest);
  assert.equal(plan.planDigest, baseline.planDigest);
  assert.deepEqual(plan.cases.map((c) => c.id), baseline.cases.map((c) => c.id));
  assert.equal(plan.requiredCount, baseline.requiredCount);
});

test('a broken state reference fails closed and names the transition', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.transitions.find((t) => t.id === 'submit')!.from = 'draf';
  });
  expectDiagnostic(seal(graph), 'uxg.reference', 'transition[submit]');
});

test('a broken assertion source reference fails closed and names the assertion', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.transitions.find((t) => t.id === 'submit')!.assertions[0]!.source = 'PILOT-99';
  });
  expectDiagnostic(seal(graph), 'uxg.reference', 'assertion[pending-feedback]');
});

test('a disconnected route is rejected', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.variants.find((v) => v.id === 'desktop-happy-path')!.path = ['submit', 'reload-confirmation', 'handoff', 'open-case'];
  });
  expectDiagnostic(seal(graph), 'uxg.continuity', 'variant[desktop-happy-path]');
});

test('a repeated edge beyond its bound is rejected', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.variants.find((v) => v.id === 'desktop-happy-path')!.path =
      ['submit', 'confirm', 'reload-confirmation', 'reload-confirmation', 'handoff', 'open-case'];
  });
  expectDiagnostic(seal(graph), 'uxg.visits', 'variant[desktop-happy-path]');
});

test('an uncovered required outcome is rejected', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.states.find((s) => s.id === 'confirmed')!.outcome = { kind: 'success', required: true };
  });
  expectDiagnostic(seal(graph), 'uxg.coverage', 'state[confirmed]');
});

test('a path that ends without a declared outcome is rejected', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.variants.find((v) => v.id === 'desktop-happy-path')!.path = ['submit'];
  });
  expectDiagnostic(seal(graph), 'uxg.outcome', 'variant[desktop-happy-path]');
});

test('actions cannot change actors and handoffs must', () => {
  const action = edit(exampleGraph(), (g) => {
    const handoff = g.journeys[0]!.transitions.find((t) => t.id === 'handoff')!;
    g.journeys[0]!.transitions.push({ ...structuredClone(handoff), id: 'bad-action-handoff', trigger: { ...handoff.trigger, kind: 'action' } });
    g.journeys[0]!.variants.find((v) => v.id === 'desktop-happy-path')!.path =
      ['submit', 'confirm', 'reload-confirmation', 'bad-action-handoff', 'open-case'];
  });
  expectDiagnostic(seal(action), 'uxg.actor', 'transition[bad-action-handoff]');
  const event = edit(exampleGraph(), (g) => {
    g.journeys[0]!.transitions.find((t) => t.id === 'handoff')!.trigger.kind = 'event';
  });
  expectDiagnostic(seal(event), 'uxg.actor', 'transition[handoff]');
});

test('a context value used before its capturing step is rejected', () => {
  const root = mkdtempSync(join(tmpdir(), 'uxg-capture-'));
  writeFileSync(join(root, 'requirements.md'), 'The governing requirement.');
  const graph: UxJourneyGraph = {
    schemaVersion: 1,
    sources: [{ id: 'S', kind: 'requirement', locator: 'requirements.md#case' }],
    actors: [{ id: 'u', role: 'user' }],
    surfaces: [{ id: 's', name: 'Screen' }],
    journeys: [{
      id: 'loop', goal: 'Reuse a captured value only after it is captured.', entryState: 'b',
      states: [
        { id: 'a', actor: 'u', surface: 's', intent: { question: 'Start?', emphasis: 'Start' } },
        { id: 'b', actor: 'u', surface: 's', intent: { question: 'Done?', emphasis: 'Done' }, outcome: { kind: 'success' } },
      ],
      transitions: [
        {
          id: 'cap', from: 'a', to: 'b', trigger: { kind: 'action', binding: 'adapter.cap' },
          captures: { v: 'target.v' },
          assertions: [{ id: 'cap-seen', kind: 'visible', target: 'target.cap', source: 'S' }],
        },
        {
          id: 'use', from: 'b', to: 'a', maxVisits: 1, trigger: { kind: 'event', binding: 'adapter.use' },
          assertions: [{ id: 'use-eq', kind: 'equals', target: 'target.use', valueRef: 'v', source: 'S' }],
        },
      ],
      variants: [{ id: 'bad', priority: 'advisory', fixture: 'f', faultMode: 'none', profiles: { u: 'p' }, path: ['use', 'cap'] }],
    }],
  };
  const { plan, diagnostics } = seal(graph, root);
  assert.equal(plan, null);
  const hit = diagnostics.find((d) => d.code === 'uxg.capture');
  assert.ok(hit, JSON.stringify(diagnostics));
  assert.match(hit!.message, /valueRef v captured at a later step/);
});

test('a missing source document fails sealing', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.sources[0]!.locator = 'specs/does-not-exist.md#anchor';
  });
  expectDiagnostic(seal(graph), 'uxg.source', 'source[PILOT-01]');
});

test('a path actor without a profile binding is rejected', () => {
  const graph = edit(exampleGraph(), (g) => {
    delete g.journeys[0]!.variants.find((v) => v.id === 'desktop-happy-path')!.profiles.reviewer;
  });
  expectDiagnostic(seal(graph), 'uxg.coverage', 'variant[desktop-happy-path]');
});

test('duplicate identifiers are rejected', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.states.push(structuredClone(g.journeys[0]!.states[0]!));
  });
  expectDiagnostic(seal(graph), 'uxg.duplicate', 'state');
});

test('unsupported trigger and assertion kinds are rejected', () => {
  const trigger = edit(exampleGraph(), (g) => {
    ((g.journeys[0]!.transitions.find((t) => t.id === 'submit')!.trigger as unknown) as Record<string, unknown>).kind = 'navigate';
  });
  expectDiagnostic(seal(trigger), 'uxg.trigger', 'transition[submit]');
  const assertion = edit(exampleGraph(), (g) => {
    ((g.journeys[0]!.transitions.find((t) => t.id === 'submit')!.assertions[0] as unknown) as Record<string, unknown>).kind = 'contains';
  });
  expectDiagnostic(seal(assertion), 'uxg.assertion', 'assertion[pending-feedback]');
});

test('equals needs exactly one expected value and visible takes none', () => {
  const missing = edit(exampleGraph(), (g) => {
    delete g.journeys[0]!.transitions.find((t) => t.id === 'confirm')!.assertions[1]!.value;
  });
  expectDiagnostic(seal(missing), 'uxg.assertion', 'assertion[confirmation-submitted]');
  const extra = edit(exampleGraph(), (g) => {
    g.journeys[0]!.transitions.find((t) => t.id === 'submit')!.assertions[0]!.value = 'x';
  });
  expectDiagnostic(seal(extra), 'uxg.assertion', 'assertion[pending-feedback]');
});

test('a declared gap blocks its affected required case without failing compilation', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.gaps = [{ id: 'decide-retention', variants: ['desktop-happy-path'], decision: 'Decide how long the queue retains a withdrawn case.' }];
  });
  const { plan, diagnostics } = seal(graph);
  assert.deepEqual(diagnostics, []);
  assert.ok(plan);
  assert.equal(plan.requiredCount, 2, 'blocked required cases keep the required denominator');
  const blocked = plan.cases.find((c) => c.variant === 'desktop-happy-path')!;
  assert.equal(blocked.blockedBy, 'decide-retention');
  assert.equal(plan.cases.find((c) => c.variant === 'phone-lost-response')!.blockedBy, undefined);
});

test('advisory variants stay out of the required denominator', () => {
  const graph = edit(exampleGraph(), (g) => {
    g.journeys[0]!.variants[0]!.priority = 'advisory';
  });
  const { plan, diagnostics } = seal(graph);
  assert.deepEqual(diagnostics, []);
  assert.ok(plan);
  assert.equal(plan.requiredCount, 1);
  assert.equal(plan.advisoryCount, 1);
});
