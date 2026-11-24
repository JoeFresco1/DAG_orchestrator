# Customer journey mapping and UX review

Use the product specification and design reference to identify how people accomplish their goals. Carry the same journey IDs and expected outcomes from design through browser review and integrated QA.

The proposed [UX journey graph specification](../019-ux-journey-graph/spec.md) defines how to carry those IDs, handoffs, and evidence through Flow 3.

## Map the customer journey

For a new UI build, the design owner should include a compact journey map in the existing design handoff. Start with the primary journey and any distinct role handoff or recovery path required by the product. Derive the map from available requirements, user stories, approved designs, and supplied customer evidence. If review starts with a running product and no map is available, reconstruct it from those sources and record it in the review report.

For each journey, record:

- A stable ID, the user role and goal, the trigger or entry point, and the starting state and data.
- The steps and handoffs that matter to the user. At each step, show what the user needs to know, what action they take, what feedback they get, and what can cause confusion or abandonment.
- The observable outcome that proves the goal was met. Include saved state, confirmation, or the next person's ability to act when the product depends on it.
- The expected recovery path for consequential failures and any role, device, or accessibility needs relevant to the journey.
- The source for each required outcome. Mark assumptions and inferred friction as hypotheses. Surface missing or conflicting expectations and proceed with unaffected journeys.

For example, a requester submits a case and a reviewer picks it up. The journey is complete when the requester can return to a saved confirmation and the reviewer can open the same case with the expected details. A failed submission should be reviewed for clear feedback, retention of entered data, and safe retry wherever those behaviors are required. The design can use the map to decide where feedback, recovery, and ownership need to be visible.

## Review the integrated product

Exercise the primary journeys in the real browser at desktop and mobile widths using representative content and test data. Start at the user's normal entry point and follow the journey through to its outcome. Check relevant role handoffs and confirm that information survives reload or return when persistence matters. Cover the failure and recovery paths most likely to prevent completion or cause rework. Use keyboard navigation for an applicable primary journey and check how focus moves through dialogs, errors, and confirmations.

Assess discoverability, wording, navigation, visual hierarchy, typography, spacing, and feedback in the context of the task. Include relevant loading, empty, validation, and error states. Identify where someone might hesitate, lose context, repeat work, or be unable to continue. Tie visual judgments to an observed example and the effect on the user. Capture screenshots for consequential findings and reference available evidence in the report.

Prioritize required journeys and the highest-impact risks within the run's budget. Record which journey variants were passed, failed, blocked, or untested. A missing fixture, browser failure, or unavailable role should carry a specific reason. A pass requires observing the stated outcome on the reviewed build.

## Hand off findings to integrated QA

Write one report with the reviewed build or preview, the journey map or its reference, and a concise coverage table by journey, role, and viewport. For each finding, record the journey step, expected and observed behavior, user impact, reproduction steps, and evidence. State whether it violates a product requirement or is an advisory usability finding. Prioritize fixes by the user's ability to complete the journey and recover from failure.

Give QA the start state, actions, and expected outcome needed to reproduce the finding. After a repair, replay the affected journey on the updated build and record the observed outcome. Include related journeys if a shared component or handoff changed. Use the build's existing acceptance checks for required outcomes and record any unresolved coverage in the QA report.
