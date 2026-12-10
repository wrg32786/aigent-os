#!/bin/bash
# Hook: Stop — fires when Claude Code session ends or stops
# Reminds the AIgent to run /context-capsule if session had meaningful work

echo "[SESSION] Session ending. If this was a working session, run /context-capsule to save the session state."