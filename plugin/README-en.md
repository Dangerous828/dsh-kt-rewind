# KT Rewind (dsh-kt-rewind)

### Context compaction replacement with a dedicated guide document (0.2.0)

- **Setting switch**: Settings → "对话整理" → "上下文压缩" → *Use this plugin to replace native compaction (auto compaction, overflow recovery and `/compact`)*. Config field `compactReplaceNative` (default off, persisted through DSH Settings, effective immediately). When on, the host's native BasicCompactionEngine still decides timing/retention/locking/surface replace, but its `summarize()` hook is wrapped to generate the summary from our guide document; when off (or the plugin is disabled) the native prompt is used unchanged.
- **Custom trigger threshold (`compactThresholdPercent`, blank/0 = native)**: a percent input next to the switch. Whenever set to 1–99, the plugin adjusts that engine's effective compaction threshold to `floor(min(contextWindow × p%, contextWindow − outputReservation))` (headroom capped to 0); retained tail ratio is reduced to `min(original, p%/2)` so it stays below the threshold. It applies independently of the takeover switch and takes effect on save.
- **Put what you want to keep into a document**: edit `<dataDir>/compaction-preserve.md` (default `~/.dsh/kt-rewind/compaction-preserve.md`). Its content is appended to the built-in `docs/compaction-guide.md` as "user preservation requirements (must be followed item by item)" for every compaction, both native-takeover and manual. It applies immediately on the next compaction.
- Manual `/kt-rewind compact [focus]` remains available independently; evidence stays addressable via tool `kt_recall` (`seq` / `query`) and `/kt-rewind recall <seq|keyword>`.
- Research basis: ACON (arXiv:2510.00615, compression guidelines) and Semantic Context Handoff (arXiv:2611.24357, state-evidence separation with on-demand evidence recovery).

Install: `dsh plugin --profile desktop add dsh-kt-rewind@0.2.0` (npm package `dsh-kt-rewind`, current 0.2.0), then restart DSH.

Pure DSH plugin for conversation context operations: in-place rewind via the official surface `replace` primitive (model context is really cleared; old rows hidden with a "rewound to here" divider; log append-only), delete a single message, delete a whole turn (keeps later turns), withdraw & resend the last user message (refill draft), rewind-to-here (keeps the selected message and removes only what follows; icon-only action buttons with Chinese tooltips on hover), undo via structured replay of archived events, conversation handoff to a fresh same-workspace session (LLM tool `kt_handoff`, `/kt-rewind handoff` or the sidebar "交接…" menu), and old-conversation tidy (official archive, plugin trash with restore, audit, optional auto checks, settings tab and sidebar actions). It never touches workspace files, git, config, or forks.

Commands: `/kt-rewind [list | <short> | undo | archive … | tidy … | handoff [focus] | selfcheck]`, alias `/kt-handoff [focus]`, tool `kt_handoff`.

See the Chinese `README.md` in this directory for the full documentation, data layout, configuration, Go CLI (`../vacuum`, build with `../scripts/build-vacuum.sh`) and compatibility notes (verified host: DSH 0.3.0-rc.4; a runtime version gate disables the plugin on other readable versions).
