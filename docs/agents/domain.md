# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

Layout: **single-context**.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root (glossary of domain terms).
- **`docs/03-decisions.md`**: the decision log. This repo's equivalent of ADRs. Read the decisions that touch the area you're about to work in.
- The numbered phase docs in `docs/` (`00-product-spec.md`, `02-technical-plan.md`, etc.) when the topic needs more background.

If any of these files don't exist, **proceed silently**. Don't flag their absence; don't suggest creating them upfront. The `/domain-modeling` skill creates `CONTEXT.md` lazily when terms actually get resolved.

## Recording decisions

Do **not** create a `docs/adr/` folder. New decisions go into `docs/03-decisions.md` as the next `D<n>` entry, following its existing format (**Decided:** date and by whom, **Decision:**, reasoning). Superseded decisions are struck through, never deleted.

## File structure

```
/
├── CONTEXT.md
└── docs/
    ├── 03-decisions.md   ← decision log (ADRs)
    └── NN-*.md           ← phase specs, reviews, plans
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md`. Don't drift to synonyms the glossary explicitly avoids.

If the concept you need isn't in the glossary yet, that's a signal: either you're inventing language the project doesn't use (reconsider) or there's a real gap (note it for `/domain-modeling`).

## Flag decision conflicts

If your output contradicts an existing decision in `docs/03-decisions.md`, surface it explicitly rather than silently overriding:

> _Contradicts D1 (VT campus included), but worth reopening because…_
