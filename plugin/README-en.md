# KT Rewind (dsh-kt-rewind)

Install: `dsh plugin --profile desktop add dsh-kt-rewind@0.1.1` (npm package `dsh-kt-rewind`, current 0.1.1), then restart DSH.

Pure DSH plugin for conversation context operations: in-place rewind via the official surface `replace` primitive (model context is really cleared; old rows hidden with a "rewound to here" divider; log append-only), delete a single message, delete a whole turn (keeps later turns), withdraw & resend the last user message (refill draft), rewind-to-here (keeps the selected message and removes only what follows; icon-only action buttons with Chinese tooltips on hover), undo via structured replay of archived events, conversation handoff to a fresh same-workspace session (LLM tool `kt_handoff`, `/kt-rewind handoff` or the sidebar "交接…" menu), and old-conversation tidy (official archive, plugin trash with restore, audit, optional auto checks, settings tab and sidebar actions). It never touches workspace files, git, config, or forks.

Commands: `/kt-rewind [list | <short> | undo | archive … | tidy … | handoff [focus] | selfcheck]`, alias `/kt-handoff [focus]`, tool `kt_handoff`.

See the Chinese `README.md` in this directory for the full documentation, data layout, configuration, Go CLI (`../vacuum`, build with `../scripts/build-vacuum.sh`) and compatibility notes (verified host: DSH 0.3.0-rc.4; a runtime version gate disables the plugin on other readable versions).
