import * as assert from 'assert';
import { ScanCoordinator, Semaphore } from '../../src/scanning/coordinator';

suite('Scan coordination', () => {
  test('starting a scan with the same key cancels the older one', () => {
    const c = new ScanCoordinator();
    const a = c.begin('workspace');
    const b = c.begin('workspace');
    assert.ok(a.signal.aborted);
    assert.ok(!b.signal.aborted);
    assert.ok(b.seq > a.seq);
  });
  test('different keys run independently', () => {
    const c = new ScanCoordinator();
    const a = c.begin('file:a');
    const b = c.begin('file:b');
    assert.ok(!a.signal.aborted && !b.signal.aborted);
    assert.strictEqual(c.activeCount, 2);
  });
  test('finish() of a superseded scan does not unregister its replacement', () => {
    const c = new ScanCoordinator();
    const a = c.begin('k');
    const b = c.begin('k');
    a.finish();
    assert.strictEqual(c.activeCount, 1);
    b.finish();
    assert.strictEqual(c.activeCount, 0);
  });
  test('a result from an older scan cannot overwrite a newer one for the same file', () => {
    const c = new ScanCoordinator();
    const workspace = c.begin('workspace'); // seq 1: started first, finishes last
    const file = c.begin('file:x'); // seq 2
    assert.ok(c.claim('x', file.seq));
    assert.ok(!c.claim('x', workspace.seq), 'stale workspace result must be rejected');
    assert.ok(c.claim('y', workspace.seq), 'other files are unaffected');
  });
  test('cancelAll aborts everything', () => {
    const c = new ScanCoordinator();
    const a = c.begin('a');
    const b = c.begin('b');
    assert.strictEqual(c.cancelAll(), 2);
    assert.ok(a.signal.aborted && b.signal.aborted);
    assert.strictEqual(c.activeCount, 0);
  });
});

suite('Semaphore', () => {
  test('limits concurrency and releases in order', async () => {
    const s = new Semaphore(2);
    let active = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        const rel = await s.acquire();
        active++;
        max = Math.max(max, active);
        await new Promise((r) => setTimeout(r, 20));
        active--;
        rel();
      })
    );
    assert.strictEqual(max, 2);
  });
  test('a waiting acquire can be aborted', async () => {
    const s = new Semaphore(1);
    const rel = await s.acquire();
    const c = new AbortController();
    const p = s.acquire(c.signal);
    c.abort();
    await assert.rejects(p);
    rel();
    (await s.acquire())();
  });
  test('release is idempotent', async () => {
    const s = new Semaphore(1);
    const rel = await s.acquire();
    rel();
    rel();
    const a = await s.acquire();
    let second = false;
    const p = s.acquire().then(() => (second = true));
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(second, false, 'double release must not free an extra slot');
    a();
    await p;
  });
});
