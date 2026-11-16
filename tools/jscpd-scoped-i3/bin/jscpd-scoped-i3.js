#!/usr/bin/env node

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { version: TOOL_VERSION } = require('../package.json');

const BUNDLED_JSCPD_RUNNER = require.resolve('jscpd/run-jscpd.js');
const REQUIRED_DETECTOR_MAJOR = 5;

const DEFAULT_SCAN_TARGETS = ['.'];

const REASONS = new Set([
  'intentional_tiny',
  'preexisting',
  'exception_reviewed',
]);

const INTENTIONAL_TINY_MAX_LINES = 6;
const INTENTIONAL_TINY_MAX_TOKENS = 50;
const EXCEPTION_REVIEWED_MAX_LINES = 12;
const EXCEPTION_REVIEWED_MAX_TOKENS = 100;

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return result;
}

function tryRun(command, args, cwd) {
  return spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
  });
}

function resolveJscpdRunner(repoRoot) {
  const runner = {
    command: process.execPath,
    argsPrefix: [BUNDLED_JSCPD_RUNNER],
  };
  const versionResult = tryRun(
    runner.command,
    [...runner.argsPrefix, '--version'],
    repoRoot
  );
  if (versionResult.error || versionResult.status !== 0) {
    const detail = versionResult.error?.message || versionResult.stderr.trim();
    throw new Error(`Unable to start the bundled jscpd detector${detail ? `: ${detail}` : '.'}`);
  }

  const versionOutput = `${versionResult.stdout}\n${versionResult.stderr}`.trim();
  const versionMatch = versionOutput.match(/\b(?:jscpd|cpd)\s+(\d+)\.(\d+)\.(\d+)\b/i);
  if (!versionMatch || Number(versionMatch[1]) !== REQUIRED_DETECTOR_MAJOR) {
    throw new Error(
      `jscpd-scoped-i3 requires jscpd v${REQUIRED_DETECTOR_MAJOR}; detector reported "${versionOutput || 'unknown'}".`
    );
  }

  return {
    ...runner,
    version: `${versionMatch[1]}.${versionMatch[2]}.${versionMatch[3]}`,
  };
}

function hash(value, length = 16) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, length);
}

