import * as path from 'path';
import Mocha = require('mocha');
import * as fs from 'fs';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 60_000 });
  for (const f of fs.readdirSync(__dirname).filter((n) => n.endsWith('.test.js'))) {
    mocha.addFile(path.resolve(__dirname, f));
  }
  return new Promise((resolve, reject) => mocha.run((failures) => (failures ? reject(new Error(`${failures} tests failed.`)) : resolve())));
}
