# partnerize-kit evaluation · 2026-12-12

Local working tree based on `74c5f00d47b91d1b03719cf4eff81d1fb12cc47a`, package version `2.2.0`. See the [installation and workflow guide](PLUGIN.md). Running `npm run plugin:pack` produces a plugin directory and local marketplace manifests. The separate `npm run plugin:check` command writes a receipt under the temporary directory. ZIPs and evaluation reports were created separately for the local review and are excluded from Git.

## CLI and use case

Use offline link construction for drafts and use conversion reports to reconcile commissions per currency. Both interfaces encoded the destination query and fragment once in a synthetic prf.hn URL. Neither merchant acceptance nor actual attribution was tested.

Invalid flags previously bypassed JSON error reporting. Unknown commands could create SQLite state and request a publisher ID. Both now fail early. The CLI reports 42 commands and three aliases. A shared parser fixes a discrepancy where padded, mixed-case true values could enable writes while CLI and MCP status reported them disabled. The existing permission gates remain in place. Five mutation tools are visible by default.

## Static evaluation

Plugin Eval package 0.1.2 (result engine 0.1.0) scored the prepared plugin **58/100**, with three failing checks. The checkout originally had no plugin manifest or workflow skills. A source-directory score would not be a comparable plugin baseline.

| Skill | Initial | Prepared |
| --- | ---: | ---: |
| `partnerize-conversions` | New | 100 |
| `partnerize-links` | New | 100 |

The checker expects published privacy and terms URLs. Neither was verified for this integration. The package retains third-party license notices, which account for most of the deferred text. Estimated active text is 1,011 tokens and deferred text is 8,864. These are static estimates. No paid model benchmarks, measured usage, directory submission or publication occurred.

To repeat with Plugin Eval available, ask “Evaluate this plugin” or run the following from the checkout.

```sh
PLUGIN="$(npm run --silent plugin:pack)"
plugin-eval start "$PLUGIN" --request "Evaluate this plugin." --format markdown
plugin-eval analyze "$PLUGIN" --format markdown
```

## Execution evidence

- `npm run typecheck`, `npm test` (16 passed, none skipped), `npm run build`, `npm pack --dry-run --ignore-scripts --offline` and `git diff --check` exited 0. No lint script is declared. The three new packaging scripts passed `node --check`.
- `npm run plugin:check` passed on Node 26.15.0. The same check passed on 22.18.0. Both produced the same file digest. Agent Plugins 1.0.0 schemas and skill YAML parsed and validated.
- In temporary homes Codex 0.177.3, Claude Code 2.1.346 and Antigravity 1.5.30 installed and listed the package. Claude strict validation passed. Antigravity reported expected alternate-file notices and a generic icon. No tool name exceeded its limit.
- Verified all payload files in each installed copy and extracted ZIP against the source package. Each copy independently initialized over stdio, listed 15 tools and answered `pz_build_prf_deeplink` on a synthetic fixture. These direct process tests do not establish a model's tool choice.
- Copilot CLI discovered the external plugin. Gemini CLI 0.35.0's installed manifest loader expanded the correct server path. Extension installation in the blank profile stopped with exit 41 for missing authentication. OpenCode 2.5.1 parsed the generated config, but standalone MCP discovery reported no configured servers. VS Code and generic stdio snippets passed local path checks. No end-to-end chat or live provider session was tested.

## Proposed feedback loop

Replay URLs with escaped queries and configured pubref prefixes. Measure destination round trips and duplicate prefixes. Independently test a second site and mixed-currency report. Reject a change that submits a claim, combines unlike currencies or confuses a draft with evidence of attribution.

Use the [review procedure](PLUGIN.md#review-a-recurring-failure) only after observing repeated failures with the same cause. Store the fixture trace, proposed single-skill diff, exact package hash and both split results. Reject any regression or tie. Keep rejected proposals for comparison. The independent holdout, runtime isolation for an optimizer and model capability trial have not been established. No autonomous editing or promotion is enabled.

## Rollback

Disable the new registration and restore the prior verified package. Keep the old directory until its replacement is confirmed.

Format references checked on 2026-12-12 include [Agent Plugins](https://agent-plugins.org/specification), [OpenAI packaging](https://developers.openai.com/plugins/build/plugins), [Claude Code](https://code.claude.com/docs/en/plugins/manifest-reference), [Antigravity](https://antigravity.google/docs/build-plugins/), [Gemini CLI](https://geminicli.com/docs/extensions/reference/), [Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference) and [OpenCode](https://opencode.ai/docs/mcp-servers/). Local test results above apply to the inspected versions.
