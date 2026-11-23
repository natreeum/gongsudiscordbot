import { loadEnvFile } from 'node:process';
import { resolve } from 'node:path';

export function executionEnvironment(args: readonly string[] = process.argv.slice(2)) {
  if (args.length > 1 || args.some(arg => !arg.startsWith('--ENVIRONMENT='))) {
    throw new Error('실행 인자는 --ENVIRONMENT=PROD 또는 --ENVIRONMENT=DEV 하나만 지정하세요.');
  }
  const environment = args[0]?.slice('--ENVIRONMENT='.length).toUpperCase() ?? 'PROD';
  if (environment !== 'PROD' && environment !== 'DEV') {
    throw new Error('--ENVIRONMENT 값은 PROD 또는 DEV여야 합니다.');
  }
  return {
    environment,
    envFile: environment === 'PROD' ? '.env' : '.env.dev',
    databaseFile: environment === 'PROD' ? 'bot.sqlite' : 'bot.dev.sqlite',
  } as const;
}

export function loadEnvironment(args: readonly string[] = process.argv.slice(2), directory = process.cwd()) {
  const selected = executionEnvironment(args);
  try { loadEnvFile(resolve(directory, selected.envFile)); }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      throw new Error(`${selected.envFile} 파일이 없습니다. .env.example을 복사한 뒤 ${selected.environment} 설정을 입력하세요.`);
    }
    throw error;
  }
  return selected;
}
