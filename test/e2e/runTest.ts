import * as path from 'path';
import { runTests } from '@vscode/test-electron';

/**
 * Launches a real VS Code (downloaded by @vscode/test-electron) and runs test/e2e/suite inside its extension host.
 * This needs network access to download VS Code, so it is separate from `npm test`.
 */
async function main(): Promise<void> {
  const extensionDevelopmentPath = path.resolve(__dirname, '..', '..', '..');
  const extensionTestsPath = path.resolve(__dirname, 'suite', 'index');
  await runTests({ extensionDevelopmentPath, extensionTestsPath, launchArgs: ['--disable-extensions'] });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
