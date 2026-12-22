import * as path from 'node:path';
import * as vscode from 'vscode';

/** undefined: unsupported side, null: working tree, string: Git revision. */
type Revision = string | null | undefined;

interface GitApi {
  toGitUri(uri: vscode.Uri, ref: string): vscode.Uri;
  getRepository(uri: vscode.Uri): unknown;
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function revisionOf(uri: vscode.Uri): Revision {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  switch (uri.scheme) {
    case 'file':
      return null;
    case 'git':
      return text(parse(uri.query)?.ref);
    case 'gitlens':
      return text(parse(Buffer.from(uri.authority, 'hex').toString('utf8'))?.ref);
    case 'review': // GitHub Pull Requests, checked-out PR. Empty for files the PR adds.
      return text(parse(uri.query)?.commit) || undefined;
    default:
      return undefined;
  }
}

/** The same side of the diff, for another file. */
function sideUri(side: vscode.Uri, revision: string | null, target: vscode.Uri, git: GitApi): vscode.Uri {
  if (revision === null) return target;
  if (side.scheme !== 'review') return git.toGitUri(target, revision);
  // Keep the PR extension's own URI so its review comments still attach.
  const query = parse(side.query) ?? {};
  const relative = path.relative(String(query.rootPath), target.fsPath).split(path.sep).join('/');
  return side.with({ path: target.path, query: JSON.stringify({ ...query, path: relative }) });
}

async function read(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
  try {
    return await vscode.workspace.openTextDocument(uri);
  } catch {
    return undefined;
  }
}

/** Closest line with the same text, so positions survive edits above them. */
function mapLine(from: vscode.TextDocument, line: number, to: vscode.TextDocument): number | undefined {
  const text = from.lineAt(line).text;
  for (let distance = 0; distance < Math.max(to.lineCount, from.lineCount); distance++) {
    for (const candidate of [line - distance, line + distance]) {
      if (candidate >= 0 && candidate < to.lineCount && to.lineAt(candidate).text === text) return candidate;
    }
  }
  return undefined;
}

function label(revision: string | null): string {
  if (revision === null) return 'Working Tree';
  return /^[0-9a-f]{40}$/.test(revision) ? revision.slice(0, 7) : revision;
}

async function goToDefinition(): Promise<void> {
  const native = async () => {
    await vscode.commands.executeCommand('editor.action.revealDefinition');
  };
  const notify = (message: string) => {
    vscode.window.setStatusBarMessage(`Diff Definition: ${message}`, 4000);
  };

  const editor = vscode.window.activeTextEditor;
  const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (!editor || !(diff instanceof vscode.TabInputTextDiff)) return native();

  const left = revisionOf(diff.original);
  const right = revisionOf(diff.modified);
  if (left === undefined || right === undefined) return native();

  // Language servers only answer for files on disk, so ask about the working file.
  let source = editor.document;
  let position = editor.selection.active;
  if (source.uri.scheme !== 'file') {
    const working = await read(vscode.Uri.file(diff.modified.path));
    const line = working && mapLine(source, position.line, working);
    if (!working || line === undefined) return notify('현재 작업 파일에 없는 줄입니다');
    source = working;
    position = new vscode.Position(line, position.character);
  }

  const found = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
    'vscode.executeDefinitionProvider',
    source.uri,
    position,
  );
  if (!found?.length) return notify('정의를 찾지 못했습니다');
  // Several results: let VS Code show its own picker when it can.
  if (found.length > 1 && editor.document.uri.scheme === 'file') return native();

  const first = found[0];
  const target = 'targetUri' in first ? first.targetUri : first.uri;
  const start = ('targetUri' in first ? (first.targetSelectionRange ?? first.targetRange) : first.range).start;
  const sameFile = target.path === diff.modified.path;

  // Like the built-in command: pin the current tab, otherwise Go Back loses it.
  if (!sameFile) await vscode.commands.executeCommand('workbench.action.keepEditor');

  const openFile = async () => {
    await vscode.window.showTextDocument(target, { selection: new vscode.Range(start, start) });
  };
  const git: GitApi = vscode.extensions.getExtension('vscode.git')?.exports.getAPI(1);
  if (target.scheme !== 'file' || !git.getRepository(target)) return openFile();

  const disk = await read(target);
  const before = left === null ? disk : await read(git.toGitUri(target, left));
  const after = right === null ? disk : await read(git.toGitUri(target, right));
  if (!disk || !before?.getText() || !after || before.getText() === after.getText()) return openFile();

  const line = right === null ? start.line : mapLine(disk, start.line, after);
  if (line === undefined) return openFile();
  const at = new vscode.Position(line, start.character);
  const name = path.basename(target.fsPath);
  await vscode.commands.executeCommand(
    'vscode.diff',
    // Within one file reuse the diff that is open instead of opening a second one.
    sameFile ? diff.original : sideUri(diff.original, left, target, git),
    sameFile ? diff.modified : sideUri(diff.modified, right, target, git),
    `${name} (${label(left)}) ↔ ${name} (${label(right)})`,
    { selection: new vscode.Range(at, at) },
  );
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.commands.registerCommand('diffDefinition.go', goToDefinition));
}
