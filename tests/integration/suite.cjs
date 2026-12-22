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

/** Real input for the VS Code window, which also behaves as focused while it is in the background. */
async function connect() {
  const page = await until('DevTools', async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${process.env.DIFFDEF_CDP_PORT}/json/list`)).json();
      return list.find(item => item.type === 'page' && item.url.includes('workbench'));
    } catch {
      return undefined;
    }
  });
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  const waiting = new Map();
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    waiting.get(id)?.(error ? Promise.reject(new Error(error.message)) : result);
  };
  let next = 0;
  const send = (method, params = {}) =>
    new Promise(resolve => {
      waiting.set(++next, resolve);
      socket.send(JSON.stringify({ id: next, method, params }));
    });
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });

  const codes = { F12: 123, Enter: 13, Escape: 27, Home: 36, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39 };
  return {
    send,
    async press(key, modifiers = 0) {
      const event = { key, code: key, windowsVirtualKeyCode: codes[key], modifiers, ...(key === 'Enter' && { text: '\r' }) };
      await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
      await sleep(200);
    },
    async evaluate(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    async doubleClick(point) {
      const at = { ...point, button: 'left' };
      for (const clickCount of [1, 2]) {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, clickCount });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, clickCount });
      }
    },
  };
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

  const { send, press, evaluate, doubleClick } = await connect();
  const shift = 8;
  const rows = '.reference-zone-widget .ref-tree .monaco-list-row';
  const peekVisible = () => evaluate(`!!document.querySelector('${rows}')`);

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

  /** Focuses the nth reference listed under a file. */
  const focus = async (name, nth) => {
    await press('Home');
    const focused = () => evaluate(`document.querySelector('${rows}.focused')?.textContent`);
    for (let i = 0; !(await focused())?.startsWith(name); i++) {
      if (i > 10) throw new Error(`${name} is not in the peek`);
      await press('ArrowDown');
    }
    await press('ArrowLeft');
    await press('ArrowRight');
    for (let i = 0; i < nth; i++) await press('ArrowDown');
    await sleep(500);
  };
  const choose = (name, nth) => async () => {
    await focus(name, nth);
    await press('Enter');
  };
  const plainTabs = () =>
    vscode.window.tabGroups.activeTabGroup.tabs.filter(tab => tab.input instanceof vscode.TabInputText).map(tab => tab.label);

  let failed = 0;
  for (const [name, open, sides] of screens) {
    const jump = async (call, act) => {
      await run('workbench.action.closeAllEditors');
      await open();
      await until('diff', () => input() instanceof vscode.TabInputTextDiff && vscode.window.activeTextEditor);
      await sleep(500);
      const editor = vscode.window.activeTextEditor;
      const at = editor.document.positionAt(editor.document.getText().indexOf(call) + 1);
      editor.selection = new vscode.Selection(at, at);
      await sleep(200);
      if (act === undefined) {
        await press('F12');
      } else {
        await press('F12', shift);
        await until('peek', peekVisible);
        await sleep(500);
        await act();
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
      'reference in a changed file opens as a diff with the same base': async () => {
        await jump('foo()', choose('b.ts', 1));
        assert.deepEqual(state(), { file: 'b.ts', text: 'export function foo() { return 2; }', sides });
        assert.deepEqual(plainTabs(), []);
        await run('workbench.action.navigateBack');
        await sleep(700);
        assert.equal(state().file, 'a.ts');
        assert.ok(state().sides);
      },
      'double click in the peek preview opens a diff': async () => {
        await jump('foo()', async () => {
          await focus('b.ts', 1);
          // "return" in b.ts, which is not one of the references.
          const point = await evaluate(`(() => {
            const lines = [...document.querySelectorAll('.reference-zone-widget .preview .view-line')];
            const word = lines.flatMap(line => [...line.querySelectorAll('span span')]).find(span => span.textContent.includes('return'));
            const { left, right, top, bottom } = word.getBoundingClientRect();
            return { x: (left + right) / 2, y: (top + bottom) / 2 };
          })()`);
          await doubleClick(point);
        });
        assert.deepEqual(state(), { file: 'b.ts', text: 'export function foo() { return 2; }', sides });
      },
      'a file opened after closing the peek is left alone': async () => {
        await jump('foo()', () => press('Escape'));
        assert.equal(await peekVisible(), false);
        assert.ok(state().sides);
        await sleep(1000);
        await vscode.window.showTextDocument(vscode.Uri.joinPath(root, 'b.ts'));
        await sleep(700);
        assert.equal(state().sides, null);
      },
      'each reference is listed once': async () => {
        await jump('foo()', async () => {
          const total = await evaluate("document.querySelector('.reference-zone-widget .peekview-title').textContent");
          assert.match(total, /\(3\)/);
        });
      },
      'reference in the same file stays in the diff': async () => {
        await jump('foo()', choose('a.ts', 1));
        const { file, text, sides: same } = state();
        assert.deepEqual({ file, text }, { file: 'a.ts', text: "import { foo } from './b';" });
        assert.ok(same);
      },
      'reference in an unchanged file opens normally': async () => {
        await jump('bar()', choose('c.ts', 1));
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
  if (process.env.DIFFDEF_SCREENSHOT) {
    await run('workbench.action.closeAllEditors');
    await gitlens(base, head)();
    await sleep(1500);
    const editor = vscode.window.activeTextEditor;
    const at = editor.document.positionAt(editor.document.getText().indexOf('foo()') + 1);
    editor.selection = new vscode.Selection(at, at);
    await press('F12', shift);
    await until('peek', peekVisible);
    await sleep(1000);
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    require('node:fs').writeFileSync(process.env.DIFFDEF_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  if (failed) throw new Error(`${failed} failed`);
};
