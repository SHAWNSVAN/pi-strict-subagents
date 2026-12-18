#!/bin/sh
# Generic reviewer workspace guard: harness-agnostic, no plugin needed.
# Run before launching ANY reviewer (Pi, CodeBuddy, Codex, ...):
#   sh docs/scripts/reviewer-guard.sh [workspace-dir]
# Exits non-zero unless the workspace is read-only, so a reviewer that
# somehow gains write tools still cannot modify the tree it is judging.
# Pair with a read-only mount/bind of the task worktree, e.g. macOS:
#   diskutil image attach -readonly ...   (or a read-only APFS snapshot)
# Linux:
#   mount --bind -o ro <worktree> <verify-dir>
set -eu
dir="${1:-.}"
# Writable check first: works everywhere, no findmnt dependency.
if [ -w "$dir" ]; then
  # A directory can report writable via ACLs even on a ro mount in rare
  # setups; confirm with an actual probe file that we immediately remove.
  probe="$dir/.reviewer-guard-probe.$$"
  if ( : > "$probe" ) 2>/dev/null; then
    rm -f "$probe"
    echo "reviewer-guard: $dir is writable; refusing to launch reviewer." >&2
    echo "Mount the task worktree read-only first, then re-run." >&2
    exit 1
  fi
fi
echo "reviewer-guard: $dir is read-only; safe to launch reviewer."
