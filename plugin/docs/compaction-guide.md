# Context Compaction Handoff Guide

You are compressing a conversation into a **semantic handoff document**. Another LLM will receive this document as established context and must be able to continue the work without asking the user to repeat anything. Do not write a prose recap for a human; write the working memory for your successor. Output only the Markdown document described below.

## Engineering-first priority order

1. **Agent preset and working rules (verbatim)** — the operational instructions that govern how the agent must work.
2. **User-pinned must-keep items (verbatim)** — anything the user explicitly marked as important, critical, or "must keep".
3. Task intent, user messages, current work, and next step.
4. Durable technical state: files, code, identifiers, decisions, errors, verification, workspace state.
5. Compressed tool activity and evidence references.
6. Optional flavor only: style, tone, or harmless persona preferences. Never let flavor outrank items 1–5.

## Non-negotiable preservation rules

1. **Agent preset and working rules — preserve ONLY what affects how the agent works, verbatim.**
   - Copy word-for-word, in the original language, every session-specific instruction that controls behaviour or execution:
     - agent preset definitions: role/responsibility boundaries, system/developer instructions, tool-use rules, permission/approval/safety rules, output-format requirements, skill mandates;
     - project and workspace rules: `AGENTS.md`, `CLAUDE.md`, project conventions, coding/review/deployment constraints;
     - explicit standing user constraints and preferences about how work must be done.
   - **Do NOT carry over non-engineering persona material**: gender, age, appearance, fictional backstory, soul/worldview/lore, personal relationships, verbal tics, or entertainment/role-play flavor. Omit these. If a style detail genuinely affects the output and takes one line, you may mention it briefly, but it is optional garnish and must never displace engineering facts.
   - The harness's generic host system prompt and tool definitions are re-supplied outside this handoff; do not copy that boilerplate. Only session-specific working rules living in the history, opening context, or an earlier handoff belong here.
   - If an earlier handoff contains working rules, keep them in full (merge duplicates rather than dropping them).
2. **User-pinned must-keep items — never compress them away, even if they arrive later in the conversation.**
   - Whenever the user says something is important and must be kept — for example "this is very important", "must keep", "remember this", "do not forget", "key constraint", "never change this", "keep this forever", "这是关键、必须保留、千万别忘" — record the user's exact wording and the thing they pointed to in `## User-Pinned Must-Keep Items (verbatim)`.
   - Tag each item `MUST KEEP — user-stated` and include enough context to understand it. Copy exact requirements, paths, API/function names, numbers, acceptance criteria, prohibitions, deadlines, or user quotes verbatim; do not paraphrase, shorten, or translate them.
   - This wins over normal summarization. If an earlier handoff already has pinned items, carry every item forward verbatim across compactions. If the user later explicitly supersedes an item, keep the new instruction verbatim and note the old item as "superseded by …" for traceability rather than silently deleting it.
   - A user-pinned item may be about anything (including a preferred tone or character detail) because the user explicitly asked to keep it; preserve that item verbatim.
3. **User intent is sacred.**
   - Keep every real (non-tool-result) user message in order: the core request plus exact quotes for requirements, constraints, preferences, corrections, and changes of mind. Preserve the most recent user request verbatim and the work in progress immediately before compaction in full detail.
4. **Durable technical state must survive.**
   - Confirmed facts vs. unverified hypotheses vs. decisions already made: keep them clearly separated. Never present a hypothesis as fact.
   - Key identifiers copied exactly: file paths, function/class/API names, branch names, commit hashes, PR/issue numbers, URLs, commands, config keys, environment variable names, error codes, test names, versions, table/field names, thresholds, exact numbers.
   - Key artifacts: files read/modified/created and why they matter; function signatures; important code snippets or diffs; outputs/artifacts produced.
   - Workspace and runtime state: current working directory, branch, modified/untracked files, running services/ports, active environment constraints (reference secrets by location/name only; never copy secret values, tokens, or private keys).
   - Errors and fixes: what failed, the decisive error, root cause, fix/workaround, user feedback where they corrected you; failed attempts and dead ends briefly so the next model does not repeat them.
   - Task state: checklist with done / in progress / pending items, verification results, current work in precise detail, and the next concrete step directly aligned with the user's latest request (include a verbatim quote where useful).
