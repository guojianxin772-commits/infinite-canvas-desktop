# AI Team Command Center

AionUi-based modification: adds an "AI Team Command Center" page
(roster / live activity / approvals / task queue / task templates /
leader channel / WorkBuddy onboarding) for SEV's multi-AI team.

- `patch/` — files overlaid onto upstream AionUi
  (https://github.com/iOfficeAI/AionUi, Apache-2.0) at pinned ref
  `e108b6b56b1a6eb99a00904878d0582f657b2908`.
- `leader-bridge/` — minimal local bridge so Muse (leader) can
  dispatch goals from the main chat into the command center.
  Token required, Tailscale private network only, never public.
- Windows installer is built by
  `.github/workflows/build-ai-team-command.yml` and published as a
  GitHub Release (`ai-team-command-v*`). Installer is unsigned:
  SmartScreen -> More info -> Run anyway.

Auto-update is disabled in the patch so the modified build is never
overwritten by upstream releases.
