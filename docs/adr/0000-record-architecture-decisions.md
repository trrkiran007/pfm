# ADR-0000: Record architecture decisions

- Status: Accepted
- Date: 2026-11-21

## Context

The BRD (working rule 5) requires every significant technical choice to be recorded as an ADR in
`docs/adr/`. The BRD's stack is a default that may only be changed by recording an ADR. Most of the
code will be written by Claude Code across many sessions with no shared memory, so decisions must be
written down where each session will find them.

## Decision

- Architecture decisions are recorded as Markdown files in `docs/adr/`, named
  `NNNN-kebab-case-title.md`, numbered sequentially and never renumbered.
- Template: Status, Date, Context, Decision, Consequences, Alternatives considered, Related
  requirements.
- Status values: Proposed, Accepted, Superseded by ADR-NNNN, Deprecated.
- An accepted ADR is immutable except for status changes and typo fixes. A change of direction is a
  new ADR that supersedes the old one.
- `docs/adr/README.md` is the index and is updated in the same change as any ADR.
- An ADR is required for: a new dependency in the domain allowlist, a new bounded context or a
  change of context ownership, a new infrastructure component, any exception to a boundary rule,
  any change to a state machine, any deviation from the BRD's recommended stack.
- `CLAUDE.md` summarises the rules that follow from ADRs. If they disagree, the ADR wins and
  `CLAUDE.md` is corrected.
- Questions that are not yet decisions live in `docs/OPEN_QUESTIONS.md`, not in ADRs.

## Consequences

- Each session can load the binding decisions cheaply and cite them in PRs.
- Reversals are visible as supersessions instead of silent edits.
- Small overhead per decision; acceptable given the cost of a wrong financial or tenancy design.

## Alternatives considered

- Decisions in PR descriptions only: not discoverable by a fresh session.
- A single architecture document: becomes stale and hides the history of trade-offs.

## Related requirements

BRD working rules 5 and 7 (section 13); "Recommended stack (default; change by recording an ADR)"
in section 10.
