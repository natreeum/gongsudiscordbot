import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { executionEnvironment, loadEnvironment } from '../src/environment.js';

test('기본값은 PROD이고 DEV 파일과 DB를 분리한다', () => {
  assert.deepEqual(executionEnvironment([]), { environment: 'PROD', envFile: '.env', databaseFile: 'bot.sqlite' });
  assert.deepEqual(executionEnvironment(['--ENVIRONMENT=PROD']), executionEnvironment([]));
  assert.deepEqual(executionEnvironment(['--ENVIRONMENT=dev']), { environment: 'DEV', envFile: '.env.dev', databaseFile: 'bot.dev.sqlite' });
  for (const args of [['--ENVIRONMENT='], ['--ENVIRONMENT=staging'], ['--ENVIRONMENT'],
    ['--ENVIRONMENT=PROD', '--ENVIRONMENT=DEV'], ['--ENVIRONMET=DEV']]) {
    assert.throws(() => executionEnvironment(args), /ENVIRONMENT/);
  }
});

test('DEV 파일 누락은 PROD 파일로 대체하지 않는다', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gongsu-env-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '.env'), 'DISCORD_BOT_TOKEN=fake-production-token\n');
  assert.throws(() => loadEnvironment(['--ENVIRONMENT=DEV'], directory), /\.env\.dev 파일이 없습니다/);
});

test('각 프로세스에서 선택한 환경 파일 하나만 읽는다', t => {
  const directory = mkdtempSync(join(tmpdir(), 'gongsu-env-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '.env'), 'GONGSU_TEST_SELECTED_ENV=production\nGONGSU_TEST_PROD_ONLY=yes\n');
  writeFileSync(join(directory, '.env.dev'), 'GONGSU_TEST_SELECTED_ENV=development\n');
  for (const environment of ['PROD', 'DEV']) {
    const env = { ...process.env };
    delete env.GONGSU_TEST_SELECTED_ENV;
    delete env.GONGSU_TEST_PROD_ONLY;
    const script = `import { loadEnvironment } from './src/environment.ts';
      loadEnvironment(${JSON.stringify([`--ENVIRONMENT=${environment}`])}, ${JSON.stringify(directory)});
      console.log(JSON.stringify([process.env.GONGSU_TEST_SELECTED_ENV, process.env.GONGSU_TEST_PROD_ONLY ?? null]));`;
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), environment === 'PROD' ? ['production', 'yes'] : ['development', null]);
  }
});
