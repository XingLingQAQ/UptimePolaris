import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const defaultConfig = resolve(import.meta.dirname, '../backends/worker/wrangler.toml');

function option(args, name, short) {
  let result = null;
  const selected = value => { result = { value, duplicate: Boolean(result) }; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (arg === name || (short && arg === short)) selected(args[++i]);
    else if (arg.startsWith(`${name}=`)) selected(arg.slice(name.length + 1));
    else if (short && arg.startsWith(`${short}=`)) selected(arg.slice(short.length + 1));
    else if (short && arg.startsWith(short) && arg.length > short.length) selected(arg.slice(short.length));
  }
  return result;
}

export const configOption = args => option(args, '--config', '-c');
export const persistOption = args => option(args, '--persist-to');
export const envOption = args => option(args, '--env', '-e');

function relocateConfig(config, directory) {
  const relocate = (object, key) => {
    if (typeof object?.[key] === 'string') object[key] = resolve(directory, object[key]);
  };
  relocate(config, 'main');
  relocate(config.assets, 'directory');
  for (const database of config.d1_databases ?? []) {
    database.migrations_dir = resolve(directory, database.migrations_dir ?? 'migrations');
    relocate(database, 'migrations_pattern');
  }
  for (const environment of Object.values(config.env ?? {})) relocateConfig(environment, directory);
}

export function localDevConfig(args) {
  const selected = configOption(args);
  const source = selected ? resolve(selected.value) : defaultConfig;
  if (!existsSync(source)) return null;
  const { experimental_readRawConfig } = require('wrangler');
  const { rawConfig } = experimental_readRawConfig({ config: source }, { useRedirectIfAvailable: false });
  const env = envOption(args)?.value;
  const environment = env ? rawConfig.env?.[env] : rawConfig;
  if (environment?.kv_namespaces?.some(namespace => namespace.binding === 'CONFIG')) return null;
  if (env && !environment) throw new Error(`Wrangler environment "${env}" is not configured`);
  environment.kv_namespaces = [...(environment.kv_namespaces ?? []), { binding: 'CONFIG', id: 'local-dev-config' }];
  relocateConfig(rawConfig, dirname(source));
  const directory = mkdtempSync(join(tmpdir(), 'polaris-dev-'));
  const target = join(directory, 'wrangler.json');
  try {
    writeFileSync(target, JSON.stringify(rawConfig, null, 2), 'utf8');
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  return { target, directory, source };
}

export function wrangler(args, { sourceConfig } = {}) {
  const manifestPath = require.resolve('wrangler/package.json');
  const manifest = require(manifestPath);
  const declared = manifest.bin?.wrangler;
  if (!declared) throw new Error('Installed wrangler package has no wrangler CLI entry; run npm ci.');
  const selectedArgs = [...args];
  const selectedConfig = configOption(args);
  const source = sourceConfig ?? (selectedConfig ? resolve(selectedConfig.value ?? '') : defaultConfig);
  const useDefault = source === defaultConfig;
  const insert = (...flags) => {
    const separator = selectedArgs.indexOf('--');
    selectedArgs.splice(separator < 0 ? selectedArgs.length : separator, 0, ...flags);
  };
  if (args[0] === 'dev' && !args.some(arg => arg === '--env-file' || arg.startsWith('--env-file='))) {
    const env = envOption(args)?.value;
    const directories = useDefault ? [resolve(import.meta.dirname, '..'), dirname(source)] : [dirname(source)];
    const devVars = directories.flatMap(directory => [
      ...(env ? [resolve(directory, `.dev.vars.${env}`)] : []),
      resolve(directory, '.dev.vars'),
    ]).find(existsSync);
    if (devVars) insert('--env-file', devVars);
    else {
      const names = ['.env', '.env.local', ...(env ? [`.env.${env}`, `.env.${env}.local`] : [])];
      for (const name of names) {
        const file = resolve(dirname(source), name);
        if (existsSync(file)) insert('--env-file', file);
      }
    }
  }
  if ((args[0] === 'dev' || args.includes('--local')) && !persistOption(args)) {
    insert('--persist-to', useDefault ? resolve(import.meta.dirname, '../.wrangler/state') : resolve(dirname(source), '.wrangler/state'));
  }
  if (!selectedConfig) {
    insert('--config', defaultConfig);
  }
  return [process.execPath, [resolve(dirname(manifestPath), declared), ...selectedArgs]];
}
