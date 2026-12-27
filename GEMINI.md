# Crate - Local Agent Rules

- **Exploration:** Check `graphify-out/GRAPH_REPORT.md` first if present before grepping the repo.
- **Design Systems (Single Source of Truth):**
  - Desktop UI (`src/`): follow `DESIGN_SYSTEM.md` (**Platter 1 Dynamic / P1D**).
  - Mobile UI (`src/mobile/`): follow `PLATTER_ADAPTIVE.md` (**Platter 1 Adaptive / P1A**).
  - Always enforce `.agents/skills/crate-ui-check/SKILL.md` before any UI commit.
- **App-Wide Pattern Sweep:** Whenever fixing a structural UI bug (row dividers, corner radii, badges, headers, telemetry gates, typography), grep across BOTH `src/` and `src/mobile/` and fix every matching instance in the same pass, never just one screen.
- **Token Discipline:** For bulk pattern checks (banned `font-mono`, `title=`, `<select>`, log filtering), run a short PowerShell/Node script that prints only matching lines instead of loading full files into context.
- **Git & Library Safety:** Always branch off `main`, commit locally without pushing, never stage `GEMINI.md` or `.agents/`, and NEVER modify `C:\Users\roblo\Music`.