const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const TOOL = path.resolve(__dirname, '../bin/jscpd-scoped-i3.js');

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    ...options,
    env: {
      ...process.env,
      ...(options.env || {}),
    },
  });
}

function runTool(repo, args = [], env = {}) {
  return run(process.execPath, [TOOL, ...args], { cwd: repo, env });
}

function writeFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function initRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'jscpd-i3-test-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.equal(run('git', ['init', '-q', '-b', 'main'], { cwd: repo }).status, 0);
  assert.equal(run('git', ['config', 'user.email', 'test@example.com'], { cwd: repo }).status, 0);
  assert.equal(run('git', ['config', 'user.name', 'Test User'], { cwd: repo }).status, 0);
  return repo;
}

function commitAll(repo, message = 'baseline') {
  assert.equal(run('git', ['add', '.'], { cwd: repo }).status, 0);
  assert.equal(run('git', ['commit', '-qm', message], { cwd: repo }).status, 0);
}

function setOriginMain(repo) {
  assert.equal(
    run('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo }).status,
    0
  );
}

function startFeatureBranch(repo) {
  setOriginMain(repo);
  assert.equal(run('git', ['switch', '-qc', 'feature'], { cwd: repo }).status, 0);
}

function assertDuplicateFound(result, expectedPath) {
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, expectedPath);
}

function setupPreexistingCloneWithUnrelatedChange(t) {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  writeFile(
    path.join(repo, 'src/second.ts'),
    `${duplicatedFunction('second')}\nexport const state = 'before';\n`
  );
  commitAll(repo);
  startFeatureBranch(repo);
  writeFile(
    path.join(repo, 'src/second.ts'),
    `${duplicatedFunction('second')}\nexport const state = 'after';\n`
  );
  commitAll(repo, 'change unrelated line');
  return repo;
}

function scanFinding(repo) {
  const result = runTool(repo, ['src/second.ts']);
  assertDuplicateFound(result, /src\/second\.ts/);
  const findingId = result.stderr.match(/\[([a-f0-9]{10})\]/)?.[1];
  assert.ok(findingId, result.stderr);
  return findingId;
}

function duplicatedFunction(name) {
  return `export function ${name}(value: string) {
  const trimmed = value.trim();
  const lowered = trimmed.toLowerCase();
  const parts = lowered.split('.');
  return parts.join('-');
}
`;
}

function duplicatedTestFunction(name) {
  return `export function ${name}(value: string) {
  const trimmed = value.trim();
  const lowered = trimmed.toLowerCase();
  const segments = lowered.split('.');
  const filtered = segments.filter(Boolean);
  const upper = filtered.map((segment) => segment.toUpperCase());
  const joined = upper.join('-');
  const prefixed = \`value-\${joined}\`;
  return prefixed || lowered;
}
`;
}

function duplicatedPythonFunction(name) {
  return `def ${name}(value):
    trimmed = value.strip()
    lowered = trimmed.lower()
    parts = lowered.split('.')
    filtered = [part for part in parts if part]
    return '-'.join(filtered)
`;
}

function vueComponent(script, template) {
  return `<!-- synthetic component -->
<script setup>
${script}
</script>

<template>
${template}
</template>
`;
}

test('reports the scoped iteration and pinned Rust detector versions', () => {
  const result = run(process.execPath, [TOOL, '--version']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^jscpd-scoped-i3 0\.1\.0/m);
  assert.match(result.stdout, /^detector: jscpd 5\.0\.14/m);
});

