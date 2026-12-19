/** Minimal typed event emitter so the core stays independent of the vscode module. */
export class Emitter<T> {
  private listeners = new Set<(e: T) => void>();
  readonly event = (l: (e: T) => void): { dispose(): void } => {
    this.listeners.add(l);
    return { dispose: () => this.listeners.delete(l) };
  };
  fire(e: T): void {
    for (const l of [...this.listeners]) {
      try {
        l(e);
      } catch (err) {
        // A faulty listener must not break the others.
        console.error('SecretShield listener failed:', err);
      }
    }
  }
  dispose(): void {
    this.listeners.clear();
  }
}
