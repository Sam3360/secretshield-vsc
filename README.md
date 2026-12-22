# SecretShield for Visual Studio Code [![SecretShield Daily Scan](https://github.com/Sam3360/secretshield-vsc/actions/workflows/secretshield.yml/badge.svg)](https://github.com/Sam3360/secretshield-vsc/actions/workflows/secretshield.yml)        [![Publish To Marketplace](https://github.com/Sam3360/secretshield-vsc/actions/workflows/publish.yml/badge.svg)](https://github.com/Sam3360/secretshield-vsc/actions/workflows/publish.yml)

Local-first secret scanning for Visual Studio Code, powered by the [SecretShield](https://github.com/Sam3360/secretshield) security engine.

The extension is a thin, safe front end. All detection is done by the **SecretShield command-line program on your machine**; the extension starts it, reads its SARIF output, and shows the findings in the editor, the Problems panel and a sidebar. It does not contain a second detection engine and has no telemetry. It uses the network only if you ask it to set up SecretShield for you (see [Automatic setup](#automatic-setup)), never to send your code or anything about you anywhere.

> **Install:** [SecretShield by Sam3360 on the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=Sam3360.secretshield-vsc) (extension id `Sam3360.secretshield-vsc`), or search for "SecretShield by Sam3360" in the Extensions view.

_Screenshot placeholder: findings underlined in the editor._

_Screenshot placeholder: the SecretShield sidebar._

_Screenshot placeholder: the Problems panel._

## Features

- **Scan Workspace** – runs `secretshield scan` in each workspace folder (so `secretshield.toml`, `.secretshieldignore`, custom rules and the baseline are all honoured), with a cancellable progress notification. The scan runs in a separate process and never blocks the editor.
- **Scan Current File** – scans exactly what is in the editor, **including unsaved changes**, using the same ignore rules, custom rules and baseline as a workspace scan.
- **Inline diagnostics and the Problems panel** – exact line/column ranges, the SecretShield rule id as the diagnostic code (linked to its help page when SecretShield provides one), and a message explaining why it was flagged. The secret value is never shown.
- **Sidebar** (activity bar) – *Actions*, *Scan Results* (grouped by file, with scanner errors in a separate group), *Scan Summary*, and *Scanner & Configuration* (installation status, version, effective settings, project files).
- **Quick actions** – inspect a finding, open its location, rescan a file, view rule information, copy a sanitized summary, ignore a finding with SecretShield's own inline comment, or add a file to `.secretshieldignore`.
- **Baseline** – create a baseline, see its status; scans automatically honour an existing baseline.
- **SARIF export** – have SecretShield write a SARIF report to a location you choose; existing files are never overwritten without confirmation.
- **Auto-Fix in a terminal** – starts SecretShield's own interactive `--fix` flow in the integrated terminal (see [Redaction and Auto-Fix](#redaction-and-auto-fix)).
- **Automatic setup** – if SecretShield is not installed, the extension offers to install it for you (PyPI in a private virtual environment, or the verified standalone build), with your consent and no administrator rights. See [Automatic setup](#automatic-setup).
- **Installation detection** – finds `secretshield` / `secretshield.exe`, checks the version, and explains how to install or configure it if missing.

### What the findings contain

SecretShield's SARIF output contains the file, exact region, rule id, a message, and the rule's severity level, description and remediation text. It **never contains the secret value**, so the extension never holds one. Severity (error/warning/note) is whatever SecretShield reports for the rule; the extension does not classify anything itself.

## Requirements

- Visual Studio Code **1.85** or newer, on Windows, Linux or macOS (anywhere SecretShield runs).
- A local [SecretShield](https://github.com/Sam3360/secretshield) installation, **version 0.10.0 or newer** (SARIF output with exact columns). Inline ignore comments need **0.13.1+**. Tested with 0.13.2 and 0.10.0. **You do not have to install it yourself:** the extension offers to do it on first run (below). Automatic setup needs either Python 3.10+ with `venv` (for the PyPI method) or a supported platform for the standalone build (Windows x64/arm64, Linux x64, macOS Intel/Apple silicon).
- A local, trusted workspace. Scanning is disabled in [Restricted Mode](https://code.visualstudio.com/docs/editor/workspace-trust) because SecretShield reads rules and configuration from the workspace. Remote/virtual file systems are not supported.

## Installation

### 1. Install the extension

From the Marketplace page above, or from the command line:

```bash
code --install-extension Sam3360.secretshield-vsc
```

Or, from a downloaded `.vsix` file: **Extensions** view → `…` menu → **Install from VSIX…** (or `code --install-extension secretshield-vsc-0.1.1.vsix`).

### 2. First run: automatic setup

Open VS Code. If SecretShield is not installed, a notification explains exactly what would happen and asks first:

> SecretShield, the engine that finds secrets, is not installed yet. Creates a private virtual environment (Python 3.12) in this extension's storage and installs the "secretshield" package from PyPI. No administrator rights; your own Python is not modified. Set it up now?  **[Install]** [Other Options…] [Not Now] [Don't Ask Again]

Click **Install**. A cancellable progress notification shows each step, the result is verified (`secretshield --version`), and you can start scanning immediately. You do not have to edit any setting or environment variable.

Nothing is installed until you click **Install**. **Not Now** (or dismissing the prompt) silences it for a week; **Don't Ask Again** silences it permanently. You can always run **SecretShield: Set Up SecretShield CLI…** from the Command Palette, and **Scan Workspace** also offers **Set Up Automatically** when SecretShield is missing.

### 3. Or install SecretShield yourself

Any of these works; the extension will find it:

```bash
pip install secretshield          # Python 3.10+, any OS
pipx install secretshield         # isolated, recommended if you use pipx
```

or download a prebuilt executable from the [SecretShield releases](https://github.com/Sam3360/secretshield/releases). Check it works: `secretshield --version` should print `secretshield X.Y.Z`.

### Which SecretShield does the extension use?

In this order, never looking in the workspace folder:

1. The `secretshield.executablePath` setting, if set (an absolute path, or a bare command name looked up on `PATH`). **Your setting is always respected**: a wrong value is reported, never silently replaced, and automatic setup will not override it.
2. The copy the extension installed itself (see below).
3. `PATH` (`secretshield`, or `secretshield.exe` on Windows).
4. Standard install locations: `~/.local/bin`, `/usr/local/bin`, `/opt/homebrew/bin`, `/usr/bin`, `~/Library/Python/*/bin` (macOS); `%LOCALAPPDATA%\Programs\SecretShield`, `%ProgramFiles%\SecretShield`, `%APPDATA%\Python\Python*\Scripts` (Windows).

VS Code started from a desktop launcher often has a shorter `PATH` than your terminal, which is why step 4 exists. Use **SecretShield: Select SecretShield Executable…** to pick a file; it is verified before it is saved.

> The `ss` alias is not searched automatically (on Linux `ss` is a different program). You can still set it explicitly.

## Automatic setup

Setup is **offered only when needed**: SecretShield is missing, or a copy found on `PATH` / in a standard location is too old or broken. A working installation, from any source, is always reused and nothing else is installed. Your own `secretshield.executablePath` is never overridden. Setup runs once: re-opening VS Code, opening several windows at once (a lock file serializes them), or running the command again does not install a second copy.

| Method | When | What happens |
|---|---|---|
| **Python (PyPI)**, recommended | Python 3.10+ is found | Creates a private virtual environment in the extension's storage and runs `pip install secretshield` there. Your own Python is not modified; no administrator rights; no PATH changes; immune to "externally managed environment" (PEP 668) errors. Your pip configuration (mirrors, proxies, certificates) is respected. |
| **Standalone build** | Your platform has one (Windows x64/arm64, Linux x64, macOS Intel and Apple silicon) | Downloads SecretShield's prebuilt program from its GitHub release and **verifies it before use** (below). No Python needed. The Windows installer is never run; the portable zip is unpacked instead. |
| **pip for the current user** | Python 3.10+ but `venv` is unavailable (e.g. Debian without `python3-venv`) | `pip install --user secretshield`. Offered under **Other Options…** or after a failure. |

**Python discovery** looks for `py -3` (Windows), `python3`, `python` on `PATH` and in standard locations, requires 3.10+ (what SecretShield itself requires), skips Windows Store placeholders, and on macOS does not start `/usr/bin/python3` while the Xcode command line tools are missing (that would pop up an installer). The workspace folder is never searched.

**How standalone downloads are verified**

1. The release is found through GitHub's release API, or, if that is rate-limited or blocked, through the public `releases/latest` redirect. Only the project's own release (`github.com/Sam3360/secretshield`) is used, and download URLs are rebuilt from the release tag rather than trusted from any response.
2. `SHA256SUMS.txt` is read from the same release. The SHA-256 of the exact bytes received must equal the entry for that file. When GitHub's API also reports a digest for the file, the two must agree.
3. Only then is anything unpacked or made executable. A mismatch, a missing checksum entry, a truncated or oversized download, a malformed archive (path traversal, symlinks, ZIP bombs, bad CRC) or a failed `--version` check discards everything and records nothing.
4. Downloads go over HTTPS only, to a fixed allowlist of GitHub hosts (`github.com`, `api.github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`); redirects to any other host are refused.

**Where things live.** The extension's own storage directory (VS Code's *global storage* for this extension), recorded in `managed-install.json`. **SecretShield: Remove Extension-Installed SecretShield…** deletes only that copy (anything you installed yourself is untouched). Uninstalling the extension from VS Code may leave this folder; run the remove command first if you want it gone.

**If setup fails** you get a plain explanation (no Python, Python too old, no `venv`, `pip` cannot reach PyPI, checksum mismatch, offline, …) with **Retry**, **Try Another Method…**, **Show Output** (full log) and **Installation Guide**. A cancelled or failed setup leaves nothing behind. Re-run it any time with **SecretShield: Set Up SecretShield CLI…**.

## Usage

1. Open a folder and run **SecretShield: Scan Workspace** (Command Palette, or the sidebar).
2. Findings are underlined in the editor and listed in **Problems** and in the sidebar. Click one to jump to it.
3. Fix the finding properly: rotate the credential and move it out of source (for example into an environment variable). Then rescan.
4. For a false positive, use **Ignore Finding (Inline Comment)…** (preview and confirm), or add the file to `.secretshieldignore`.

Right-click in an editor or in the Explorer for **Scan Current File** / **Scan Selected File or Folder**.

### Unsaved changes

**Scan Current File** copies the editor contents to a private temporary directory (mode 0700, files 0600), together with SecretShield's configuration files, runs `secretshield scan .` there and deletes the directory afterwards (also on error, cancel and timeout). This is deliberate: `secretshield scan <file>` skips ignore rules, and baseline fingerprints include the file path, so scanning the real path would behave differently from a workspace scan. A **workspace** scan reads files from disk and warns if open files have unsaved changes.

### Diagnostics stay in step with edits

VS Code does not move diagnostics when you type. The extension shifts the stored ranges as you edit and drops a finding if you edit the flagged text itself; the sidebar marks such files "edited since scan". Rescan to confirm.

### Ignoring findings

| Mechanism | Scope | Done by |
|---|---|---|
| `# secretshield:ignore-next-line[kind]` comment above the line | one finding kind on one line | the extension inserts the comment (unsaved, undoable) after you confirm the preview |
| line in `.secretshieldignore` | a whole file | the extension appends an exact-match line and saves it after you confirm |
| baseline | everything currently reported | `secretshield scan --baseline` via **Create Baseline…** |

A qualified comment hides only the named kind. The same value may also be reported by another detector (for example the generic `high_entropy` rule), which then needs its own ignore. JSON and other languages without comment syntax cannot take an inline comment; use `.secretshieldignore` or a baseline. The extension never ignores anything automatically.

### Redaction and Auto-Fix

SecretShield has **no feature that redacts secrets in source files**: its redaction only affects what it prints. Therefore **there is no `secretshield.redact` command**; inventing one would mean building an unreliable second engine.

What SecretShield does have is interactive **Auto-Fix** (`secretshield scan <file> --fix`) for Python, JavaScript and TypeScript: for each secret you confirm with `y`/`N` in the terminal, it moves the value into a local `.env`, updates `.env.example` and `.gitignore`, and rewrites the line to read an environment variable. **SecretShield: Run Auto-Fix in Terminal…** starts exactly that in the integrated terminal, after a confirmation dialog that lists the files that can change and asks you to save unsaved edits first. Limitations that come from the CLI: no dry-run, no diff preview, and no non-interactive mode. Review the result with source control and rotate the credential.

## Command reference

| Command | ID | What it does |
|---|---|---|
| Scan Workspace | `secretshield.scanWorkspace` | Scan every workspace folder from disk |
| Scan Current File | `secretshield.scanCurrentFile` | Scan the active editor (including unsaved text) |
| Scan Selected File or Folder | `secretshield.scanPath` | Explorer / sidebar context menu |
| Rescan | `secretshield.rescan` | Repeat the last scan |
| Cancel Running Scan | `secretshield.cancelScan` | Stop running scans |
| Show Results | `secretshield.showResults` | Focus the results view |
| Show Output | `secretshield.showOutput` | Open the SecretShield output channel |
| Check Installation | `secretshield.checkInstallation` | Re-detect the executable and version |
| Set Up SecretShield CLI… | `secretshield.setup` | Detect, and with your consent install, SecretShield (no-op if it already works) |
| Remove Extension-Installed SecretShield… | `secretshield.removeManagedInstall` | Delete the copy the extension installed (after confirmation) |
| Select SecretShield Executable… | `secretshield.selectExecutable` | Choose and verify the executable |
| Open Settings | `secretshield.openSettings` | Open this extension's settings |
| Open Installation Guide / Copy pip Install Command | `secretshield.installGuide`, `secretshield.copyInstallCommand` | Installation help |
| Create Baseline… | `secretshield.createBaseline` | `scan --baseline` after confirmation (warns before overwriting) |
| View Baseline Status | `secretshield.baselineStatus` | Entry count and creation time (reads the baseline file read-only) |
| Export Results as SARIF… | `secretshield.exportSarif` | `scan --format sarif --output` to a chosen file |
| Clear Results | `secretshield.clearResults` | Remove findings and diagnostics |
| Run Auto-Fix in Terminal… | `secretshield.autoFix` | Interactive CLI Auto-Fix (see above) |
| Inspect Finding / Open Finding Location / View Detection Rule Information / Ignore Finding / Ignore File / Copy Sanitized Finding Summary | `secretshield.inspectFinding`, `openFinding`, `showRuleInfo`, `ignoreFinding`, `ignoreFile`, `copyFindingSummary` | Finding context actions (sidebar and Problems) |

## Configuration reference

| Setting | Default | Description |
|---|---|---|
| `secretshield.executablePath` | `""` | Absolute path or bare command name of SecretShield. Machine-scoped: it cannot be set by a workspace, so a repository cannot choose which program runs. Takes precedence over everything, including automatic setup. |
| `secretshield.offerSetupOnStartup` | `true` | When SecretShield is missing, show the setup offer at startup (nothing is installed until you agree). User-level only. |
| `secretshield.scanOnSave` | `false` | Scan a file after saving (debounced, silent). |
| `secretshield.scanOnOpen` | `false` | Scan a file when opened. |
| `secretshield.enableDiagnostics` | `true` | Show underlines and Problems entries. Results stay in the sidebar when off. |
| `secretshield.showNotifications` | `true` | Completion notifications. Errors are always shown. |
| `secretshield.excludePatterns` | `[]` | Extra globs passed as `--exclude=PATTERN`. Invalid entries are dropped and reported. |
| `secretshield.scanTimeoutSeconds` | `600` | Stop a scan after this long (10–3600). |

SecretShield's own configuration (`secretshield.toml`, `.secretshieldignore`, `.secretshield-rules.toml`, `.secretshield-baseline.json`) is **not** duplicated in VS Code settings; the CLI reads those files itself.

Defaults are conservative: nothing is scanned unless you ask, at most two SecretShield processes run at once, and every scan has a timeout.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "SecretShield was not found" | Run **SecretShield: Set Up SecretShield CLI…**, or install it yourself and run **Check Installation**; or set `secretshield.executablePath`. |
| Setup says no Python was found | Install Python 3.10+ (python.org, your package manager, or the Microsoft Store), reload VS Code and retry; or let it use the standalone build if offered. |
| Setup says Python cannot create virtual environments | Debian/Ubuntu: `sudo apt install python3-venv`, then retry; or choose **pip for the current user** under *Try Another Method…*. |
| Setup cannot reach PyPI or GitHub | Check your network, proxy and firewall. pip uses your pip configuration and `HTTPS_PROXY`; the standalone method needs `github.com` and `release-assets.githubusercontent.com`. |
| "does not match the published SHA-256 checksum" | The file was corrupted or altered in transit and was discarded. Retry; if it persists, install with pip instead and report it. |
| Setup prompt keeps appearing / never appears | **Not Now** snoozes for a week, **Don't Ask Again** disables it; `secretshield.offerSetupOnStartup` controls it. The manual command always works. |
| Another window is "still setting up" | Two windows started together; the second waits for the first. Retry after it finishes. |
| "…did not identify itself as SecretShield" | The configured file is a different program. |
| "too old" | Run **Set Up SecretShield CLI…** (installs a private up-to-date copy and leaves yours alone), or `pip install --upgrade secretshield` (need 0.10.0+). |
| "Inline ignore comments need 0.13.1" | Upgrade SecretShield. |
| Windows: path rejected | Use the `.exe`. `.bat`/`.cmd` wrappers are refused because they would require a shell. |
| "SecretShield skipped this file" | SecretShield doesn't scan that type by default, the file looks binary, or an ignore rule excludes it. The extension reports this rather than saying "clean". |
| Findings missing from a workspace scan | Check `.secretshieldignore`, `secretshield.toml` and the baseline; "Hidden by baseline" in *Scan Summary* shows how many were suppressed. |
| Everything disabled | The workspace is in Restricted Mode; trust it. |
| Scan errors | They appear under **Scanner errors** in the sidebar (not in Problems) and in **SecretShield: Show Output**. |

## Security and privacy

- **Network access only for setup, only with your consent.** Scanning never touches the network. If you agree to automatic setup the extension may (a) run `pip`, which contacts your configured Python package index (PyPI by default), or (b) download the SecretShield release from GitHub over HTTPS from an exact allowlist of hosts, checksum-verified. All of this lives in one module (`src/setup/httpClient.ts`); a test fails if any other file uses `http`/`https`, raw sockets, `fetch`, or telemetry libraries. It can also open the installation page in *your browser* when you click **Installation Guide**.
- **No telemetry or analytics.** Nothing is collected or sent. Setup requests carry only a generic `User-Agent` and no identifiers.
- **No uploads** of source code or secrets; scanning is by the local CLI only.
- **No silent installs and no unverified programs.** Setup needs your click; downloaded programs are checksum-verified before they are unpacked or made executable; nothing downloaded is run until verified; archives are unpacked defensively; installation never needs administrator rights.
- **Secrets are not handled.** SecretShield's SARIF output has no secret values, so none are held, logged, copied or displayed. The extension logs only paths, counts and rule ids. Copying a finding copies a sanitized one-line summary.
- **No automatic source changes.** Edits happen only after you confirm a preview (ignore comment, `.secretshieldignore` line), or inside SecretShield's own interactive prompt (Auto-Fix).
- **No shell.** The executable is started directly with an argument array; paths and patterns can't be interpreted as shell syntax. Patterns use `--exclude=VALUE` and targets follow `--`, so a leading `-` can't become an option.
- **Executable validation.** Absolute or plain-name only; Windows requires `.exe`; control characters are rejected; the workspace directory and relative `PATH` entries are never searched; the program must identify itself as `secretshield X.Y.Z`.
- **Workspace settings can't pick the program** (`executablePath` is machine-scoped), and scanning is off in untrusted workspaces.
- **Temporary files** (unsaved-buffer scans) live in a `0700` directory with `0600` files, are removed in every code path, and leftovers are removed on deactivation. They are a plaintext copy of your editor text while a scan runs.
- This tool reduces risk; it does not guarantee that all secrets are found. Rotate any credential that has been committed or shared.

## Known limitations

- SecretShield's `--json` output has no column information, so the extension uses its SARIF output instead. Features of the CLI that have no machine-readable output (e.g. `--history` scanning) are not exposed.
- Workspace scans read saved files. Unsaved editors are only scanned by **Scan Current File**.
- Files larger than 5 MB are skipped by **Scan Current File**.
- Auto-Fix has no preview or dry-run, supports only Python/JS/TS, and is interactive only.
- No source "redact" function exists in SecretShield (see above).
- Not exercised here: macOS and Windows runtime behaviour of automatic setup (Python discovery, the Windows zip extraction on real Windows, and platform selection are unit-tested with simulated machines; the real Windows portable zip is downloaded, verified and extracted by an opt-in test on Linux), and a real VS Code extension host (an optional smoke test exists, see Testing).
- Standalone Linux builds target glibc; on musl systems (Alpine) the post-install `--version` check fails cleanly and nothing is kept; use the Python method.
- macOS builds are ad-hoc signed by the SecretShield project, not notarized. Files written by the extension are not quarantined, so they run, but your security policy may differ.
- `pip install --user` installs cannot be rolled back by the extension; run `pip uninstall secretshield` yourself.
- Automatic upgrades are not performed: setup installs once and re-installs only when the copy goes missing or is too old.

## Development

```bash
git clone <this repository>
cd secretshield-vsc
npm install
npm run build        # type-check + bundle to out/extension.js
```

Open the folder in VS Code and press **F5** to launch an Extension Development Host.

Layout:

```
src/
  extension.ts                 activation and wiring
  services.ts                  shared services
  cli/       resolver.ts runner.ts version.ts secretshield.ts manager.ts   locate, run and talk to the CLI
  setup/     service.ts python.ts pypi.ts standalone.ts release.ts zip.ts httpClient.ts store.ts platform.ts errors.ts   automatic setup
  scanning/  resultParser.ts shadow.ts fileScanner.ts workspaceScanner.ts coordinator.ts resultsStore.ts
  diagnostics/diagnosticProvider.ts
  providers/ sidebarProvider.ts ruleDocProvider.ts
  commands/  index.ts scanFlows.ts setupFlows.ts
  utils/     config*.ts ignoreEdit.ts ranges.ts summary.ts logger.ts types.ts emitter.ts
test/        unit/  helpers/  fixtures/  e2e/
```

## Testing

```bash
npm run test:unit    # compiles, then runs the mocha suite
npm run test:e2e     # optional: real VS Code smoke test (downloads VS Code; needs network)
SS_TEST_NETWORK=1 npm run test:unit   # also run the real PyPI / GitHub setup tests (downloads files)
```

The unit suite includes:

- pure-module tests (SARIF parsing, versions, executable resolution for Windows and POSIX with simulated file systems, process runner, ranges, ignore edits, config validation);
- tests with a functional **fake `secretshield` executable** (crashes, bad output, hangs, timeouts, cancellation, temp-file cleanup);
- extension-layer tests against a **hand-written mock of the `vscode` API** (activation, commands, diagnostics, sidebar, ignore, baseline, SARIF export, Auto-Fix terminal, trust, concurrency);
- **automatic-setup tests**: Python discovery on simulated Windows/macOS/Linux machines, pip/venv installation and failure classification, checksum and archive handling (path traversal, symlinks, ZIP bombs, CRC), the hardened HTTPS client against a local server (redirect abuse, truncation, size limits, cancellation, timeouts), the orchestrator (reuse of existing installs, single-flight and cross-window idempotence, retry, cancellation, cleanup, removal) and the consent/prompt flows;
- opt-in **real-service tests** (`SS_TEST_NETWORK=1`): a real venv + `pip install secretshield`, a real GitHub download verified against the real `SHA256SUMS.txt`, real extraction of the real Windows zip, and rejection of a tampered download;
- **integration tests against the real SecretShield CLI**, skipped if it is not installed (`SECRETSHIELD_BIN=/path/to/secretshield` selects a build). They check exact columns including emoji (UTF-16), CRLF, baselines, ignore rules and the ignore comments the extension generates.

The fake `secretshield` used by the tests is launched through a `RunFn` wrapper around the real `runProcess`: directly on Linux/macOS, and as `node <script> <args>` on Windows (which cannot start an extensionless shebang file). `SS_FAKE_FORCE_LAUNCHER=1 npm run test:unit` uses the Windows strategy on any OS, which is how it is verified without a Windows machine.

No real credentials are used. All fixtures contain public example or made-up values (`test/fixtures/README.md`).

## Packaging

```bash
npm run package      # build + vsce package --no-dependencies  ->  secretshield-vsc-<version>.vsix
npx vsce ls          # inspect what will be packaged
```

The package contains only `package.json`, `README.md`, `LICENSE`, `CHANGELOG.md`, the bundled `out/extension.js` and two resource files. Publishing is not part of any npm script: releases are published by `.github/workflows/publish.yml` (Marketplace Trusted Publishing). A published version number can never be reused, so bump `version` in `package.json` (and `CHANGELOG.md`) for every release.

## Contributing

Issues and pull requests are welcome. Please:

1. Keep detection in SecretShield; the extension must not grow its own detectors.
2. Keep the privacy guarantees (no network except consented setup through `src/setup/httpClient.ts`, no telemetry, no secrets in logs/UI).
3. Add tests for behaviour changes and run `npm run build && npm test`.
4. Use only fake values in fixtures.

## License

MIT – see [LICENSE](LICENSE). SecretShield itself is a separate project with its own license.
