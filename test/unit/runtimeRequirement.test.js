'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '../..');
const minimumNodeVersion = '20.19.0';
const engineRequirement = `>=${minimumNodeVersion}`;

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
}

test('Node.js runtime requirement stays aligned across package, lockfile, and README', () => {
  const packageJson = readJson('package.json');
  const packageLock = readJson('package-lock.json');
  const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8');

  assert.equal(packageJson.engines.node, engineRequirement);
  assert.equal(engineRequirement, `>=${minimumNodeVersion}`);
  assert.deepEqual(packageLock.packages[''].engines, packageJson.engines);
  assert.equal(packageLock.packages[''].engines.node, engineRequirement);
  assert.ok(
    readme.includes(`- **Node.js** (version ${minimumNodeVersion} or later)`),
    'README prerequisites must document the enforced minimum Node.js version.'
  );
  assert.ok(!readme.includes('version 20.19 or later'));
});