test('explains automatic and explicit scan scopes', () => {
  const result = run(process.execPath, [TOOL, '--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Automatic scans report clones intersecting changed lines/);
  assert.match(result.stdout, /Explicit file arguments scan the requested files in full/);
});

test('scans edited Python files by default', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.py'), duplicatedPythonFunction('first'));
  writeFile(path.join(repo, 'src/second.py'), duplicatedPythonFunction('second'));

  assertDuplicateFound(runTool(repo), /src\/second\.py/);
});

test('ignores Vue HTML clones that span embedded script blocks', (t) => {
  const repo = initRepo(t);
  writeFile(
    path.join(repo, 'src/FirstCard.vue'),
    vueComponent(
      `import { computed } from 'vue';

const props = defineProps({
  heading: { type: String, required: true },
});

const title = computed(() => props.heading.trim());`,
      `  <main data-view="alpha">
    <h1>{{ title }}</h1>
    <p>Alpha details</p>
  </main>`
    )
  );
  writeFile(
    path.join(repo, 'src/SecondCard.vue'),
    vueComponent(
      `import { ref } from 'vue';

const activePath = ref('/home');
const links = new Map([
  ['/home', 'Home'],
  ['/settings', 'Settings'],
]);`,
      `  <nav aria-label="Beta navigation">
    <a
      v-for="label in links.values()"
      :key="label"
      :href="activePath"
    >{{ label }}</a>
  </nav>`
    )
  );

  const result = runTool(repo, ['--no-suppress', 'src/SecondCard.vue']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /ignored 1 Vue HTML detector artifact/);
});

test('keeps genuine Vue template duplicates', (t) => {
  const repo = initRepo(t);
  const template = `  <section class="shared-card">
    <header class="shared-card__header">
      <h2>{{ title }}</h2>
      <span aria-hidden="true">Shared</span>
    </header>
    <p class="shared-card__body">{{ description }}</p>
  </section>`;
  writeFile(
    path.join(repo, 'src/FirstCard.vue'),
    vueComponent(`const title = 'Alpha';\nconst description = 'First';`, template)
  );
  writeFile(
    path.join(repo, 'src/SecondCard.vue'),
    vueComponent(
      `const state = new Map();\nconst title = state.get('title');\nconst description = state.get('description');`,
      template
    )
  );

  const result = runTool(repo, ['--no-suppress', 'src/SecondCard.vue']);
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /src\/FirstCard\.vue:\d+-\d+/);
  assert.match(result.stderr, /src\/SecondCard\.vue:\d+-\d+/);
  assert.doesNotMatch(result.stderr, /ignored .* Vue HTML detector artifact/);
});

test('scans files committed on the current branch', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.py'), duplicatedPythonFunction('first'));
  commitAll(repo);
  startFeatureBranch(repo);
  writeFile(path.join(repo, 'src/second.py'), duplicatedPythonFunction('second'));
  commitAll(repo, 'feature');

  const result = runTool(repo);
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /src\/second\.py/);
});

test('ignores pre-existing clones outside changed lines', (t) => {
  const repo = setupPreexistingCloneWithUnrelatedChange(t);

  const result = runTool(repo, ['--no-suppress']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /No unsuppressed duplicates found intersecting changed lines/);
});

test('checks adjacent lines when a deletion creates a clone', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  writeFile(
    path.join(repo, 'src/second.ts'),
    duplicatedFunction('second').replace(
      '  const parts',
      "  console.log('unique separator');\n  const parts"
    )
  );
  commitAll(repo);
  startFeatureBranch(repo);
  writeFile(path.join(repo, 'src/second.ts'), duplicatedFunction('second'));
  commitAll(repo, 'remove unique separator');

  assertDuplicateFound(runTool(repo, ['--no-suppress']), /src\/second\.ts/);
});

test('keeps the current file after an added increment that resembles a patch header', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  writeFile(
    path.join(repo, 'src/second.ts'),
    `let counter = 0;\n${duplicatedFunction('second').replace(
      '  const parts',
      "  console.log('unique separator');\n  const parts"
    )}`
  );
  commitAll(repo);
  startFeatureBranch(repo);
  writeFile(
    path.join(repo, 'src/second.ts'),
    `let counter = 0;\n++ counter;\n${duplicatedFunction('second')}`
  );
  commitAll(repo, 'create clone after increment');

  assertDuplicateFound(runTool(repo, ['--no-suppress']), /src\/second\.ts/);
});

test('scans staged duplicates before the first commit', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  writeFile(path.join(repo, 'src/second.ts'), duplicatedFunction('second'));
  assert.equal(run('git', ['add', '.'], { cwd: repo }).status, 0);

  assertDuplicateFound(runTool(repo, ['--no-suppress']), /src\/second\.ts/);
});

test('ignores mnemonic diff prefixes when matching changed lines', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  commitAll(repo);
  startFeatureBranch(repo);
  assert.equal(run('git', ['config', 'diff.mnemonicPrefix', 'true'], { cwd: repo }).status, 0);
  writeFile(path.join(repo, 'src/second.ts'), duplicatedFunction('second'));
  commitAll(repo, 'add duplicate with mnemonic prefixes');

  const result = runTool(repo, ['--no-suppress']);
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /src\/second\.ts/);
});

