const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const REPO_ROOT = path.resolve(__dirname, '../../..');

test('classifies Bugspray self-check files as tests', () => {
  const config = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, '.jscpd-scoped.json'), 'utf8')
  );

  assert.equal(typeof config.testPathRegex, 'string');
  const testPath = new RegExp(config.testPathRegex, 'i');

  assert.equal(testPath.test('apps/server/src/mcp-gateway-self-check.ts'), true);
  assert.equal(testPath.test('cloudflare/mcp-gateway-self-check.ts'), true);
  assert.equal(testPath.test('apps/server/src/mcp-gateway.test.ts'), true);
  assert.equal(testPath.test('apps/server/tests/mcp-gateway.ts'), true);
  assert.equal(testPath.test('apps/server/src/mcp-gateway.ts'), false);
});
