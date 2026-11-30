// Headless Chrome standing in for the VS Code webview: it loads the capture
// page (buildCaptureHtml) and hands back the page images. Chrome is driven
// over the DevTools protocol on a pipe (--remote-debugging-pipe), so no
// browser automation package is needed.
import { ChildProcess, spawn } from 'child_process';
import { existsSync, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable, Writable } from 'stream';
import { pathToFileURL } from 'url';
import { buildCaptureHtml, CaptureParams, CaptureResult, OutlineItem, TextRun } from './convert';

// An explicit path (the --chrome option or NOTEPDF_CHROME) wins; otherwise the
// usual install locations of Chrome, Chromium and Edge.
export function findChrome(explicit?: string): string {
  const wanted = explicit || process.env.NOTEPDF_CHROME;
  if (wanted) {
    if (!existsSync(wanted)) {
      throw new Error(`Browser not found: ${wanted}`);
    }
    return wanted;
  }
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    for (const root of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      candidates.push(
        path.join(root, 'Google Chrome.app/Contents/MacOS/Google Chrome'),
        path.join(root, 'Chromium.app/Contents/MacOS/Chromium'),
        path.join(root, 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
      );
    }
  } else if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (root) {
        candidates.push(
          path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
          path.join(root, 'Chromium', 'Application', 'chrome.exe'),
          path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
        );
      }
    }
  } else {
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
        candidates.push(path.join(dir, name));
      }
    }
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error('Chrome, Chromium or Edge not found. Install one, or pass its path with --chrome (or NOTEPDF_CHROME).');
  }
  return found;
}

interface Message {
  id?: number;
  method?: string;
  sessionId?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
}

// The capture page posts through acquireVsCodeApi(); this stands in for it.
// The page images go one message each: a long document's result in a single
// message can run to hundreds of megabytes.
const SHIM = `window.acquireVsCodeApi = () => ({
  postMessage(msg) {
    if (msg.type === 'result') {
      msg.pages.forEach((image) => notepdfPost(JSON.stringify({ type: 'page', image })));
      msg = Object.assign({}, msg, { pages: [] });
    }
    notepdfPost(JSON.stringify(msg));
  },
});`;

export class Browser {
  private nextId = 1;
  private readonly waiting = new Map<number, { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  private onEvent: ((message: Message) => void) | undefined;
  private onExit: ((error: Error) => void) | undefined;

  private constructor(private readonly child: ChildProcess, private readonly tempDir: string) {
    const input = child.stdio[4] as Readable;
    // Messages are JSON, each ended by a NUL byte.
    let pending: Buffer[] = [];
    input.on('data', (chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(0, start); end !== -1; end = chunk.indexOf(0, start)) {
        pending.push(chunk.subarray(start, end));
        this.dispatch(JSON.parse(Buffer.concat(pending).toString('utf8')) as Message);
        pending = [];
        start = end + 1;
      }
      if (start < chunk.length) {
        pending.push(chunk.subarray(start));
      }
    });
    const gone = (reason: string) => {
      const error = new Error(reason);
      this.waiting.forEach((call) => call.reject(error));
      this.waiting.clear();
      this.onExit?.(error);
    };
    child.on('exit', () => gone('The browser exited before the capture finished'));
    child.on('error', (error) => gone(`The browser could not be started: ${error.message}`));
  }

  static async launch(chromePath: string): Promise<Browser> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'notepdf-'));
    const args = [
      '--headless=new',
      '--remote-debugging-pipe',
      `--user-data-dir=${path.join(tempDir, 'profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--hide-scrollbars',
      '--window-size=1280,900',
      // Chrome refuses to start as root (containers) with its sandbox on.
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
    ];
    const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    return new Browser(child, tempDir);
  }

  private dispatch(message: Message): void {
    if (message.id !== undefined) {
      const call = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.error) {
        call?.reject(new Error(message.error.message));
      } else {
        call?.resolve(message.result ?? {});
      }
    } else {
      this.onEvent?.(message);
    }
  }

  private send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      (this.child.stdio[3] as Writable).write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  // Same contract as the extension's captureInWebview.
  async capture(mediaDir: string, params: CaptureParams, onProgress: (done: number, total: number) => void): Promise<CaptureResult> {
    const html = await buildCaptureHtml(mediaDir, params, 'file:', pathToFileURL(path.join(mediaDir, 'html2canvas.min.js')).href);
    const pagePath = path.join(this.tempDir, 'page.html');
    await fs.writeFile(pagePath, html);

    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank' });
    try {
      const { sessionId } = (await this.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string };
      await this.send('Page.enable', {}, sessionId);
      await this.send('Runtime.enable', {}, sessionId);
      await this.send('Runtime.addBinding', { name: 'notepdfPost' }, sessionId);
      await this.send('Page.addScriptToEvaluateOnNewDocument', { source: SHIM }, sessionId);

      const timeoutSeconds = params.settings.renderTimeoutSeconds;
      return await new Promise<CaptureResult>((resolve, reject) => {
        const pages: string[] = [];
        const finish = (settle: () => void) => {
          clearTimeout(timeout);
          this.onEvent = undefined;
          this.onExit = undefined;
          settle();
        };
        const timeout = setTimeout(
          () => finish(() => reject(new Error(`Rendering timed out after ${timeoutSeconds}s (renderTimeoutSeconds)`))),
          timeoutSeconds * 1000
        );
        this.onExit = (error) => finish(() => reject(error));
        this.onEvent = (event) => {
          if (event.method !== 'Runtime.bindingCalled' || event.sessionId !== sessionId) {
            return;
          }
          const msg = JSON.parse(String(event.params?.payload)) as Record<string, unknown>;
          if (msg.type === 'page') {
            pages.push(String(msg.image));
          } else if (msg.type === 'progress') {
            onProgress(Number(msg.done), Number(msg.total));
          } else if (msg.type === 'result') {
            const texts = (msg.texts as TextRun[][] | undefined) ?? pages.map(() => []);
            const outline = (msg.outline as OutlineItem[] | undefined) ?? [];
            finish(() => resolve({ pages, texts, outline }));
          } else if (msg.type === 'error') {
            finish(() => reject(new Error(String(msg.message ?? 'Unknown rendering error'))));
          }
        };
        this.send('Page.navigate', { url: pathToFileURL(pagePath).href }, sessionId).catch((error) => finish(() => reject(error)));
      });
    } finally {
      await this.send('Target.closeTarget', { targetId }).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    if (this.child.exitCode === null) {
      const exited = new Promise((resolve) => this.child.once('exit', resolve));
      this.send('Browser.close').catch(() => undefined);
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
      this.child.kill();
    }
    await fs.rm(this.tempDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