test('matches changed files whose repository path begins with b', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  commitAll(repo);
  startFeatureBranch(repo);
  writeFile(path.join(repo, 'b/second.ts'), duplicatedFunction('second'));
  commitAll(repo, 'add duplicate below b directory');

  assertDuplicateFound(runTool(repo, ['--no-suppress']), /b\/second\.ts/);
});

test('explicit file scans include pre-existing clones outside changed lines', (t) => {
  const repo = setupPreexistingCloneWithUnrelatedChange(t);

  const result = runTool(repo, ['--no-suppress', 'src/second.ts']);
  assertDuplicateFound(result, /src\/second\.ts/);
  assert.match(result.stderr, /Found 1 unsuppressed duplicate block\(s\) within requested files/);
});

test('scans large files with 5000-line clones and catches the 4/20 clone', (t) => {
  const repo = initRepo(t);
  const longClone = Array.from(
    { length: 5001 },
    (_, index) => `  total += values[${index}];`
  ).join('\n');
  const firstSource = `function first(values: number[]) {
  let total = 0;
${longClone}
  return total;
}
`;
  const secondSource = `function second(values: number[]) {
  let total = 0;
${longClone}
  return total;
}

const VALID_SCORE_AGGREGATIONS = new Set([
  AggregationMethod.Avg,
  AggregationMethod.Min,
  AggregationMethod.Max,
  AggregationMethod.Sum,
  AggregationMethod.Count,
  AggregationMethod.Median,
  AggregationMethod.Mode,
  AggregationMethod.CountDistinct,
]);

const VALID_SCORE_AGGREGATIONS_NO_COUNT = new Set([
  AggregationMethod.Avg,
  AggregationMethod.Min,
  AggregationMethod.Max,
  AggregationMethod.Sum,
  AggregationMethod.Median,
  AggregationMethod.Mode,
  AggregationMethod.CountDistinct,
]);
`;
  writeFile(path.join(repo, 'tools/FirstBuilder.tsx'), firstSource);
  writeFile(path.join(repo, 'tools/LargeBuilder.tsx'), secondSource);

  const result = runTool(repo, ['--no-suppress', 'tools/LargeBuilder.tsx']);
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /tools\/LargeBuilder\.tsx/);
  assert.match(result.stderr, /5\d{3} lines/);
  assert.match(result.stderr, /app, 6 lines, ~23 tokens/);
});

test('keeps 8/60 thresholds for duplicates touching test files', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'tests/first.test.ts'), duplicatedFunction('first'));
  writeFile(path.join(repo, 'tests/second.test.ts'), duplicatedFunction('second'));

  const result = runTool(repo, ['--no-suppress', 'tests/second.test.ts']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /No unsuppressed duplicates found/);

  const loweredResult = runTool(
    repo,
    ['--no-suppress', 'tests/second.test.ts'],
    { JSCPD_TEST_MIN_LINES: '4', JSCPD_TEST_MIN_TOKENS: '20' }
  );
  assert.equal(
    loweredResult.status,
    1,
    `stdout:\n${loweredResult.stdout}\nstderr:\n${loweredResult.stderr}`
  );

  writeFile(path.join(repo, 'tests/first.test.ts'), duplicatedTestFunction('first'));
  writeFile(path.join(repo, 'tests/second.test.ts'), duplicatedTestFunction('second'));
  const largeResult = runTool(repo, ['--no-suppress', 'tests/second.test.ts']);
  assert.equal(
    largeResult.status,
    1,
    `stdout:\n${largeResult.stdout}\nstderr:\n${largeResult.stderr}`
  );
});

test('persists narrow session marks and honors --no-suppress', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  writeFile(path.join(repo, 'src/second.ts'), duplicatedFunction('second'));

  const findingId = scanFinding(repo);

  let result = runTool(repo, ['mark', findingId, 'intentional_tiny']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);

  result = runTool(repo, ['src/second.ts']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stdout, /intentional_tiny=1/);

  result = runTool(repo, ['--no-suppress', 'src/second.ts']);
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});

test('preexisting marks remain merge-base verified', (t) => {
  const repo = initRepo(t);
  writeFile(path.join(repo, 'src/first.ts'), duplicatedFunction('first'));
  writeFile(path.join(repo, 'src/second.ts'), duplicatedFunction('second'));
  commitAll(repo);
  setOriginMain(repo);

  const findingId = scanFinding(repo);

  const result = runTool(repo, ['mark', findingId, 'preexisting', 'present before this task']);
  assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
});
