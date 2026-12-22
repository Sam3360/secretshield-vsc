# Changelog

## 0.1.1

**Automatic SecretShield setup.** A new user can install the extension, open VS Code and be scanning without installing anything by hand.

- Offers to set up the SecretShield CLI when it is missing (or a non-user-chosen copy is too old/broken). Nothing is installed until you click **Install**; the offer can be snoozed (**Not Now**) or disabled (**Don't Ask Again**, or `secretshield.offerSetupOnStartup`).
- Two installation methods, no administrator rights, no PATH or settings changes:
  - **Python (PyPI)**: private virtual environment in the extension's storage with `pip install secretshield` (works on externally-managed Pythons). Python 3.10+ discovery on Windows (`py -3`), Linux and macOS, skipping Windows Store stubs and the macOS Xcode shim.
  - **Standalone build** from the project's GitHub release for Windows (x64/arm64), Linux (x64) and macOS (Intel/Apple silicon), verified against `SHA256SUMS.txt` (and GitHub's asset digest when available) before it is unpacked or run. Hardened ZIP extraction. HTTPS only, fixed GitHub host allowlist.
  - `pip install --user` fallback when virtual environments are unavailable.
- Verifies the installed program with `secretshield --version` before using it; failed, cancelled or unverifiable installs leave nothing behind.
- Idempotent: an existing working installation (any source) is reused; repeated activation, several windows at once, and repeated commands do not install twice. An explicit `secretshield.executablePath` is always respected.
- Clear progress, cancellation, and recovery (**Retry**, **Try Another Method…**, **Show Output**, **Installation Guide**).
- New commands: **Set Up SecretShield CLI…** and **Remove Extension-Installed SecretShield…**. New setting: `secretshield.offerSetupOnStartup`.
- Resolver order is now: setting → extension-installed copy → `PATH` → standard locations.

Fixes:

- **Open Settings** searched for the old extension id; it now opens this extension's settings.
- The e2e smoke test and README used the old extension id / package name.
- README corrected: SecretShield requires Python 3.10+ (not 3.9).

Privacy: scanning still never uses the network. The extension now contacts the network only for consented setup (pip → PyPI; GitHub releases for the standalone build), in a single module guarded by tests. No telemetry.

## 0.1.0

First local build.

- Workspace and current-file scanning (unsaved buffers supported) using the local SecretShield CLI via SARIF.
- Diagnostics, Problems panel integration and a four-view sidebar.
- Quick actions: inspect, open, rule information, sanitized copy, inline ignore comment, `.secretshieldignore`.
- Baseline creation/status, SARIF export, Auto-Fix in the integrated terminal.
- Executable detection for Windows, Linux and macOS with version checks (SecretShield 0.10.0+).
