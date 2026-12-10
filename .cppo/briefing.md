# CPPO project briefing

- VS Code extension in TypeScript; all source is in `src/`, bundled by esbuild into `dist/extension.js`.
- Type-check with `npm run check-types`; `npm run compile` also builds. There is no unit-test suite: verify logic with a small throwaway script outside the repo.
- Match the surrounding style: two-space indent, single quotes, short comments that say why, not what.
- Never change the version in `package.json`, `CHANGELOG.md` or `README.md` unless the task asks.
- Never read, log or send plan tokens, API keys or anything under a provider's credentials files.
- User-facing text (notifications, transcripts, tool results) is plain and short; name the worker and the action.
