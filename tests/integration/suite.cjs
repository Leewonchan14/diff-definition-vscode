const assert = require('node:assert/strict');
const vscode = require('vscode');

const commits = JSON.parse(process.env.DIFFDEF_COMMITS);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const run = (command, ...args) => vscode.commands.executeCommand(command, ...args);

async function until(what, check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await sleep(200);
  }
  throw new Error(`timed out: ${what}`);
}

const input = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input;
const revision = uri => {
  if (uri.scheme === 'git') return JSON.parse(uri.query).ref;
  if (uri.scheme === 'review') return JSON.parse(uri.query).commit;
  return uri.scheme;
};

function state() {
  const tab = input();
  const editor = vscode.window.activeTextEditor;
  const isDiff = tab instanceof vscode.TabInputTextDiff;
  return {
    file: editor?.document.uri.path.split('/').pop(),
    text: editor?.document.lineAt(editor.selection.active.line).text,
    sides: isDiff ? [revision(tab.original), revision(tab.modified)] : null,
  };
}

exports.run = async () => {
  // Stands in for the GitHub Pull Requests extension, which needs a signed-in account.
  vscode.workspace.registerTextDocumentContentProvider('review', { provideTextDocumentContent: () => 'base' });

  const root = vscode.workspace.workspaceFolders[0].uri;
  const a = vscode.Uri.joinPath(root, 'a.ts');
  await vscode.extensions.getExtension('eamodio.gitlens').activate();
  const git = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
  await until('repository', () => git.repositories.length);
  await vscode.workspace.openTextDocument(a);
  await until('TypeScript', async () => {
    const found = await run('vscode.executeDefinitionProvider', a, new vscode.Position(4, 18));
    return found?.some(item => (item.targetUri ?? item.uri).path.endsWith('/b.ts'));
  });

  const gitlens = (left, right) => () =>
    run('gitlens.diffWith', {
      repoPath: root.fsPath,
      lhs: { sha: left, uri: a },
      rhs: { sha: right, uri: a },
      fromComparison: true,
    });
  const review = a.with({
    scheme: 'review',
    query: JSON.stringify({ path: 'a.ts', commit: commits.base, base: true, isOutdated: false, rootPath: root.fsPath }),
  });
  const { base, feature, head } = commits;
  const screens = [
    ['GitLens: commit and working tree', gitlens(base, ''), [base, 'file']],
    ['GitLens: commit and HEAD', gitlens(base, head), [base, head]],
    ['GitLens: two older commits', gitlens(base, feature), [base, feature]],
    ['Git: commit and working tree', () => run('vscode.diff', git.toGitUri(a, base), a), [base, 'file']],
    ['PR-style review URI (stub)', () => run('vscode.diff', review, a), [base, 'file']],
  ];

  let failed = 0;
  for (const [name, open, sides] of screens) {
    const jump = async (call, choose) => {
      await run('workbench.action.closeAllEditors');
      await open();
      await until('diff', () => input() instanceof vscode.TabInputTextDiff && vscode.window.activeTextEditor);
      await sleep(500);
      const editor = vscode.window.activeTextEditor;
      const at = editor.document.positionAt(editor.document.getText().indexOf(call) + 1);
      editor.selection = new vscode.Selection(at, at);
      await sleep(200);
      if (choose === undefined) {
        await run('diffDefinition.go');
      } else {
        const done = run('diffDefinition.references');
        await sleep(1500);
        for (let i = 0; i < choose; i++) await run('workbench.action.quickOpenSelectNext');
        await run('workbench.action.acceptSelectedQuickOpenItem');
        await done;
      }
      await sleep(700);
    };
    const cases = {
      'changed file opens as a diff with the same base': async () => {
        await jump('foo()');
        assert.deepEqual(state(), { file: 'b.ts', text: 'export function foo() { return 2; }', sides });
      },
      'Go Back returns to the original diff': async () => {
        await jump('foo()');
        await run('workbench.action.navigateBack');
        await sleep(700);
        const { file, text, sides: back } = state();
        assert.equal(file, 'a.ts');
        assert.match(text, /^export const x = foo/);
        assert.ok(back);
      },
      'unchanged file opens normally': async () => {
        await jump('bar()');
        assert.deepEqual(state(), { file: 'c.ts', text: 'export function bar() { return 1; }', sides: null });
      },
      'added file opens normally': async () => {
        await jump('baz()');
        assert.deepEqual(state(), { file: 'd.ts', text: 'export function baz() { return 3; }', sides: null });
      },
      // foo: a.ts import, a.ts call, b.ts definition. bar: the same with c.ts, which is unchanged and so listed last.
      'reference in a changed file opens as a diff with the same base': async () => {
        await jump('foo()', 2);
        assert.deepEqual(state(), { file: 'b.ts', text: 'export function foo() { return 2; }', sides });
      },
      'reference in the same file stays in the diff': async () => {
        await jump('foo()', 0);
        const { file, text, sides: same } = state();
        assert.deepEqual({ file, text }, { file: 'a.ts', text: "import { foo } from './b';" });
        assert.ok(same);
      },
      'reference in an unchanged file opens normally': async () => {
        await jump('bar()', 2);
        assert.deepEqual(state(), { file: 'c.ts', text: 'export function bar() { return 1; }', sides: null });
      },
      'same file stays in the diff': async () => {
        await jump('local()');
        const { file, text, sides: same } = state();
        assert.deepEqual({ file, text }, { file: 'a.ts', text: 'export function local() { return 1; }' });
        assert.ok(same);
      },
    };
    for (const [title, test] of Object.entries(cases)) {
      try {
        await test();
        console.log(`ok   ${name} — ${title}`);
      } catch (error) {
        failed++;
        console.log(`FAIL ${name} — ${title}\n${error.message}`);
      }
    }
  }
  if (failed) throw new Error(`${failed} failed`);
};
