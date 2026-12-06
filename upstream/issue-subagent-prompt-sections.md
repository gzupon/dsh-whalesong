# [Feature] Let `startActivation` add child system-prompt sections

## Summary

`ctx.subagents.startActivation` has no way to contribute a system-prompt section to a local child. Callers must put task context into the initial `prompt`, where it becomes a user message and enters conversation history. A data-only `promptSections` field on `SubagentStartRequest` (plus a `promptSections` capability) would let a caller attach a small, named, static section to the child's first assembly without touching persona, tool composition, or lifecycle.

## Why this is not just "use a preset"

Agent presets own persona and tool composition, and that is the right default. But a preset is static composition chosen before the child exists; it cannot carry **per-delegation context** that is computed at start time, such as a frozen plan, a task-specific policy digest, or a bounded snapshot of the caller's state. The current workaround is to put that text in `prompt`:

```ts
await ctx.subagents.startActivation({
  provider: 'spawn',
  parent,
  label: 'consult',
  prompt: [{ type: 'text', text: `[PLAN]\n${planText}\n\n[TASK]\n${task}` }],
  // ...
})
```

This works, but the plan is now a user message: it is part of the child's conversation history, can be compacted or replayed, and is indistinguishable from a user authorization. A system section is a better fit for "boundary conditions for this turn".

The same need applies to any plugin that wants a child to see a small caller-supplied policy/context before its first turn without shipping a new preset.

## Current behavior (master, 2026-12-06)

`packages/subagent/subagent/src/types.ts` defines `SubagentStartRequest` with:

- `cwd`, `agentPreset`, `label`, `prompt`, `parent`, `signal`, `agentOptions`, `outputSchema`, `maxDepth`
- no `setup`, no `systemPrompt`, no `promptSections`

`SubagentActivationSpec` only adds `provider`, `label`, `name`, `childId`, `signal`, `delivery`.

Locally the manager already composes the child with an internal `setup` passed to `ctx.agents.create(...)`; that setup applies the preset composition and registers child-scoped persona sections. The public activation path cannot reach it.

## Proposal A (recommended): `promptSections` as data

```ts
interface PromptSectionInput {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly interpolate?: boolean
}

interface SubagentStartRequest {
  // ...existing fields
  readonly promptSections?: readonly PromptSectionInput[]
}

interface SubagentCapabilities {
  // ...existing fields
  readonly promptSections: boolean
}
```

Semantics:

1. Local spawn/fork only. External providers reject the option at start (`UNSUPPORTED_CAPABILITY`) rather than silently dropping it.
2. The manager registers sections on the child's scoped `systemPrompt` after its own composition and before the Agent is published.
3. A section name is required and unique; a reserved `subagent.` namespace is rejected. Duplicate/reserved names fail before the child is created.
4. `text` is plain UTF-8 string data, capped at 32 KiB per section; total cap and ordering follow normal section rules.
5. A section applies to the **first activation** only. Continuation/resume does not re-register it; no prompt text is persisted into session events.
6. `prompt` still carries the task; `promptSections` does not replace it.

## Proposal B (optional, host-only): `setup`

A `setup?: AgentSetup` that the manager composes into the child setup would be more general (tool `restrict()`, variables). It hands the caller the child's scoped context, so it should be gated by a separate `capabilities.setup` and must not be reachable from model-facing delegation tools. Proposal A covers the concrete need without that authority.

## Acceptance

- First child assembly contains the supplied section text; first user message contains only the task.
- Two concurrent children get distinct section text; no cross-contamination.
- Duplicate/reserved names fail before child creation.
- Provider without the capability fails the start, with no partial child.
- Resume/continuation does not re-register the section.
- Over-cap text fails at start.

## Alternatives considered

- **Keep `prompt` only**: zero API change, but the plan remains conversation history and is indistinguishable from user authorization.
- **Custom driver with `ctx.agentLoop.createAgent({ setup })`**: works today, but bypasses the activation manager's capacity, catalog, cancellation, and teardown semantics; a plugin would have to reimplement child composition and disposal.
- **Preset whose plugin reads a shared file**: static preset plus dynamic file is racy across concurrent delegations and turns a system prompt into an implicit IPC channel.

## Willingness

I can prepare a PR against `@deepseek-ai/dsh-subagent` (types, capability gate, manager setup wiring, and tests) if the API direction is acceptable. The consumer is an external plugin (`dsh-whalesong`) that needs to pass a frozen per-task plan as a child system section.
