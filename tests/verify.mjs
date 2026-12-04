import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

assert.ok(process.argv[2], 'Usage: node tests/verify.mjs <kit-directory>');
const kit = resolve(process.argv[2]);
const repo = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'btc-ledger-verify-'));
const sourceHash = () => createHash('sha256').update(readFileSync(join(repo, 'main.ts'))).digest('hex');
const originalHash = sourceHash();

function harnessModule(member) {
  const source = execFileSync('tar', ['-xOzf', join(kit, 'harness/harness-src.tar.gz'), member], { encoding: 'utf8' });
  return stripTypeScriptTypes(source);
}

function moduleUrl(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
}

function encode(candle) {
  return JSON.stringify({
    asset: candle.asset,
    t: candle.t,
    open: String(candle.o),
    high: String(candle.h),
    low: String(candle.l),
    close: String(candle.c),
    volume: String(candle.v),
  });
}

function checkedReplies(stdout, count, parseDecision) {
  const text = stdout.toString('utf8');
  assert.ok(Buffer.from(text).equals(Buffer.from(stdout)), 'Output must be UTF-8');
  assert.ok(text.endsWith('\n'), 'Output must end with a newline');
  const replies = text.slice(0, -1).split('\n');
  assert.equal(replies.length, count, 'Exactly one reply per candle');
  for (const reply of replies) {
    assert.ok(Buffer.byteLength(reply) <= 65536, 'Reply exceeds protocol limit');
    assert.notEqual(parseDecision(reply), null, `Invalid decision: ${reply}`);
  }
  return replies;
}

