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

interface Target {
  uri: vscode.Uri;
  start: vscode.Position;
}

interface DiffContext {
  diff: vscode.TabInputTextDiff;
  left: string | null;
  right: string | null;
  git: GitApi;
  /** Where to ask the language server: always a file on disk. */
  source: vscode.Uri;
  position: vscode.Position;
}

function notify(message: string): void {
  vscode.window.setStatusBarMessage(`Diff Definition: ${message}`, 4000);
}

/** 'native': not a diff this extension understands. undefined: nothing to look up. */
async function diffContext(): Promise<DiffContext | 'native' | undefined> {
  const editor = vscode.window.activeTextEditor;
  const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (!editor || !(diff instanceof vscode.TabInputTextDiff)) return 'native';

  const left = revisionOf(diff.original);
  const right = revisionOf(diff.modified);
  const git: GitApi | undefined = vscode.extensions.getExtension('vscode.git')?.exports.getAPI(1);
  if (left === undefined || right === undefined || !git) return 'native';

  // Language servers only answer for files on disk, so ask about the working file.
  let source = editor.document;
  let position = editor.selection.active;
  if (source.uri.scheme !== 'file') {
    const working = await read(vscode.Uri.file(diff.modified.path));
    const line = working && mapLine(source, position.line, working);
    if (!working || line === undefined) {
      notify('현재 작업 파일에 없는 줄입니다');
      return undefined;
    }
    source = working;
    position = new vscode.Position(line, position.character);
  }
  return { diff, left, right, git, source: source.uri, position };
}

async function lookUp(command: string, { source, position }: DiffContext): Promise<Target[]> {
  const found = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(command, source, position);
  const targets = new Map<string, Target>();
  for (const item of found ?? []) {
    const uri = 'targetUri' in item ? item.targetUri : item.uri;
    const { start } = 'targetUri' in item ? (item.targetSelectionRange ?? item.targetRange) : item.range;
    targets.set(`${uri}#${start.line}`, { uri, start });
  }
  return [...targets.values()];
}

/** Both sides of a file, or undefined when there is nothing to compare. */
async function sidesOf(uri: vscode.Uri, { left, right, git }: DiffContext) {
  if (uri.scheme !== 'file' || !git.getRepository(uri)) return undefined;
  const disk = await read(uri);
  const before = left === null ? disk : await read(git.toGitUri(uri, left));
  const after = right === null ? disk : await read(git.toGitUri(uri, right));
  if (!disk || !before?.getText() || !after || before.getText() === after.getText()) return undefined;
  return { disk, after };
}

async function open({ uri, start }: Target, context: DiffContext): Promise<void> {
  const { diff, left, right, git } = context;
  const sameFile = uri.path === diff.modified.path;
  // Like the built-in command: pin the current tab, otherwise Go Back loses it.
  if (!sameFile) await vscode.commands.executeCommand('workbench.action.keepEditor');

  const sides = await sidesOf(uri, context);
  const line = sides && (right === null ? start.line : mapLine(sides.disk, start.line, sides.after));
  if (line === undefined) {
    await vscode.window.showTextDocument(uri, { selection: new vscode.Range(start, start) });
    return;
  }
  const at = new vscode.Position(line, start.character);
  const name = path.basename(uri.fsPath);
  await vscode.commands.executeCommand(
    'vscode.diff',
    // Within one file reuse the diff that is open instead of opening a second one.
    sameFile ? diff.original : sideUri(diff.original, left, uri, git),
    sameFile ? diff.modified : sideUri(diff.modified, right, uri, git),
    `${name} (${label(left)}) ↔ ${name} (${label(right)})`,
    { selection: new vscode.Range(at, at) },
  );
}

/** Lists the targets, files that open as a diff first. */
async function pick(targets: Target[], title: string, context: DiffContext): Promise<Target | undefined> {
  const files = new Map(targets.map(({ uri }) => [uri.toString(), uri]));
  const lines = new Map<string, { changed: boolean; document?: vscode.TextDocument }>();
  await Promise.all(
    [...files].map(async ([key, uri]) => {
      const sides = await sidesOf(uri, context);
      lines.set(key, { changed: !!sides, document: sides?.disk ?? (await read(uri)) });
    }),
  );

  const items = targets
    .map(target => {
      const { changed, document } = lines.get(target.uri.toString())!;
      const where = `${vscode.workspace.asRelativePath(target.uri)}:${target.start.line + 1}`;
      return { label: document?.lineAt(target.start.line).text.trim() || where, description: where, target, changed };
    })
    .sort(
      (a, b) =>
        Number(b.changed) - Number(a.changed) ||
        a.target.uri.path.localeCompare(b.target.uri.path) ||
        a.target.start.line - b.target.start.line,
    );
  const group = (name: string, changed: boolean) => {
    const members = items.filter(item => item.changed === changed);
    return members.length ? [{ label: name, kind: vscode.QuickPickItemKind.Separator }, ...members] : [];
  };
  const picked = await vscode.window.showQuickPick([...group('변경된 파일 (diff로 열기)', true), ...group('변경 없는 파일', false)], {
    title: `${title} ${items.length}개`,
    matchOnDescription: true,
  });
  return picked && 'target' in picked ? picked.target : undefined;
}

async function go(provider: string, fallback: string, title: string): Promise<void> {
  const context = await diffContext();
  if (context === 'native') {
    await vscode.commands.executeCommand(fallback);
    return;
  }
  if (!context) return;
  const targets = await lookUp(provider, context);
  if (!targets.length) return notify(`${title}를 찾지 못했습니다`);
  const target = targets.length === 1 ? targets[0] : await pick(targets, title, context);
  if (target) await open(target, context);
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('diffDefinition.go', () =>
      go('vscode.executeDefinitionProvider', 'editor.action.revealDefinition', '정의'),
    ),
    vscode.commands.registerCommand('diffDefinition.references', () =>
      go('vscode.executeReferenceProvider', 'editor.action.goToReferences', '참조'),
    ),
  );
}
