---
name: navmark-doctor
description: Run a read-only NavMark diagnostics check (SQLite driver, schema version, hooks, 24h hook errors, and repair hints).
---

# /navmark-doctor

1. Call `navmark_drilldown` with `{"ref": "doctor"}` (or read MCP resource `navmark://doctor`).
2. Present the returned health checks as a compact status table (`Check | Status | Detail`).
3. If any check reports `WARN` or `FAIL`, list its suggested `navmark` CLI fix command verbatim.
