// Markdown preview in the PDF's page and code theme. Renders the open document
// (unsaved edits included) with the same pipeline as the PDF, as one continuous
// column, and follows edits, changes made to the file outside VS Code and
// setting changes.
import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { buildDocumentHtml, buildPreviewHtml, localDate, PreviewActionGroup, PreviewLabels, readSettings } from './convert';

const COMMAND = 'ipynb-pdf-converter.previewMarkdown';
const RENDER_DELAY_MS = 300;
// The zoom last chosen in a preview ('fit' or a scale), kept across sessions.
const ZOOM_KEY = 'previewZoom';

// One panel per file; running the command again reveals it.
const panels = new Map<string, vscode.WebviewPanel>();
const timers = new Map<string, NodeJS.Timeout>();

export function registerPreview(context: vscode.ExtensionContext, log: (line: string) => void): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMAND, (arg?: unknown) => {
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      if (!uri || path.extname(uri.fsPath).toLowerCase() !== '.md') {
        vscode.window.showErrorMessage(vscode.l10n.t('Please select a .md file'));
        return;
      }
      openPreview(context, uri.fsPath, log);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => schedule(context, event.document.uri.fsPath, log)),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('notepdf')) {
        panels.forEach((_, filePath) => schedule(context, filePath, log));
      }
    })
  );
}

function openPreview(context: vscode.ExtensionContext, filePath: string, log: (line: string) => void): void {
  const existing = panels.get(filePath);
  if (existing) {
    existing.reveal(undefined, false);
    return;
  }
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  const panel = vscode.window.createWebviewPanel(
    'notepdfPreview',
    `Preview ${path.basename(filePath)}`,
    // A tab in the current editor group, not a split.
    { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
    { enableScripts: true, localResourceRoots: [mediaRoot] }
  );
  panel.iconPath = vscode.Uri.joinPath(mediaRoot, 'icon.png');
  panels.set(filePath, panel);
  panel.webview.onDidReceiveMessage((msg) => {
    if (msg?.type === 'run' && actionGroups(true).some((g) => g.actions.some((a) => a.command === msg.command))) {
      void runOnDocument(filePath, msg.command);
    } else if (msg?.type === 'zoom' && isZoom(msg.zoom)) {
      void context.globalState.update(ZOOM_KEY, msg.zoom);
    }
  });
  // Changes made outside VS Code. An open, unmodified editor reloads them and
  // fires onDidChangeTextDocument too, but a file with no open editor does not.
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(vscode.Uri.file(path.dirname(filePath)), path.basename(filePath))
  );
  const onDisk = (): void => schedule(context, filePath, log);
  watcher.onDidChange(onDisk);
  watcher.onDidCreate(onDisk);
  panel.onDidDispose(() => {
    watcher.dispose();
    panels.delete(filePath);
    clearTimeout(timers.get(filePath));
    timers.delete(filePath);
  });
  void render(context, filePath, log);
}

function schedule(context: vscode.ExtensionContext, filePath: string, log: (line: string) => void): void {
  if (!panels.has(filePath)) {
    return;
  }
  clearTimeout(timers.get(filePath));
  timers.set(
    filePath,
    setTimeout(() => {
      timers.delete(filePath);
      void render(context, filePath, log);
    }, RENDER_DELAY_MS)
  );
}

async function render(context: vscode.ExtensionContext, filePath: string, log: (line: string) => void): Promise<void> {
  const panel = panels.get(filePath);
  if (!panel) {
    return;
  }
  try {
    // The open editor's text, so the preview shows edits before they are saved.
    const raw = await currentText(filePath);
    const settings = readSettings(vscode.workspace.getConfiguration('notepdf'));
    const name = path.basename(filePath).replace(/\.md$/i, '');
    const vars = { file: name, name, date: localDate() };
    const body = await buildDocumentHtml(filePath, raw, settings, vars, (warning) => log(`⚠️ Preview: ${warning}`));
    const html = await buildPreviewHtml(context.asAbsolutePath('media'), body, settings, panel.webview.cspSource, labels(), actionGroups(settings.teacherMode), savedZoom(context));
    // The panel may have closed while rendering.
    if (panels.get(filePath) === panel) {
      panel.webview.html = html;
    }
  } catch (error) {
    log(`❌ Preview: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The open editor's text, so the preview shows edits before they are saved.
async function currentText(filePath: string): Promise<string> {
  const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === filePath);
  return open ? open.getText() : fs.readFile(filePath, 'utf-8');
}

function isZoom(value: unknown): value is string {
  return value === 'fit' || (typeof value === 'string' && Number(value) >= 0.1 && Number(value) <= 5);
}

function savedZoom(context: vscode.ExtensionContext): string {
  const value = context.globalState.get<string>(ZOOM_KEY);
  return isZoom(value) ? value : 'fit';
}

function labels(): PreviewLabels {
  return {
    zoomOut: vscode.l10n.t('Zoom out'),
    zoomIn: vscode.l10n.t('Zoom in'),
    fitWidth: vscode.l10n.t('Fit width'),
    outline: vscode.l10n.t('Outline'),
    noHeadings: vscode.l10n.t('No headings'),
  };
}

// The conversions of the right-click menus, as toolbar buttons. The teacher
// ones follow notepdf.teacherMode, as in the menus.
function actionGroups(teacherMode: boolean): PreviewActionGroup[] {
  const plain = vscode.l10n.t('Plain');
  const password = vscode.l10n.t('Password');
  const teacher = vscode.l10n.t('Teacher');
  const teacherPassword = vscode.l10n.t('Teacher + Password');
  const group = (label: string, prefix: string, titles: string[]): PreviewActionGroup => ({
    label,
    actions: [
      { command: prefix, label: plain, title: titles[0] },
      { command: `${prefix}WithPassword`, label: password, title: titles[1] },
      ...(teacherMode
        ? [
            { command: `${prefix}Teacher`, label: teacher, title: titles[2] },
            { command: `${prefix}TeacherWithPassword`, label: teacherPassword, title: titles[3] },
          ]
        : []),
    ],
  });
  return [
    group(vscode.l10n.t('PDF'), 'ipynb-pdf-converter.convertToPdf', [
      vscode.l10n.t('Convert to PDF'),
      vscode.l10n.t('Convert to PDF (with Password)'),
      vscode.l10n.t('Convert to PDF (Teacher)'),
      vscode.l10n.t('Convert to PDF (Teacher, with Password)'),
    ]),
    group(vscode.l10n.t('Note Area'), 'ipynb-pdf-converter.addNotes', [
      vscode.l10n.t('Add Note Area (PDF)'),
      vscode.l10n.t('Add Note Area (PDF, with Password)'),
      vscode.l10n.t('Add Note Area (Teacher)'),
      vscode.l10n.t('Add Note Area (Teacher, with Password)'),
    ]),
  ];
}

// Runs the same command as the right-click menu on the file, so the result
// lands where that command puts it (next to the source unless
// notepdf.outputDirectory is set). The commands read the file from disk, so
// unsaved edits are saved first.
async function runOnDocument(filePath: string, command: string): Promise<void> {
  const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === filePath);
  if (open?.isDirty && !(await open.save())) {
    return;
  }
  await vscode.commands.executeCommand(command, vscode.Uri.file(filePath));
}
