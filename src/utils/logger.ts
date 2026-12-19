import * as vscode from 'vscode';

/**
 * Output channel logger. Callers only pass paths, counts and rule ids: SecretShield never gives the extension a
 * secret value (its SARIF has none), and scan text is never logged.
 */
export class Logger {
  private readonly channel: vscode.OutputChannel;
  constructor(name = 'SecretShield') {
    this.channel = vscode.window.createOutputChannel(name);
  }
  private write(level: string, msg: string): void {
    const line = msg.length > 2000 ? msg.slice(0, 2000) + '…' : msg;
    this.channel.appendLine(`${new Date().toISOString()} [${level}] ${line}`);
  }
  info(msg: string): void {
    this.write('info', msg);
  }
  warn(msg: string): void {
    this.write('warn', msg);
  }
  error(msg: string): void {
    this.write('error', msg);
  }
  show(): void {
    this.channel.show(true);
  }
  dispose(): void {
    this.channel.dispose();
  }
}
