// Markdown preview in the PDF's page and code theme. Renders the open document
// (unsaved edits included) with the same pipeline as the PDF, as one continuous
// column, and follows edits and setting changes.
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { promises as fs } from 'fs';
import { buildDocumentHtml, buildPreviewHtml, localDate, PreviewLabels, readSettings } from './convert';

const COMMAND = 'ipynb-pdf-converter.previewMarkdown';
const RENDER_DELAY_MS = 300;

// One panel per file; running the command again reveals it.
const panels = new Map<string, vscode.WebviewPanel>();
const timers = new Map<string, NodeJS.Timeout>();

// Renders a document (text given, so unsaved edits print too) to PDF bytes.
export type MakePdf = (
  filePath: string,
  source: string,
  token: vscode.CancellationToken,
  onProgress: (message: string, fraction: number) => void
) => Promise<Uint8Array>;
let makePdf: MakePdf;

export function registerPreview(context: vscode.ExtensionContext, log: (line: string) => void, toPdf: MakePdf): void {
  makePdf = toPdf;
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
    existing.reveal(undefined, true);
    return;
  }
  const mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
  const panel = vscode.window.createWebviewPanel(
    'notepdfPreview',
    `Preview ${path.basename(filePath)}`,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, localResourceRoots: [mediaRoot] }
  );
  panel.iconPath = vscode.Uri.joinPath(mediaRoot, 'icon.png');
  panels.set(filePath, panel);
  panel.webview.onDidReceiveMessage((msg) => {
    if (msg?.type === 'print') {
      void printDocument(filePath, log);
    }
  });
  panel.onDidDispose(() => {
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
    const html = await buildPreviewHtml(context.asAbsolutePath('media'), body, settings, panel.webview.cspSource, labels());
    // The panel may have closed while rendering.
    if (panels.get(filePath) === panel) {
      panel.webview.html = html;
    }
  } catch (error) {
    log(`❌ Preview: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The open editor's text, so the preview and print show edits before they are saved.
async function currentText(filePath: string): Promise<string> {
  const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === filePath);
  return open ? open.getText() : fs.readFile(filePath, 'utf-8');
}

function labels(): PreviewLabels {
  return {
    zoomOut: vscode.l10n.t('Zoom out'),
    zoomIn: vscode.l10n.t('Zoom in'),
    fitWidth: vscode.l10n.t('Fit width'),
    outline: vscode.l10n.t('Outline'),
    print: vscode.l10n.t('Print'),
    noHeadings: vscode.l10n.t('No headings'),
  };
}

// A VS Code webview cannot open the print dialog, so printing makes the PDF
// (same pages as the convert command, unsaved edits included) in the temp
// folder and opens it in the system's PDF viewer, where it is printed.
async function printDocument(filePath: string, log: (line: string) => void): Promise<void> {
  const name = path.basename(filePath).replace(/\.md$/i, '');
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Preparing {0} for printing', name), cancellable: true },
    async (progress, token) => {
      try {
        let reached = 0;
        const bytes = await makePdf(filePath, await currentText(filePath), token, (message, fraction) => {
          const next = Math.round(fraction * 100);
          progress.report({ message, increment: next - reached });
          reached = next;
        });
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'notepdf-print-'));
        const pdfPath = path.join(dir, `${name}.pdf`);
        await fs.writeFile(pdfPath, bytes);
        log(`🖨 Print: ${pdfPath}`);
        await vscode.env.openExternal(vscode.Uri.file(pdfPath));
      } catch (error) {
        if (token.isCancellationRequested) {
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        log(`❌ Print: ${message}`);
        vscode.window.showErrorMessage(vscode.l10n.t('Could not prepare the document for printing: {0}', message));
      }
    }
  );
}