function checkedRun(command, args, input, parseDecision, env = process.env) {
  const result = spawnSync(command, args, { cwd: repo, input, env, timeout: 15000, maxBuffer: 4 * 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr?.toString());
  assert.equal(result.stderr.length, 0, 'Bot must not write stderr');
  return { ...result, replies: checkedReplies(result.stdout, input.trimEnd().split('\n').length, parseDecision) };
}

async function lockstep(lines, parseDecision) {
  const child = spawn(process.execPath, ['main.ts'], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = output[Symbol.asyncIterator]();
  const replies = [];
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = new Promise((accept, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => accept({ code, signal }));
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    for (const line of lines) {
      child.stdin.write(`${line}\n`);
      const reply = await iterator.next();
      assert.equal(reply.done, false, 'Bot exited before answering');
      checkedReplies(Buffer.from(`${reply.value}\n`), 1, parseDecision);
      replies.push(reply.value);
    }
    child.stdin.end();
    assert.equal((await iterator.next()).done, true, 'Extra protocol reply');
    assert.deepEqual(await exited, { code: 0, signal: null });
    assert.equal(stderr, '');
    return replies;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

try {
  const ledgerUrl = moduleUrl(harnessModule('sim/btc-ledger/ledger.ts'));
  const ledger = await import(ledgerUrl);
  const datasetSource = harnessModule('sim/btc-ledger/dataset.ts').replace("'./ledger.ts'", JSON.stringify(ledgerUrl));
  const { ledgerStepsOf, quoteCandleOf } = await import(moduleUrl(datasetSource));
  const manifest = JSON.parse(readFileSync(join(kit, 'dataset/manifest.json'), 'utf8'));
  const series = new Map(manifest.files.map((file) => {
    const compressed = readFileSync(join(kit, 'dataset', file.path));
    assert.equal(createHash('sha256').update(compressed).digest('hex'), file.sha256);
    const candles = gunzipSync(compressed).toString('utf8').trimEnd().split('\n').map((line) => quoteCandleOf(JSON.parse(line)));
    return [file.series, candles];
  }));
  const steps = ledgerStepsOf(manifest.universe, series.get('BTC'), series, manifest.window);
  const lines = steps.flat().map(encode);
  const fixturePath = join(scratch, 'practice.ndjson');
  writeFileSync(fixturePath, `${lines.join('\n')}\n`);
  const fixture = readFileSync(fixturePath, 'utf8');
  const first = checkedRun(process.execPath, ['main.ts'], fixture, ledger.parseDecision);
  const second = checkedRun(process.execPath, ['main.ts'], fixture, ledger.parseDecision);
  const firstPath = join(scratch, 'first.stdout');
  const secondPath = join(scratch, 'second.stdout');
  writeFileSync(firstPath, first.stdout);
  writeFileSync(secondPath, second.stdout);
  execFileSync('diff', ['--', firstPath, secondPath]);
  assert.ok(first.stdout.equals(second.stdout));
  let index = 0;
  const practice = ledger.runLedger(manifest.universe, steps, () => first.replies[index++]);
  assert.equal(practice.score.score, 1104676898041n);
  assert.equal(practice.score.final, 1159499755854n);
  assert.equal(practice.score.drawdown_ppm, 47281n);
  assert.equal(practice.score.trades, 3);
  assert.equal(practice.engine.log.filter((event) => event.kind === 'rejected').length, 0);
  console.log(JSON.stringify({
    determinism: 'identical',
    command: `${process.execPath} main.ts (twice, saved fixture and stdout; diff -- first.stdout second.stdout)`,
    lines: lines.length,
    stdout_sha256: createHash('sha256').update(first.stdout).digest('hex'),
    fills: practice.engine.log.filter((event) => event.kind === 'fill').map(({ step, asset, side }) => ({ step, asset, side })),
  }));

  const reversedSteps = steps.toReversed().map((step, stepIndex) => step.map((candle) => ({
    ...candle,
    t: manifest.window.start_ms + (stepIndex + 1) * ledger.STEP_MS,
    o: candle.c,
    c: candle.o,
  })));
  const reversedLines = reversedSteps.flat().map(encode);
  writeFileSync(join(scratch, 'reversed.ndjson'), `${reversedLines.join('\n')}\n`);
  const reversedReplies = await lockstep(reversedLines, ledger.parseDecision);
  index = 0;
  const reversed = ledger.runLedger(manifest.universe, reversedSteps, () => reversedReplies[index++]);
  const reversedRejected = reversed.engine.log.filter((event) => event.kind === 'rejected');
  assert.equal(reversedRejected.length, 0, JSON.stringify(reversedRejected));
  console.log(JSON.stringify({
    reversed_market: 'exit 0; valid lockstep protocol',
    method: 'reverse step order, swap open/close, preserve high/low, rebase timestamps forward',
    lines: reversedLines.length,
    trades: reversed.score.trades,
    rejected: reversedRejected.length,
    drawdown_ppm: String(reversed.score.drawdown_ppm),
    final_pbtc: String(reversed.score.final),
    score_pbtc: String(reversed.score.score),
  }));

  const smallFixture = `${lines.slice(0, 135).join('\n')}\n`;
  writeFileSync(join(scratch, 'small.ndjson'), smallFixture);
  const tracePath = join(scratch, 'environment.strace');
  const isolated = checkedRun('/usr/bin/strace', [
    '-f', '-qq', '-yy', '-e', 'trace=%file,write,writev,pwrite64,pwritev,ftruncate', '-o', tracePath,
    '/usr/bin/bwrap', '--ro-bind', '/', '/', '--chdir', repo,
    '/usr/bin/env', '-i', process.execPath, 'main.ts',
  ], smallFixture, ledger.parseDecision, {});
  assert.ok(isolated.stdout.equals(Buffer.from(`${first.replies.slice(0, 135).join('\n')}\n`)));
  const trace = readFileSync(tracePath, 'utf8');
  const nodeStart = trace.indexOf(`execve("${process.execPath}",`);
  assert.ok(nodeStart >= 0, 'Trace must include node execution');
  const nodeTrace = trace.slice(nodeStart);
  assert.match(nodeTrace, /execve\([^\n]*0 vars/);
  const fileMutations = nodeTrace.split('\n').filter((line) =>
    /\bopen(?:at|at2)?\(.*\bO_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)\b/.test(line) ||
    /\b(?:creat|mkdir|mkdirat|rmdir|unlink|unlinkat|rename|renameat|renameat2|link|linkat|symlink|symlinkat|truncate|ftruncate|chmod|fchmod|fchmodat|chown|fchown|lchown|mknod|mknodat|utime|utimes|utimensat)\(/.test(line) ||
    /\b(?:write|writev|pwrite64|pwritev)\(\d+<\//.test(line));
  assert.deepEqual(fileMutations, [], 'Bot must not attempt file writes');
  assert.equal(sourceHash(), originalHash, 'main.ts must remain byte-for-byte unchanged');
  console.log(JSON.stringify({
    environment: 'exit 0; valid replies',
    lines: isolated.replies.length,
    filesystem: 'entire root, including repository, read-only via bwrap --ro-bind / /',
    environment_variables: 0,
    MAKEFUN_OUTPUT_DIR: 'unset',
    file_write_attempts: fileMutations.length,
    main_sha256: sourceHash(),
  }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
