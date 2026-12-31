import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const extractor = fileURLToPath(new URL('../agent-fitness-extract.py', import.meta.url));
const python = ['python3', 'python'].find((bin) => spawnSync(bin, ['--version']).status === 0);

test('an Agent hook refusal takes precedence over the tool error flag', {
  skip: !python && 'Python unavailable',
}, () => {
  const script = [
    'import runpy, sys',
    'classify = runpy.run_path(sys.argv[1])["classify_outcome"]',
    'print(classify("Tool result: PreToolUse:Agent hook error", True)[0])',
    'print(classify("Tool result: hook error", True)[0])',
  ].join('\n');
  const result = spawnSync(python, ['-I', '-B', '-c', script, extractor], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ['refused', 'errored']);
});
