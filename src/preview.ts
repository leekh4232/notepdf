// Markdown preview in the PDF's page and code theme. Renders the open document
// (unsaved edits included) with the same pipeline as the PDF, as one continuous
// column, and follows edits and setting changes.
import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { buildDocumentHtml, buildPreviewHtml, localDate, readSettings } from './convert';

const COMMAND = 'ipynb-pdf-converter.previewMarkdown';
const RENDER_DELAY_MS = 300;

// One panel per file; running the command again reveals it.
const panels = new Map<string, vscode.WebviewPanel>();
const timers = new Map<string, NodeJS.Timeout>();

export function registerPreview(context: vscode.ExtensionContext, log: (line: string) => void): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(COMMAND, (arg?: unknown) => {
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      if (!uri || path.extname(uri.fsPath).toLowerCase() !== '.md') {
        vscode.window.showErrorMessage('Please select a .md file');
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
    const open = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === filePath);
    const raw = open ? open.getText() : await fs.readFile(filePath, 'utf-8');
    const settings = readSettings(vscode.workspace.getConfiguration('notepdf'));
    const name = path.basename(filePath).replace(/\.md$/i, '');
    const vars = { file: name, name, date: localDate() };
    const body = await buildDocumentHtml(filePath, raw, settings, vars, (warning) => log(`⚠️ Preview: ${warning}`));
    const html = await buildPreviewHtml(context.asAbsolutePath('media'), body, settings, panel.webview.cspSource);
    // The panel may have closed while rendering.
    if (panels.get(filePath) === panel) {
      panel.webview.html = html;
    }
  } catch (error) {
    log(`❌ Preview: ${error instanceof Error ? error.message : String(error)}`);
  }
}
