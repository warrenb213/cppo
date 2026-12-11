# CPPO project briefing

- VS Code extension in TypeScript; all source is in `src/`, bundled by esbuild into `dist/extension.js`.
- Type-check with `npm run check-types`; `npm run compile` also builds. There is no unit-test suite: verify logic with a small throwaway script outside the repo.
- Match the surrounding style: two-space indent, single quotes, short comments that say why, not what.
- Never change the version in `package.json`, `CHANGELOG.md` or `README.md` unless the task asks.
- Never read, log or send plan tokens, API keys or anything under a provider's credentials files.
- User-facing text (notifications, transcripts, tool results) is plain and short; name the worker and the action.

## Lessons from reviews

- Run lengthy checks and plan work in background jobs so polling, cancellation and bounded requests remain responsive. <!-- 2026-12-11 -->
- Make recovery idempotent by checking durable ownership and existing successors before collecting results or launching more work. <!-- 2026-12-11 -->
- Separate connection, stream-idle and overall deadlines, and reset idle timers on received bytes. <!-- 2026-12-11 -->
- Classify failures by their source and preserve provider or CLI diagnostics when deciding fallback or capability. <!-- 2026-12-11 -->
- Verify CLI argument parsing and minimum supported versions before relying on new flags. <!-- 2026-12-11 -->
- Handle optional briefing and review-fix failures without failing or stalling otherwise valid tasks and plans. <!-- 2026-12-11 -->
