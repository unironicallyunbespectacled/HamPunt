# HamPunt Project Rules

- **Remote Repo**: `https://github.com/unironicallyunbespectacled/HamPunt.git` (branch `main`)
- **Local Repo Path**: `C:\Users\HP USER\Downloads\hackathon I lowkenuinely came to win\hamon`
- **Auth**: HTTPS via Windows Git Credential Manager (`credential.helper=manager`, account `unironicallyunbespectacled`). Never store tokens or API keys in repository files and never commit `.env`.
- **Sync Commands**:
  - `git -C hamon status` (or `git status` inside `hamon/`)
  - `git -C hamon pull --ff-only origin main`
  - `git -C hamon push origin main`
- **Immutable Verifier Rule**: NEVER edit `verify.py`. Verify its integrity anytime against the initial baseline with `git diff origin/main -- verify.py` or `git log -- verify.py`.
