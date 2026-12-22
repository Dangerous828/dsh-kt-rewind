# KT Rewind (dsh-kt-rewind)

### Context compaction with a dedicated guide document (0.2.0)

- `/kt-rewind compact [focus]` generates a structured semantic handoff document using `docs/compaction-guide.md` (override with `<dataDir>/compaction-guide.md`), archives earlier messages and replaces them via official surface replace; the last 2 user turns and system prompt stay verbatim; `/kt-rewind undo` restores.
- Evidence stays addressable: tool `kt_recall` (`seq` / `query`) and `/kt-rewind recall <seq|keyword>` retrieve original messages, tool calls and tool results (including hidden ones) from the append-only log, with redaction and context annotations.
- Research basis: ACON (arXiv:2510.00615, compression guidelines) and Semantic Context Handoff (arXiv:2611.24357, state-evidence separation with on-demand evidence recovery).


Install: `dsh plugin --profile desktop add dsh-kt-rewind@0.2.0` (npm package `dsh-kt-rewind`, current 0.2.0), then restart DSH.

Pure DSH plugin for conversation context operations: in-place rewind via the official surface `replace` primitive (model context is really cleared; old rows hidden with a "rewound to here" divider; log append-only), delete a single message, delete a whole turn (keeps later turns), withdraw & resend the last user message (refill draft), rewind-to-here (keeps the selected message and removes only what follows; icon-only action buttons with Chinese tooltips on hover), undo via structured replay of archived events, conversation handoff to a fresh same-workspace session (LLM tool `kt_handoff`, `/kt-rewind handoff` or the sidebar "交接…" menu), and old-conversation tidy (official archive, plugin trash with restore, audit, optional auto checks, settings tab and sidebar actions). It never touches workspace files, git, config, or forks.

Commands: `/kt-rewind [list | <short> | undo | archive … | tidy … | handoff [focus] | selfcheck]`, alias `/kt-handoff [focus]`, tool `kt_handoff`.

See the Chinese `README.md` in this directory for the full documentation, data layout, configuration, Go CLI (`../vacuum`, build with `../scripts/build-vacuum.sh`) and compatibility notes (verified host: DSH 0.3.0-rc.4; a runtime version gate disables the plugin on other readable versions).
