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

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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
  range: vscode.Range;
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

async function lookUp(provider: string, { source, position }: DiffContext): Promise<Target[]> {
  const found = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(provider, source, position);
  const targets = new Map<string, Target>();
  for (const item of found ?? []) {
    const uri = 'targetUri' in item ? item.targetUri : item.uri;
    const range = 'targetUri' in item ? (item.targetSelectionRange ?? item.targetRange) : item.range;
    targets.set(`${uri}#${range.start.line}:${range.start.character}`, { uri, range });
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

async function open({ uri, range }: Target, context: DiffContext): Promise<void> {
  const { diff, left, right, git } = context;
  const { start } = range;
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

/** A references peek that is open on top of a diff. */
interface Peek {
  context: DiffContext;
  targets: Target[];
  viewColumn: vscode.ViewColumn;
  /** Files that already had a tab, which must survive. */
  openBefore: Set<string>;
  /** Editors on screen before the peek: anything new without a column is its preview. */
  editorsBefore: Set<vscode.TextEditor>;
  /** Whether that preview has been on screen, and when it went away. */
  shown?: boolean;
  closedAt?: number;
}

let peek: Peek | undefined;

const isDiff = (input: unknown, { diff }: DiffContext) =>
  input instanceof vscode.TabInputTextDiff &&
  input.original.toString() === diff.original.toString() &&
  input.modified.toString() === diff.modified.toString();

/** Runs VS Code's own command. It opens the chosen file as a plain editor, which followPeek() turns into a diff. */
async function showPeek(command: string, targets: Target[], context: DiffContext): Promise<void> {
  const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs);
  peek = {
    context,
    targets,
    viewColumn: vscode.window.tabGroups.activeTabGroup.viewColumn,
    editorsBefore: new Set(vscode.window.visibleTextEditors),
    openBefore: new Set(tabs.flatMap(({ input }) => (input instanceof vscode.TabInputText ? [input.uri.toString()] : []))),
  };
  await vscode.commands.executeCommand(command);
}

/** Language servers ignore the read-only sides of a diff, so hand VS Code the locations found through the working file. */
async function peekLocations(document: vscode.TextDocument): Promise<vscode.Location[] | undefined> {
  if (!peek) return undefined;
  const { targets, context } = peek;
  const onRight = document.uri.toString() === context.diff.modified.toString();
  const disk = onRight ? await read(context.source) : undefined;
  return targets.map(({ uri, range }) => {
    // Point into the open diff for its own file: VS Code stays there, and drops duplicates it found itself.
    const line = disk && uri.path === document.uri.path ? mapLine(disk, range.start.line, document) : undefined;
    if (line === undefined) return new vscode.Location(uri, range);
    const down = line - range.start.line;
    return new vscode.Location(document.uri, new vscode.Range(range.start.translate(down), range.end.translate(down)));
  });
}

/** Notices when the peek closes, so that files opened later are left alone. */
function watchPeek(editors: readonly vscode.TextEditor[]): void {
  if (!peek) return;
  const { editorsBefore } = peek;
  const visible = editors.some(editor => editor.viewColumn === undefined && !editorsBefore.has(editor));
  if (visible) peek.shown = true;
  peek.closedAt = visible || !peek.shown ? undefined : (peek.closedAt ?? Date.now());
}

/** Runs when tabs change while a peek is open; acts once a peeked file has replaced the diff. */
async function followPeek(): Promise<void> {
  const group = vscode.window.tabGroups.activeTabGroup;
  const tab = group.activeTab;
  if (!peek || !tab || isDiff(tab.input, peek.context)) return;
  const { context, targets, viewColumn, openBefore, closedAt } = peek;
  peek = undefined;

  const plain = tab.input instanceof vscode.TabInputText ? tab.input.uri : undefined;
  const candidates = targets.filter(({ uri }) => uri.toString() === plain?.toString());
  // Choosing a location closes the peek and opens the file at once. Anything later is the user going elsewhere.
  if (!plain || !candidates.length || group.viewColumn !== viewColumn || Date.now() - (closedAt ?? Date.now()) > 1000) return;
  if (!(await sidesOf(plain, context))) return;

  // The cursor arrives slightly after the tab. A double click in the preview may land outside the listed locations.
  let range: vscode.Range | undefined;
  for (let i = 0; i < 10; i++) {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.uri.toString() === plain.toString()) {
      range = editor.selection;
      if (candidates.some(target => target.range.start.isEqual(editor.selection.start))) break;
    }
    await sleep(25);
  }
  if (!range || group.activeTab !== tab) return;

  // Step back first, so that Go Back from the new diff leads to this one and not to the plain file.
  await vscode.commands.executeCommand('workbench.action.navigateBack');
  for (let i = 0; i < 20 && !isDiff(group.activeTab?.input, context); i++) {
    await sleep(25);
  }
  const active = group.activeTab;
  if (active !== tab && !isDiff(active?.input, context)) return; // Something else was opened meanwhile.
  if (!tab.isDirty && !openBefore.has(plain.toString()) && isDiff(group.activeTab?.input, context)) {
    await vscode.window.tabGroups.close(tab, true);
  }
  await open({ uri: plain, range }, context);
}

async function go(provider: string, command: string, title: string): Promise<void> {
  peek = undefined;
  const context = await diffContext();
  if (context === 'native') {
    await vscode.commands.executeCommand(command);
    return;
  }
  if (!context) return;
  const targets = await lookUp(provider, context);
  if (!targets.length) return notify(`${title}를 찾지 못했습니다`);
  if (targets.length === 1) await open(targets[0], context);
  else await showPeek(command, targets, context);
}

export function activate(context: vscode.ExtensionContext): void {
  const readOnlySides = ['git', 'gitlens', 'review'].map(scheme => ({ scheme }));
  context.subscriptions.push(
    vscode.languages.registerReferenceProvider(readOnlySides, { provideReferences: peekLocations }),
    vscode.languages.registerDefinitionProvider(readOnlySides, { provideDefinition: peekLocations }),
    vscode.window.tabGroups.onDidChangeTabs(followPeek),
    vscode.window.onDidChangeVisibleTextEditors(watchPeek),
    vscode.commands.registerCommand('diffDefinition.go', () =>
      go('vscode.executeDefinitionProvider', 'editor.action.revealDefinition', '정의'),
    ),
    vscode.commands.registerCommand('diffDefinition.references', () =>
      go('vscode.executeReferenceProvider', 'editor.action.goToReferences', '참조'),
    ),
  );
}
