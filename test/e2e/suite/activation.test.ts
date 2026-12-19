import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Real extension host smoke test', () => {
  test('the extension activates and registers its commands', async () => {
    const ext = vscode.extensions.getExtension('Sam3360.secretshield-vscode');
    assert.ok(ext, 'extension not found');
    await ext!.activate();
    assert.ok(ext!.isActive);
    const all = await vscode.commands.getCommands(true);
    for (const c of ['scanWorkspace', 'scanCurrentFile', 'rescan', 'showResults', 'showOutput', 'checkInstallation', 'openSettings', 'createBaseline', 'exportSarif']) {
      assert.ok(all.includes(`secretshield.${c}`), c);
    }
    assert.ok(!all.includes('secretshield.redact'));
  });
});