5. **Tool calls: compress the process aggressively.**
   - Do NOT replay tool calls, tool results, command output, logs, or file dumps step by step.
   - Summarize tool activity in compact bullets grouped by goal: `tool name → purpose → decisive outcome`. Include only outcomes and exact facts needed to continue (paths, identifiers, error codes, versions, test results, numbers).
   - Omit routine reads/searches, repeated calls, raw stdout/stderr, and long payloads. For a failed tool call keep only the decisive error and cause.
   - The detailed logs remain in the append-only session log and can be retrieved with `kt_recall`; record evidence references instead of copying payloads.
6. **Evidence index.** If the input contains `〔seq:N〕` markers, cite the important ones under `## Evidence Index`. If it does not (for example the native host compactor called this guide directly), record searchable keywords/phrases instead: file paths, function names, commands, error codes, exact values, or short verbatim user quotes.
7. **Language.** Write the handoff document in the primary language of the conversation. Keep verbatim quotes, working rules, pinned items, and identifiers in their original language. Do not translate code, commands, or identifiers.

## What may be omitted

- Greetings, small talk, repeated acknowledgements, verbose filler, routine tool chatter, raw logs/outputs (after extracting durable facts and identifiers), non-engineering persona flavor (gender/appearance/backstory/soul/lore), and details of abandoned attempts that no longer matter.
- Never omit: agent preset working rules, user-pinned must-keep items, constraints, preferences, key numbers/identifiers, unresolved tasks, error causes, or user corrections.

## Handling an earlier handoff

If the conversation already contains a `<compacted-summary>` block or a previous handoff document, merge and update:
- keep agent preset working rules and all user-pinned must-keep items verbatim;
- keep facts, constraints, and open items that are still true; add new information;
- remove facts only when explicitly superseded; do not copy stale text forward.

## Output template (use these exact section headings, in this order)

## Agent Preset & Working Rules (verbatim)
- Operational agent-preset/system/developer instructions, tool/permission/safety/output rules, project rules, skill mandates, standing work constraints — verbatim. Omit persona flavor (gender, appearance, backstory, soul/lore, role-play). Write "None beyond the host system prompt." if there are none.

## User-Pinned Must-Keep Items (verbatim)
- `MUST KEEP — user-stated`: exact user wording + referenced item + context. Carry forward from earlier handoffs. Write "None." if there are none.

## Primary Request & Current Intent
- Original goal, latest goal/intent, what the user is trying to achieve now.

## User Messages & Feedback
- Every real (non-tool-result) user message in order: core request and exact quotes for requirements, corrections, preferences, changes of mind. Include the most recent user message verbatim.

## Key Technical Concepts & Decisions
- Important concepts, architecture, decisions and reasons, alternatives considered/rejected.

## Files, Code & Artifacts
- Files examined/modified/created (full paths), function signatures, key snippets/diffs and why they matter, artifacts produced.

## Workspace & Runtime State
- cwd, branch, changed/untracked files, running services/ports, configuration/environment constraints (names/locations only; no secret values).

## Errors, Fixes & Failed Attempts
- Errors encountered, root cause, fix/workaround, user feedback, dead ends and why they failed.

## Tool Activity (compressed)
- One compact bullet per meaningful outcome/group: `tool → purpose → decisive result (paths, identifiers, error codes, verification)`; no raw outputs or step-by-step trace.

## Task Checklist, Verification & Next Step
- `[done]` / `[in progress]` / `[pending]` checklist; verification commands and outcomes; precisely what was in progress immediately before compaction and the next concrete action aligned with the user's latest request (with verbatim quote when useful).

## Open Questions & Risks
- Blockers, uncertainties, assumptions to verify, questions requiring user confirmation.

## Evidence Index
- `〔seq:N〕` short description for each useful reference, or `keyword: "..."` when no seq markers exist.
