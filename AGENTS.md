# AGENTS.md

## Project context

This repository is a minimal browser-extension project for an ad-blocking tool. The current workspace is intentionally small and contains a manifest as the primary integration point. There is no established build system, framework, or app scaffolding yet.

## Working conventions for this repo

- Treat this as an extension-only codebase unless the project expands.
- Prefer plain JavaScript, HTML, and CSS over framework-heavy setups unless a specific requirement demands otherwise.
- Keep changes small, explicit, and easy to review.
- Do not assume Node, npm, Vite, React, or another bundle tool exists unless it is added intentionally.
- Prefer browser-native APIs (`chrome.*` or `browser.*`) and simple static assets.

## Manifest and extension rules

- Keep `manifest.json` valid JSON at all times.
- Prefer Manifest V3 unless there is a strong reason to use a different browser-extension model.
- Request only the permissions required for the feature being implemented.
- Avoid unsafe patterns such as inline script execution, broad host permissions, or unnecessary data collection.
- Keep extension behavior explicit and privacy-conscious.

## Recommended project structure

If the project grows, prefer a lean browser-extension layout such as:

- `manifest.json`
- `background/` or `scripts/` for worker logic
- `content/` for content-scripts or injection logic
- `popup/` for UI
- `icons/` for extension assets
- `styles/` or `assets/` for CSS/images

## Validation expectations

- Validate JSON syntax after manifest edits.
- When adding JavaScript, prefer syntax validation and browser-level smoke testing over broad tooling.
- Check that URLs, permissions, and matching rules are aligned with the feature being added.
- If a new feature introduces user-visible behavior, keep the change narrow and test the actual extension flow.

## Best practices for AI agents

- Preserve the lightweight nature of the project.
- Do not introduce unrelated libraries or build infra without a clear need.
- When adding functionality, match the existing minimal-browser-extension style instead of creating a more complex app structure.
- If the repository later gains docs or architecture files, link to them instead of duplicating their content here.
