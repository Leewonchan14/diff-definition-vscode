// Runs the suite in a real VS Code with the real GitLens, against a throwaway repository.
// VSCODE_EXECUTABLE=<path> uses an installed VS Code instead of downloading one.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from '@vscode/test-electron';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const temp = realpathSync(mkdtempSync(path.join(tmpdir(), 'diffdef-')));
const repo = path.join(temp, 'repo');
const git = (...args) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
  }).trim();
const file = (name, text) => writeFileSync(path.join(repo, name), text);
const commit = message => {
  git('add', '-A');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
};

try {
  mkdirSync(repo);
  git('init', '-q');
  const pad = '// pad\n'.repeat(80);
  const main =
    "import { foo } from './b';\nimport { bar } from './c';\nimport { baz } from './d';\n" +
    'export const x = foo() + bar() + baz() + local();\n' + pad + 'export function local() { return 1; }\n';
  file('tsconfig.json', '{ "compilerOptions": { "strict": true } }');
  file('a.ts', 'export const x = 1;\n');
  file('b.ts', pad + 'export function foo() { return 1; }\n');
  file('c.ts', pad + 'export function bar() { return 1; }\n');
  const base = commit('base');
  file('a.ts', main);
  file('b.ts', pad + 'export function foo() { return 2; }\n');
  file('d.ts', pad + 'export function baz() { return 3; }\n');
  const feature = commit('feature');
  // Shift lines so that the feature commit no longer matches the working tree.
  file('a.ts', '// later\n' + main);
  file('b.ts', '// later\n// later\n' + pad + 'export function foo() { return 2; }\n');
  const head = commit('later');

  const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE ?? (await downloadAndUnzipVSCode());
  const userData = path.join(temp, 'user');
  const extensions = path.join(temp, 'extensions');
  mkdirSync(path.join(userData, 'User'), { recursive: true });
  writeFileSync(
    path.join(userData, 'User/settings.json'),
    JSON.stringify({
      'telemetry.telemetryLevel': 'off',
      'gitlens.telemetry.enabled': false,
      'gitlens.showWelcomeOnInstall': false,
      // Stray keystrokes must not edit the fixtures while the window has focus.
      'files.readonlyInclude': { '**/*.ts': true },
    }),
  );
  const [cli] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
  const dirs = [`--user-data-dir=${userData}`, `--extensions-dir=${extensions}`];
  const install = spawnSync(cli, [...dirs, '--install-extension', 'eamodio.gitlens'], { stdio: 'inherit' });
  if (install.status !== 0) throw new Error('GitLens install failed');

  // The suite sends real keys and clicks through the DevTools protocol.
  const port = await new Promise(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(root, 'tests/integration/suite.cjs'),
    extensionTestsEnv: { DIFFDEF_COMMITS: JSON.stringify({ base, feature, head }), DIFFDEF_CDP_PORT: String(port) },
    launchArgs: [repo, ...dirs, `--remote-debugging-port=${port}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
  });
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
