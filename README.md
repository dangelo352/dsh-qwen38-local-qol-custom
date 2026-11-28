# Qwen3.8 Local QoL Custom Edition

Qwen3.8 Local settings and backend integration with custom long-session compaction changes.

## Installation

Install into the package-based DSH profile that runs your Host. Back up the profile first. These integrations target the DSH API shapes around 0.2.2 RC5. Check matching package and Host versions before enabling a plugin on another release. The plugins are distributed as Git repositories.

1. Clone `https://github.com/dangelo352/dsh-qwen38-local-qol-custom.git` to a local plugin directory. Install its dependencies in that clone before linking it. The Development section lists the package manager for each plugin.
2. In the chosen DSH profile directory, run `pnpm add 'link:/absolute/path/to/dsh-qwen38-local-qol-custom'`.
3. Add `dsh-qwen38-local-qol` to the existing `dsh.profile.bundles` list in the profile's `package.json`.
4. Apply any configuration below to the profile patch and reload DSH at an idle boundary.

Based on [Yunado/dsh-qwen38-local-qol](https://github.com/Yunado/dsh-qwen38-local-qol). The upstream author, license and documentation are preserved. This standalone edition layers local changes to the Qwen preset and compaction backend over upstream v0.3.8.

### Custom integration

The preset places compaction services and commands in the expected scoped group. The backend budgets summary input, handles retained reasoning, tool results and multimodal placeholders, and writes JSON-safe text checkpoints. If summarization fails without a cancellation and there is enough source text, it can write a bounded excerpt marked as emergency recovery. Review durable workspace and goal state after an emergency checkpoint. Inspect `src/backend.js` for the adapter and `presets/qwen38.patch.yml` for service composition. For upstream provider adapters, reasoning controls and language options, see [upstream documentation](UPSTREAM.md).

### Rollout and diagnostics

Install in an isolated DSH profile first. Select the Qwen38 preset explicitly, set the loopback provider endpoint, and confirm the settings namespace is available. Check that the context window and output cap reflect the server. Run a long benign text task with a tool call and verify that the compacted session retains enough context to follow up. A visible manual Compact command and a working automatic trigger are separate checks.

Do not enable this edition alongside upstream under the same package ID in one profile. If compaction stops after a context or token error, check actual prompt usage, effective compaction trigger, model output budget and summary backend settings. To roll back, restore your backup profile and upstream package link. Use `pnpm install --frozen-lockfile`, `pnpm test` and `pnpm build:client` for development.

## Development

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm build:client
```

Use a separate DSH test profile when changing Host lifecycle hooks. For rollback, remove this plugin from the profile's bundle list, restore any profile settings you edited, then reload DSH.

## Reporting issues

Include DSH version, platform, reproduction steps and the relevant error or event sequence. Use synthetic sessions and redact account, host, token, and workspace information.