function splitLines(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function getSuccessfulStdout(command, args, cwd) {
  const result = tryRun(command, args, cwd);
  if (result.error || result.status !== 0) return '';
  return String(result.stdout || '').trim();
}

function normalizeRelative(filePath, repoRoot) {
  let normalized = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (repoRoot && path.isAbsolute(normalized)) {
    const relative = path.relative(repoRoot, normalized).replace(/\\/g, '/');
    if (relative && !relative.startsWith('../') && relative !== '..') {
      normalized = relative;
    }
  }
  return normalized.replace(/^\.\//, '');
}

function normalizeReportedPath(filePath, repoRoot, format) {
  const reportedPath = String(filePath || '');
  const formatSuffix = format ? `:${format}` : '';
  const sourcePath =
    formatSuffix && reportedPath.endsWith(formatSuffix)
      ? reportedPath.slice(0, -formatSuffix.length)
      : reportedPath;
  return normalizeRelative(sourcePath, repoRoot);
}

function getRepoRoot() {
  const result = run('git', ['rev-parse', '--show-toplevel'], process.cwd());
  if (result.status !== 0) {
    throw new Error('Not inside a git repository.');
  }
  return result.stdout.trim();
}

function getGitMetadataRoot(repoRoot) {
  const absoluteGitDir = run('git', ['rev-parse', '--absolute-git-dir'], repoRoot);
  if (absoluteGitDir.status === 0 && absoluteGitDir.stdout.trim()) {
    return path.join(absoluteGitDir.stdout.trim(), 'jscpd-scoped-i3');
  }

  const gitDir = run('git', ['rev-parse', '--git-dir'], repoRoot);
  if (gitDir.status !== 0 || !gitDir.stdout.trim()) {
    throw new Error('Unable to resolve git metadata directory.');
  }

  const resolvedGitDir = path.isAbsolute(gitDir.stdout.trim())
    ? gitDir.stdout.trim()
    : path.join(repoRoot, gitDir.stdout.trim());
  return path.join(resolvedGitDir, 'jscpd-scoped-i3');
}

function getScanBaseRef(repoRoot) {
  const remoteHead = getSuccessfulStdout(
    'git',
    ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'],
    repoRoot
  );
  if (remoteHead && getVerifiedRef(repoRoot, remoteHead)) return remoteHead;

  const fallbackRefs = [
    'origin/main',
    'origin/master',
    'origin/dev-next',
    'origin/dev',
    'main',
    'master',
    'dev-next',
    'dev',
  ];
  return fallbackRefs.find((ref) => getVerifiedRef(repoRoot, ref)) || '';
}

function getComparison(repoRoot) {
  const baseRef = getScanBaseRef(repoRoot);
  return {
    baseRef,
    mergeBase: baseRef
      ? getSuccessfulStdout('git', ['merge-base', 'HEAD', baseRef], repoRoot)
      : '',
  };
}

function getEditedFiles(repoRoot, comparison) {
  const unstaged = run('git', ['diff', '--name-only', '--diff-filter=ACMR'], repoRoot);
  const staged = run('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], repoRoot);
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard'], repoRoot);
  if (unstaged.status !== 0 || staged.status !== 0 || untracked.status !== 0) {
    throw new Error('Unable to read edited files from git state.');
  }

  const committed = comparison.mergeBase
    ? run(
        'git',
        ['diff', '--name-only', '--diff-filter=ACMR', comparison.mergeBase, 'HEAD'],
        repoRoot
      )
    : { status: 0, stdout: '' };
  if (committed.status !== 0) {
    throw new Error(`Unable to read branch changes from ${comparison.baseRef}.`);
  }

  return Array.from(
    new Set([
      ...splitLines(committed.stdout),
      ...splitLines(unstaged.stdout),
      ...splitLines(staged.stdout),
      ...splitLines(untracked.stdout),
    ])
  );
}

function getChangedLineRanges(repoRoot, mergeBase) {
  const comparisonBase = mergeBase || getVerifiedRef(repoRoot, 'HEAD');
  const diffOptions = [
    '--unified=0',
    '--no-color',
    '--no-ext-diff',
    '--no-prefix',
    '--diff-filter=ACMR',
  ];
  const diffs = comparisonBase
    ? [
        run(
          'git',
          ['-c', 'core.quotePath=false', 'diff', ...diffOptions, comparisonBase, '--'],
          repoRoot
        ),
      ]
    : [
        run(
          'git',
          ['-c', 'core.quotePath=false', 'diff', '--cached', ...diffOptions, '--'],
          repoRoot
        ),
        run('git', ['-c', 'core.quotePath=false', 'diff', ...diffOptions, '--'], repoRoot),
      ];
  const untracked = run('git', ['ls-files', '--others', '--exclude-standard'], repoRoot);
  if (diffs.some((diff) => diff.status !== 0) || untracked.status !== 0) {
    throw new Error('Unable to read changed line ranges from git state.');
  }

  const rangesByFile = new Map();
  for (const diff of diffs) {
    let currentFile = '';
    let inPatchHeader = false;
    for (const line of diff.stdout.split('\n')) {
      if (line.startsWith('diff --git ')) {
        currentFile = '';
        inPatchHeader = true;
        continue;
      }
      if (inPatchHeader && line.startsWith('+++ ')) {
        const reportedPath = line.slice(4).trim();
        currentFile =
          reportedPath === '/dev/null' ? '' : normalizeRelative(reportedPath, repoRoot);
        continue;
      }
      if (!line.startsWith('@@')) continue;
      inPatchHeader = false;
      if (!currentFile) continue;
      const hunk = line.match(/\+(\d+)(?:,(\d+))?/);
      if (!hunk) continue;
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      if (!rangesByFile.has(currentFile)) rangesByFile.set(currentFile, []);
      rangesByFile.get(currentFile).push(
        count === 0
          ? { start: Math.max(1, start - 1), end: Math.max(1, start) }
          : { start, end: start + count - 1 }
      );
    }
  }

  for (const filePath of splitLines(untracked.stdout)) {
    const normalized = normalizeRelative(filePath, repoRoot);
    const absolutePath = path.join(repoRoot, normalized);
    const lineCount = fs.readFileSync(absolutePath, 'utf8').split(/\r?\n/).length;
    rangesByFile.set(normalized, [{ start: 1, end: Math.max(1, lineCount) }]);
  }
  return rangesByFile;
}

function loadRepoConfig(repoRoot) {
  const configPath = path.join(repoRoot, '.jscpd-scoped.json');
  if (!fs.existsSync(configPath)) return {};
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(`Invalid JSON in ${configPath}`);
  }
}

function getVerifiedRef(repoRoot, ref) {
  if (!ref) return '';
  return getSuccessfulStdout('git', ['rev-parse', '--verify', `${ref}^{commit}`], repoRoot);
}

function getPreexistingBaseRef(repoRoot, config) {
  const configuredRef =
    (process.env.JSCPD_PREEXISTING_BASE_REF || '').trim() ||
    String(config.preexistingBaseRef || '').trim();
  if (configuredRef) {
    return {
      label: configuredRef,
      commit: getVerifiedRef(repoRoot, configuredRef),
    };
  }

  const upstreamRef = getSuccessfulStdout(
    'git',
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'],
    repoRoot
  );
  if (upstreamRef) {
    return {
      label: upstreamRef,
      commit: getVerifiedRef(repoRoot, upstreamRef),
    };
  }

  for (const fallbackRef of ['origin/main', 'origin/dev-next', 'origin/dev']) {
    const commit = getVerifiedRef(repoRoot, fallbackRef);
    if (commit) {
      return {
        label: fallbackRef,
        commit,
      };
    }
  }

  return {
    label: '',
    commit: '',
  };
}

function getMergeBase(repoRoot, baseRef) {
  if (!baseRef.commit) return '';
  return getSuccessfulStdout('git', ['merge-base', 'HEAD', baseRef.commit], repoRoot);
}

function getFileAtCommit(repoRoot, commit, relativePath) {
  const result = tryRun('git', ['show', `${commit}:${relativePath}`], repoRoot);
  if (result.error || result.status !== 0) return '';
  return String(result.stdout || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function hasEndpointContentAtCommit(repoRoot, commit, endpoint) {
  if (!endpoint.lineCount || !endpoint.contentHash) return false;

  const fileText = getFileAtCommit(repoRoot, commit, endpoint.name);
  if (!fileText) return false;

  const lines = fileText.split('\n');
  if (lines.length < endpoint.lineCount) return false;

  for (let index = 0; index <= lines.length - endpoint.lineCount; index += 1) {
    const candidateText = lines.slice(index, index + endpoint.lineCount).join('\n');
    if (hash(candidateText, 24) === endpoint.contentHash) {
      return true;
    }
  }

  return false;
}

function validatePreexistingMark(repoRoot, config, signature) {
  const baseRef = getPreexistingBaseRef(repoRoot, config);
  const mergeBase = getMergeBase(repoRoot, baseRef);
  if (!mergeBase) {
    throw new Error(
      'preexisting requires a comparable base ref. Set JSCPD_PREEXISTING_BASE_REF or configure preexistingBaseRef.'
    );
  }

  const missingEndpoints = signature.endpoints.filter(
    (endpoint) => !hasEndpointContentAtCommit(repoRoot, mergeBase, endpoint)
  );
  if (missingEndpoints.length > 0) {
    const missingList = missingEndpoints.map(formatEndpoint).join(', ');
    throw new Error(
      `preexisting requires each duplicated block to exist at merge-base ${mergeBase.slice(0, 12)} (${baseRef.label}). Missing: ${missingList}.`
    );
  }
}

function sanitizeSessionName(sessionName) {
  const sanitized = String(sessionName || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return sanitized || 'default';
}

function getCurrentBranch(repoRoot) {
  const branch = run('git', ['branch', '--show-current'], repoRoot);
  if (branch.status === 0 && branch.stdout.trim()) {
    return branch.stdout.trim();
  }
  return 'detached-head';
}

function ensureStateRoot(repoRoot) {
  const stateRoot = getGitMetadataRoot(repoRoot);
  fs.mkdirSync(path.join(stateRoot, 'sessions'), { recursive: true });
  return stateRoot;
}

function resolveSession(repoRoot, explicitSession) {
  const stateRoot = ensureStateRoot(repoRoot);
  const currentSessionPath = path.join(stateRoot, 'current-session');
  let sessionName = '';
  let source = '';

  if (explicitSession) {
    sessionName = explicitSession;
    source = '--session';
  } else if ((process.env.JSCPD_SCOPED_I3_SESSION || '').trim()) {
    sessionName = process.env.JSCPD_SCOPED_I3_SESSION.trim();
    source = 'JSCPD_SCOPED_I3_SESSION';
  } else if (fs.existsSync(currentSessionPath)) {
    sessionName = fs.readFileSync(currentSessionPath, 'utf8').trim();
    source = 'session use';
  } else {
    sessionName = getCurrentBranch(repoRoot);
    source = 'git branch';
  }

  const name = sanitizeSessionName(sessionName);
  return {
    name,
    source,
    stateRoot,
    currentSessionPath,
    sessionPath: path.join(stateRoot, 'sessions', `${name}.json`),
  };
}

function createEmptySession(name) {
  const now = new Date().toISOString();
  return {
    version: 3,
    session: name,
    createdAt: now,
    updatedAt: now,
    marks: [],
    lastScan: null,
  };
}

function loadSession(sessionInfo) {
  if (!fs.existsSync(sessionInfo.sessionPath)) {
    return createEmptySession(sessionInfo.name);
  }

  let session;
  try {
    session = JSON.parse(fs.readFileSync(sessionInfo.sessionPath, 'utf8'));
  } catch {
    throw new Error(`Invalid JSON in ${sessionInfo.sessionPath}`);
  }

  if (!session || typeof session !== 'object') {
    throw new Error(`Invalid session file: ${sessionInfo.sessionPath}`);
  }

  session.version = 3;
  session.session = session.session || sessionInfo.name;
  session.createdAt = session.createdAt || new Date().toISOString();
  session.updatedAt = session.updatedAt || session.createdAt;
  session.marks = Array.isArray(session.marks) ? session.marks : [];
  session.lastScan = session.lastScan || null;
  return session;
}

function saveSession(sessionInfo, session) {
  fs.mkdirSync(path.dirname(sessionInfo.sessionPath), { recursive: true });
  session.updatedAt = new Date().toISOString();
  const tempPath = `${sessionInfo.sessionPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, `${JSON.stringify(session, null, 2)}\n`);
  fs.renameSync(tempPath, sessionInfo.sessionPath);
}

function toPositiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

function isPathInside(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

const fileContentCache = new Map();

function readFileText(repoRoot, relativePath) {
  const absolutePath = path.resolve(repoRoot, relativePath);
  if (!isPathInside(repoRoot, absolutePath)) {
    return '';
  }

  if (!fileContentCache.has(absolutePath)) {
    let text = '';
    try {
      text = fs.readFileSync(absolutePath, 'utf8');
    } catch {
      text = '';
    }
    fileContentCache.set(absolutePath, text.replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  }

  return fileContentCache.get(absolutePath);
}

function getRangeText(repoRoot, relativePath, start, end, rawFile) {
  const text = readFileText(repoRoot, relativePath);
  if (text) {
    const lines = text.split('\n');
    return lines.slice(start - 1, end).join('\n');
  }

  const fallback = rawFile.fragment || rawFile.source || rawFile.text || '';
  return String(fallback).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function countApproxTokens(text) {
  const matches = String(text).match(
    /[A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?|=>|===|!==|==|!=|<=|>=|&&|\|\||[{}()[\].,;:+\-*/%!?<>]/g
  );
  return matches ? matches.length : 0;
}

function getEndpointRange(repoRoot, rawFile, format) {
  const name = normalizeReportedPath(rawFile?.name || '', repoRoot, format);
  const start = toPositiveInteger(rawFile?.start || rawFile?.startLine || rawFile?.startLoc?.line, 1);
  const end = toPositiveInteger(rawFile?.end || rawFile?.endLine || rawFile?.endLoc?.line, start);
  return { name, start, end };
}

function buildEndpoint(repoRoot, rawFile, format) {
  const { name, start, end } = getEndpointRange(repoRoot, rawFile, format);
  const rangeText = getRangeText(repoRoot, name, start, end, rawFile || {});
  const lineCount = Math.max(0, end - start + 1);

  return {
    name,
    start,
    end,
    lineCount,
    tokenCount: countApproxTokens(rangeText),
    contentHash: hash(rangeText, 24),
  };
}

function cloneTouchesChangedLines(clone, repoRoot, changedLineRanges) {
  return [clone.firstFile, clone.secondFile].some((rawFile) => {
    const endpoint = getEndpointRange(repoRoot, rawFile || {}, clone.format);
    return (changedLineRanges.get(endpoint.name) || []).some(
      (range) => endpoint.start <= range.end && endpoint.end >= range.start
    );
  });
}

function isVueHtmlBoundaryArtifact(clone, repoRoot, minLines, minTokens) {
  if (clone.format !== 'html') return false;

  const outerSegmentsByEndpoint = [clone.firstFile, clone.secondFile].flatMap((rawFile) => {
    const endpoint = buildEndpoint(repoRoot, rawFile || {}, clone.format);
    if (!endpoint.name.toLowerCase().endsWith('.vue')) return [];

    const rangeText = getRangeText(
      repoRoot,
      endpoint.name,
      endpoint.start,
      endpoint.end,
      rawFile || {}
    );
    const outerSegments = rangeText.split(
      /^[ \t]*<(?:script\b[^>]*>[\s\S]*?^[ \t]*<\/script\s*>|style\b[^>]*>[\s\S]*?^[ \t]*<\/style\s*>)[ \t]*$/gim
    );
    return outerSegments.length > 1 ? [outerSegments] : [];
  });

  const hasQualifyingSegment = (segments) =>
    segments.some((segment) => {
      const lineCount = segment.trim() ? segment.trim().split('\n').length : 0;
      return lineCount >= minLines && countApproxTokens(segment) >= minTokens;
    });

  // jscpd can join Vue HTML tokens across ignored embedded blocks. Keep the clone
  // whenever both endpoints still contain an independently qualifying HTML segment.
  return (
    outerSegmentsByEndpoint.length === 2 &&
    outerSegmentsByEndpoint.some((segments) => !hasQualifyingSegment(segments))
  );
}

function compareEndpoints(left, right) {
  return (
    left.name.localeCompare(right.name) ||
    left.contentHash.localeCompare(right.contentHash) ||
    left.start - right.start ||
    left.end - right.end
  );
}

function buildFindingFromClone(clone, repoRoot, testPathRe) {
  const first = buildEndpoint(repoRoot, clone.firstFile || {}, clone.format);
  const second = buildEndpoint(repoRoot, clone.secondFile || {}, clone.format);
  const endpoints = [first, second].sort(compareEndpoints);
  const stableBaseKey = hash(
    JSON.stringify(endpoints.map((endpoint) => ({
      name: endpoint.name,
      contentHash: endpoint.contentHash,
    }))),
    32
  );
  const strictKey = endpoints
    .map((endpoint) => `${endpoint.name}:${endpoint.start}-${endpoint.end}`)
    .join('|');
  const cloneLines = toPositiveInteger(
    clone.lines || clone.duplicatedLines || clone.lineCount,
    Math.max(...endpoints.map((endpoint) => endpoint.lineCount))
  );
  const cloneTokens = toPositiveInteger(
    clone.tokens || clone.duplicatedTokens || clone.tokenCount,
    Math.max(...endpoints.map((endpoint) => endpoint.tokenCount))
  );

  return {
    clone,
    id: '',
    signature: {
      stableBaseKey,
      stableKey: '',
      strictKey,
      occurrenceIndex: 0,
      lines: cloneLines,
      tokens: cloneTokens,
      isTestClone: endpoints.some((endpoint) => testPathRe.test(endpoint.name)),
      endpoints,
    },
  };
}

function assignOccurrenceKeys(findings) {
  const groups = new Map();
  for (const finding of findings) {
    const key = finding.signature.stableBaseKey;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(finding);
  }

  for (const group of groups.values()) {
    group.sort((left, right) => left.signature.strictKey.localeCompare(right.signature.strictKey));
    group.forEach((finding, index) => {
      finding.signature.occurrenceIndex = index + 1;
      finding.signature.stableKey = `${finding.signature.stableBaseKey}#${index + 1}`;
      finding.id = hash(finding.signature.stableKey, 10);
    });
  }
}

function runJscpdScan({
  repoRoot,
  scanTargets,
  formats,
  minLines,
  minTokens,
  maxLines,
  maxSize,
  runner,
}) {
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jscpd-scoped-i3-'));
  const reportPath = path.join(reportDir, 'jscpd-report.json');
  const args = [
    ...runner.argsPrefix,
    '--reporters',
    'json',
    ...(formats ? ['--format', formats] : []),
    '--min-lines',
    String(minLines),
    '--min-tokens',
    String(minTokens),
    '--max-lines',
    String(maxLines),
    '--max-size',
    String(maxSize),
    '--absolute',
    '--exit-code',
    '0',
    '--no-colors',
    '--no-tips',
    '--output',
    reportDir,
    '--silent',
    '--',
    ...scanTargets,
  ];

  try {
    const result = run(runner.command, args, repoRoot);
    if (![0, 1].includes(result.status)) {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      throw new Error(`jscpd failed with exit code ${result.status}.`);
    }
    if (!fs.existsSync(reportPath) && result.status === 0) {
      return [];
    }
    if (!fs.existsSync(reportPath)) {
      throw new Error(`Missing report file: ${reportPath}`);
    }

    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    return Array.isArray(report.duplicates) ? report.duplicates : [];
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

function formatEndpoint(endpoint) {
  return `${endpoint.name}:${endpoint.start}-${endpoint.end}`;
}

function formatFinding(finding) {
  const signature = finding.signature;
  const label = signature.isTestClone ? 'test' : 'app';
  const endpoints = signature.endpoints.map(formatEndpoint);
  return [
    `[${finding.id}] ${label}, ${signature.lines} lines, ~${signature.tokens} tokens`,
    `- ${endpoints[0]}`,
    `  ${endpoints[1]}`,
  ].join('\n');
}

function serializeFinding(finding) {
  return {
    id: finding.id,
    signature: finding.signature,
    display: formatFinding(finding),
  };
}

function formatReasonCounts(suppressed) {
  const counts = new Map();
  for (const item of suppressed) {
    const reason = item.mark.reason || 'unknown';
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => `${reason}=${count}`)
    .join(', ');
}

function validateMark(reason, note, signature, context = {}) {
  if (!REASONS.has(reason)) {
    throw new Error(
      `Unknown mark reason "${reason}". Allowed reasons: ${Array.from(REASONS).join(', ')}.`
    );
  }

  if (reason === 'intentional_tiny') {
    if (signature.isTestClone) {
      throw new Error('intentional_tiny is only allowed for app-code duplicates, not test duplicates.');
    }
    if (
      signature.lines > INTENTIONAL_TINY_MAX_LINES ||
      signature.tokens > INTENTIONAL_TINY_MAX_TOKENS
    ) {
      throw new Error(
        `intentional_tiny only allows duplicates up to ${INTENTIONAL_TINY_MAX_LINES} lines / ${INTENTIONAL_TINY_MAX_TOKENS} tokens. This finding is ${signature.lines} lines / ~${signature.tokens} tokens.`
      );
    }
    return;
  }

  if (!note.trim()) {
    throw new Error(`${reason} requires a note.`);
  }

  if (reason === 'preexisting') {
    validatePreexistingMark(context.repoRoot, context.config || {}, signature);
    return;
  }

  if (
    reason === 'exception_reviewed' &&
    (signature.lines > EXCEPTION_REVIEWED_MAX_LINES ||
      signature.tokens > EXCEPTION_REVIEWED_MAX_TOKENS)
  ) {
    throw new Error(
      `exception_reviewed only allows duplicates up to ${EXCEPTION_REVIEWED_MAX_LINES} lines / ${EXCEPTION_REVIEWED_MAX_TOKENS} tokens. This finding is ${signature.lines} lines / ~${signature.tokens} tokens.`
    );
  }
}

function findById(items, id, label) {
  if (!id || id.length < 4) {
    throw new Error(`${label} id must be at least 4 characters.`);
  }

  const exactMatch = items.find((item) => item.id === id);
  if (exactMatch) return exactMatch;

  const prefixMatches = items.filter((item) => item.id.startsWith(id));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) {
    throw new Error(`${label} id "${id}" is ambiguous. Use more characters.`);
  }

  throw new Error(`${label} id "${id}" was not found.`);
}

function handleMark(repoRoot, options, args) {
  const [id, reason, ...noteParts] = args;
  if (!id || !reason) {
    throw new Error('Usage: jscpd-scoped-i3 mark <finding-id> <reason> [note]');
  }

  const note = noteParts.join(' ').trim();
  const sessionInfo = resolveSession(repoRoot, options.session);
  const session = loadSession(sessionInfo);
  const config = loadRepoConfig(repoRoot);
  const findings = session.lastScan?.findings || [];
  if (findings.length === 0) {
    throw new Error('No last scan is recorded for this session. Run jscpd-scoped-i3 first.');
  }

  const finding = findById(findings, id, 'Finding');
  validateMark(reason, note, finding.signature, { repoRoot, config });

  const existingIndex = session.marks.findIndex(
    (mark) => mark.stableKey === finding.signature.stableKey
  );
  const mark = {
    id: finding.id,
    stableKey: finding.signature.stableKey,
    strictKey: finding.signature.strictKey,
    reason,
    note,
    markedAt: new Date().toISOString(),
    signature: finding.signature,
  };

  if (existingIndex >= 0) {
    session.marks[existingIndex] = mark;
  } else {
    session.marks.push(mark);
  }

  saveSession(sessionInfo, session);

  if (reason === 'exception_reviewed') {
    console.error(
      '[jscpd-scoped-i3] Warning: exception_reviewed suppresses reported duplicated code. Prefer extraction unless the abstraction would be riskier.'
    );
  }
  console.log(`[jscpd-scoped-i3] Marked ${finding.id} as ${reason} in session "${sessionInfo.name}".`);
}

function handleUnmark(repoRoot, options, args) {
  const [id] = args;
  if (!id) {
    throw new Error('Usage: jscpd-scoped-i3 unmark <mark-id>');
  }

  const sessionInfo = resolveSession(repoRoot, options.session);
  const session = loadSession(sessionInfo);
  const mark = findById(session.marks, id, 'Mark');
  session.marks = session.marks.filter((item) => item.stableKey !== mark.stableKey);
  saveSession(sessionInfo, session);
  console.log(`[jscpd-scoped-i3] Removed mark ${mark.id} from session "${sessionInfo.name}".`);
}

function handleMarks(repoRoot, options) {
  const sessionInfo = resolveSession(repoRoot, options.session);
  const session = loadSession(sessionInfo);
  if (session.marks.length === 0) {
    console.log(`[jscpd-scoped-i3] No marks in session "${sessionInfo.name}".`);
    return;
  }

  console.log(`[jscpd-scoped-i3] Marks in session "${sessionInfo.name}":`);
  for (const mark of session.marks) {
    const endpoints = mark.signature?.endpoints || [];
    const formattedEndpoints = endpoints.map(formatEndpoint);
    const note = mark.note ? ` -- ${mark.note}` : '';
    console.log(`[${mark.id}] ${mark.reason}${note}`);
    if (formattedEndpoints.length >= 2) {
      console.log(`- ${formattedEndpoints[0]}`);
      console.log(`  ${formattedEndpoints[1]}`);
    }
  }
}

function handleSession(repoRoot, options, args) {
  const sessionInfo = resolveSession(repoRoot, options.session);
  const subcommand = args[0] || 'current';

  if (subcommand === 'current') {
    console.log(`[jscpd-scoped-i3] Current session: ${sessionInfo.name} (${sessionInfo.source})`);
    console.log(`[jscpd-scoped-i3] Session file: ${sessionInfo.sessionPath}`);
    return;
  }

  if (subcommand === 'use') {
    const nextSession = sanitizeSessionName(args[1]);
    if (!args[1]) {
      throw new Error('Usage: jscpd-scoped-i3 session use <session-name>');
    }
    fs.mkdirSync(path.dirname(sessionInfo.currentSessionPath), { recursive: true });
    fs.writeFileSync(sessionInfo.currentSessionPath, `${nextSession}\n`);
    console.log(`[jscpd-scoped-i3] Using session "${nextSession}".`);
    return;
  }

  if (subcommand === 'exit') {
    fs.rmSync(sessionInfo.currentSessionPath, { force: true });
    const defaultSession = sanitizeSessionName(getCurrentBranch(repoRoot));
    console.log(`[jscpd-scoped-i3] Exited explicit session. Default session is "${defaultSession}".`);
    return;
  }

  if (subcommand === 'clear') {
    const session = createEmptySession(sessionInfo.name);
    saveSession(sessionInfo, session);
    console.log(`[jscpd-scoped-i3] Cleared session "${sessionInfo.name}".`);
    return;
  }

  throw new Error('Usage: jscpd-scoped-i3 session [current|use <name>|exit|clear]');
}

function handleScan(repoRoot, options, explicitFiles) {
  const config = loadRepoConfig(repoRoot);

  const appMinLines =
    process.env.JSCPD_MIN_LINES || process.env.JSCPD_APP_MIN_LINES || config.appMinLines || '4';
  const appMinTokens =
    process.env.JSCPD_MIN_TOKENS || process.env.JSCPD_APP_MIN_TOKENS || config.appMinTokens || '20';
  const testMinLines = process.env.JSCPD_TEST_MIN_LINES || config.testMinLines || '8';
  const testMinTokens = process.env.JSCPD_TEST_MIN_TOKENS || config.testMinTokens || '60';
  const maxLines = process.env.JSCPD_MAX_LINES || config.maxLines || '10000';
  const maxSize = process.env.JSCPD_MAX_SIZE || config.maxSize || '10mb';
  const formats = process.env.JSCPD_FORMATS || config.formats || '';
  const testPathRegex =
    process.env.JSCPD_TEST_PATH_REGEX ||
    config.testPathRegex ||
    '(^|/)(__tests__|tests|test|spec)(/|$)|(^|[._-])(test|spec)([._-]|$)|\\btest_|_test\\b';
  const testPathRe = new RegExp(testPathRegex, 'i');

  const comparison = explicitFiles.length > 0 ? null : getComparison(repoRoot);
  const candidateFiles =
    explicitFiles.length > 0
      ? explicitFiles.map((filePath) => normalizeRelative(filePath, repoRoot))
      : getEditedFiles(repoRoot, comparison).map((filePath) => normalizeRelative(filePath, repoRoot));
  const editedFiles = candidateFiles;

  if (editedFiles.length === 0) {
    console.log('[jscpd-scoped-i3] No edited files detected. Nothing to scan.');
    return 0;
  }

  const changedLineRanges =
    comparison === null ? null : getChangedLineRanges(repoRoot, comparison.mergeBase);
  const scanScope =
    changedLineRanges === null ? 'within requested files' : 'intersecting changed lines';

  const configuredTargets = Array.isArray(config.scanTargets) ? config.scanTargets : DEFAULT_SCAN_TARGETS;
  const existingScanTargets = configuredTargets.filter((target) =>
    fs.existsSync(path.join(repoRoot, target))
  );

  if (existingScanTargets.length === 0) {
    throw new Error('No scan targets found.');
  }

  const runner = resolveJscpdRunner(repoRoot);
  const duplicates = runJscpdScan({
    repoRoot,
    scanTargets: existingScanTargets,
    formats,
    minLines: Math.min(Number(appMinLines), Number(testMinLines)),
    minTokens: Math.min(Number(appMinTokens), Number(testMinTokens)),
    maxLines,
    maxSize,
    runner,
  });
  const editedSet = new Set(editedFiles);

  const relevantClones = duplicates
    .filter((clone) =>
      [clone.firstFile, clone.secondFile].some((file) =>
        editedSet.has(normalizeReportedPath(file?.name || '', repoRoot, clone.format))
      )
    )
    .filter((clone) =>
      changedLineRanges === null || cloneTouchesChangedLines(clone, repoRoot, changedLineRanges)
    );
  const detectorArtifacts = new Set(
    relevantClones.filter((clone) => {
      const isTestClone = [clone.firstFile, clone.secondFile].some((file) =>
        testPathRe.test(normalizeReportedPath(file?.name || '', repoRoot, clone.format))
      );
      return isVueHtmlBoundaryArtifact(
        clone,
        repoRoot,
        Number(isTestClone ? testMinLines : appMinLines),
        Number(isTestClone ? testMinTokens : appMinTokens)
      );
    })
  );
  const relevantFindings = relevantClones
    .filter((clone) => !detectorArtifacts.has(clone))
    .map((clone) => buildFindingFromClone(clone, repoRoot, testPathRe))
    .filter(
      (finding) => {
        const minLines = Number(finding.signature.isTestClone ? testMinLines : appMinLines);
        const minTokens = Number(finding.signature.isTestClone ? testMinTokens : appMinTokens);
        return finding.signature.lines >= minLines && finding.signature.tokens >= minTokens;
      }
    );
  assignOccurrenceKeys(relevantFindings);

  if (detectorArtifacts.size > 0) {
    const suffix = detectorArtifacts.size === 1 ? '' : 's';
    console.error(
      `[jscpd-scoped-i3] Warning: ignored ${detectorArtifacts.size} Vue HTML detector artifact${suffix} spanning embedded script or style blocks.`
    );
  }

  const sessionInfo = resolveSession(repoRoot, options.session);
  const session = loadSession(sessionInfo);
  session.lastScan = {
    scannedAt: new Date().toISOString(),
    toolVersion: TOOL_VERSION,
    detectorVersion: runner.version,
    editedFiles,
    findings: relevantFindings.map(serializeFinding),
  };
  saveSession(sessionInfo, session);

  const markByStableKey = new Map();
  for (const mark of session.marks) {
    if (mark.stableKey) markByStableKey.set(mark.stableKey, mark);
  }

  const visibleFindings = [];
  const suppressedFindings = [];
  for (const finding of relevantFindings) {
    const mark = markByStableKey.get(finding.signature.stableKey);
    if (mark && !options.noSuppress) {
      suppressedFindings.push({ finding, mark });
    } else {
      visibleFindings.push(finding);
    }
  }

  if (visibleFindings.length === 0) {
    const fileLabel = editedFiles.length === 1 ? 'file' : 'files';
    console.log(
      `[jscpd-scoped-i3] No unsuppressed duplicates found ${scanScope} (${editedFiles.length} ${fileLabel}).`
    );
    if (suppressedFindings.length > 0) {
      console.log(
        `[jscpd-scoped-i3] Suppressed ${suppressedFindings.length} session-marked duplicate block(s): ${formatReasonCounts(suppressedFindings)}.`
      );
    }
    return 0;
  }

  if (suppressedFindings.length > 0) {
    console.error(
      `[jscpd-scoped-i3] Suppressed ${suppressedFindings.length} session-marked duplicate block(s): ${formatReasonCounts(suppressedFindings)}.`
    );
  }
  if (suppressedFindings.some((item) => item.mark.reason === 'exception_reviewed')) {
    console.error(
      '[jscpd-scoped-i3] Warning: at least one reported duplicate is suppressed as exception_reviewed.'
    );
  }

  console.error(
    `[jscpd-scoped-i3] Found ${visibleFindings.length} unsuppressed duplicate block(s) ${scanScope}:`
  );
  for (const finding of visibleFindings) {
    console.error(formatFinding(finding));
    console.error(`  mark: jscpd-scoped-i3 mark ${finding.id} <reason> "note"`);
  }
  console.error(
    '[jscpd-scoped-i3] Reasons: intentional_tiny, preexisting, exception_reviewed.'
  );
  return 1;
}

function printHelp() {
  console.log(`Usage:
  jscpd-scoped-i3 [--session <name>] [--no-suppress] [scan] [file...]
  jscpd-scoped-i3 [--session <name>] mark <finding-id> <reason> [note]
  jscpd-scoped-i3 [--session <name>] unmark <mark-id>
  jscpd-scoped-i3 [--session <name>] marks
  jscpd-scoped-i3 session [current|use <name>|exit|clear]
  jscpd-scoped-i3 --version

Scan scope:
  Automatic scans report clones intersecting changed lines since the branch base.
  Explicit file arguments scan the requested files in full.

Detector:
  Bundled Rust jscpd v5; app defaults 4 lines / 20 tokens, tests 8 / 60.
  Maximum clone length 10000 lines; maximum source size 10mb.

Reasons:
  intentional_tiny    App code only, max ${INTENTIONAL_TINY_MAX_LINES} lines / ${INTENTIONAL_TINY_MAX_TOKENS} tokens. Note optional.
  preexisting         Existing debt outside the current task. Note required and verified against the branch base.
  exception_reviewed  Rare escape hatch, max ${EXCEPTION_REVIEWED_MAX_LINES} lines / ${EXCEPTION_REVIEWED_MAX_TOKENS} tokens. Note required and warns.

Session selection:
  --session <name> overrides everything for one command.
  JSCPD_SCOPED_I3_SESSION can set a session from the environment.
  session use <name> persists a local current session in git metadata.
  session exit returns to the branch-derived default session.
`);
}

function printVersion() {
  const runner = resolveJscpdRunner(process.cwd());
  console.log(`jscpd-scoped-i3 ${TOOL_VERSION}`);
  console.log(`detector: jscpd ${runner.version}`);
}

function parseCli(argv) {
  const options = {
    session: '',
    noSuppress: false,
  };
  let index = 0;

  while (index < argv.length) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      return { command: 'help', options, args: [] };
    }
    if (arg === '--version' || arg === '-V') {
      return { command: 'version', options, args: [] };
    }
    if (arg === '--session' || arg === '-s') {
      index += 1;
      if (!argv[index]) throw new Error(`${arg} requires a value.`);
      options.session = argv[index];
      index += 1;
      continue;
    }
    if (arg.startsWith('--session=')) {
      options.session = arg.slice('--session='.length);
      index += 1;
      continue;
    }
    if (arg === '--no-suppress') {
      options.noSuppress = true;
      index += 1;
      continue;
    }
    break;
  }

  const remaining = argv.slice(index);
  const knownCommands = new Set(['scan', 'mark', 'unmark', 'marks', 'session', 'help']);
  if (remaining.length > 0 && knownCommands.has(remaining[0])) {
    return {
      command: remaining[0],
      options,
      args: remaining.slice(1),
    };
  }

  return {
    command: 'scan',
    options,
    args: remaining,
  };
}

function main() {
  const parsed = parseCli(process.argv.slice(2));
  if (parsed.command === 'help') {
    printHelp();
    process.exit(0);
  }
  if (parsed.command === 'version') {
    printVersion();
    process.exit(0);
  }

  const repoRoot = getRepoRoot();
  let exitCode = 0;

  if (parsed.command === 'scan') {
    exitCode = handleScan(repoRoot, parsed.options, parsed.args);
  } else if (parsed.command === 'mark') {
    handleMark(repoRoot, parsed.options, parsed.args);
  } else if (parsed.command === 'unmark') {
    handleUnmark(repoRoot, parsed.options, parsed.args);
  } else if (parsed.command === 'marks') {
    handleMarks(repoRoot, parsed.options);
  } else if (parsed.command === 'session') {
    handleSession(repoRoot, parsed.options, parsed.args);
  } else {
    throw new Error(`Unknown command: ${parsed.command}`);
  }

  process.exit(exitCode);
}

try {
  main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[jscpd-scoped-i3] ${message}`);
  process.exit(2);
}
