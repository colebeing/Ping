# Ping

A personal daily check-in app — "did today go how you wanted?" — tracked across categories (friends, colleagues, family, me), with morning/evening or four-times-daily blocks. Backend: Cloudflare Workers + KV (no ORM). Frontend: vanilla TypeScript + Vite (no framework).

## Read PRINCIPLES.md before any product or design decision

[PRINCIPLES.md](PRINCIPLES.md) is not background reading — it's the filter every feature, UI change, or API design decision on this app should pass through. Read it in full before proposing or implementing anything that isn't a pure bugfix or refactor. The five principles, in short:

1. **Hyperlightweight** — no typing, ≤4 taps, get users out of the app fast.
2. **Hyperavailable** — free and available to everyone; no gatekeeping on the core loop.
3. **Hyperintentional** — every decision has a real reason, not a default or a template.
4. **Hypervisible** — no black boxes; reasoning is documented and defensible, especially anything that makes a claim about the user's own life.
5. **Hyperactive** — optimize for the user's real-world behavior changing, never for time-in-app or satisfaction. Usage/streak-style metrics are backend-only diagnostics, never user-facing gamification.

## How to actually use it

- Before building a feature, check it against all five, not just the one that's obviously relevant — they interact (e.g. Hypervisible's rigor pulls against Hyperlightweight's minimalism; watch for that specific collision).
- When a proposed change would violate one, or two principles pull in different directions, **say so explicitly** rather than silently picking a side. The doc's own "where it's in tension" sections exist because naming a conflict beats hiding it — keep making decisions the same way in conversation.
- When a design question that PRINCIPLES.md left open gets resolved in conversation (a "why," a tension, a metric, a free/paid line), update the relevant section of PRINCIPLES.md in the same session — it's meant to stay current, not calcify as a founding document nobody revisits.
- Don't invent a "why" or resolve an open tension on your own judgment when it's really a product-values call — ask, the way earlier sessions did to fill in the Hyperintentional/Hypervisible/Hyperactive rationale.
