// PDF Ink – extension host side.
// Opens PDFs in a webview (pdf.js + ink canvases). Ink lives in a sidecar
// file `<name>.pdf.ink.json`: next to the PDF, or in the folder set by the
// `pdfInk.inkFolder` setting (per workspace/repo or global).
const vscode = require('vscode');
const path = require('path');
const os = require('os');

const VIEW_TYPE = 'pdfInk.editor';

function activate(context) {
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, new InkEditorProvider(context), {
      webviewOptions: { retainContextWhenHidden: true },
      supportsMultipleEditorsPerDocument: false,
    }),
    vscode.commands.registerCommand('pdfInk.open', (uri) => {
      uri = uri || vscode.window.activeTextEditor?.document.uri || activeTabUri();
      if (!uri) return vscode.window.showWarningMessage('PDF Ink: no PDF selected.');
      vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
    }),
  );
}

function activeTabUri() {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input && input.uri;
}

const legacySidecar = (pdfUri) => pdfUri.with({ path: pdfUri.path + '.ink.json' });

// Where the ink for this PDF is stored, from the `pdfInk.inkFolder` setting:
//   ""            → next to the PDF (default)
//   relative path → inside the PDF's workspace folder, mirroring the PDF's sub-path
//                   (".pdf-ink" → <repo>/.pdf-ink/lectures/01.pdf.ink.json)
//   absolute path → that folder, mirroring the PDF's full path (no collisions between repos)
function sidecarUri(pdfUri) {
  let dir = String(vscode.workspace.getConfiguration('pdfInk', pdfUri).get('inkFolder') || '').trim();
  if (!dir) return legacySidecar(pdfUri);
  if (dir === '~' || dir.startsWith('~/')) dir = path.join(os.homedir(), dir.slice(1));
  const name = path.posix.basename(pdfUri.path) + '.ink.json';
  if (path.isAbsolute(dir)) {
    const base = vscode.Uri.file(dir);
    const parts = pdfUri.path.split('/').filter(Boolean).map((p) => p.replace(/:$/, '')); // drop "c:" colon on Windows
    return vscode.Uri.joinPath(base, ...parts.slice(0, -1), name);
  }
  const ws = vscode.workspace.getWorkspaceFolder(pdfUri);
  if (!ws) return vscode.Uri.joinPath(pdfUri, '..', dir, name); // PDF outside the workspace: relative to its folder
  const rel = path.posix.relative(ws.uri.path, path.posix.dirname(pdfUri.path));
  return vscode.Uri.joinPath(ws.uri, dir, ...rel.split('/').filter(Boolean), name);
}

class InkEditorProvider {
  constructor(context) {
    this.context = context;
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  async resolveCustomEditor(document, panel) {
    const pdfUri = document.uri;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const webview = panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [media, vscode.Uri.joinPath(pdfUri, '..')] };
    webview.html = this.html(webview, media);

    const viewKey = 'view:' + pdfUri.toString();
    let writing = Promise.resolve();
    let current = null; // the ink file this editor reads and writes
    const same = (a, b) => a.toString() === b.toString();
    const wsFolder = () => vscode.workspace.getWorkspaceFolder(pdfUri);

    // Move this PDF's ink file to where the setting points now (the file follows the setting).
    // Never overwrites: if a file already exists there, keep using the current one.
    const follow = async () => {
      const target = sidecarUri(pdfUri);
      if (!current || same(current, target)) { current = target; return null; }
      if (!(await exists(current))) { current = target; return null; }
      if (await exists(target)) {
        vscode.window.showWarningMessage(`PDF Ink: ${display(target)} already exists, so the ink stays in ${display(current)}.`);
        return null;
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(target, '..'));
      await vscode.workspace.fs.rename(current, target, { overwrite: false });
      const from = current;
      current = target;
      return from;
    };
    const display = (u) => {
      const ws = wsFolder();
      if (ws && u.path.startsWith(ws.uri.path + '/')) return u.path.slice(ws.uri.path.length + 1);
      const home = os.homedir();
      return u.fsPath.startsWith(home + path.sep) ? '~' + u.fsPath.slice(home.length) : u.fsPath;
    };
    const sendSettings = async (note = '') => {
      const i = vscode.workspace.getConfiguration('pdfInk', pdfUri).inspect('inkFolder') || {};
      const ws = wsFolder();
      const local = ws && (i.workspaceFolderValue !== undefined || i.workspaceValue !== undefined);
      const value = (local ? i.workspaceFolderValue ?? i.workspaceValue : i.globalValue) ?? '';
      const file = current || sidecarUri(pdfUri);
      webview.postMessage({ type: 'settings', value, scope: local ? 'workspace' : 'global', project: ws ? ws.name : null,
        path: display(file), exists: await exists(file), note });
    };
    const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('pdfInk.inkFolder', pdfUri) || !current) return;
      writing = writing.catch(() => {}).then(async () => {
        const from = await follow();
        await sendSettings(from ? `Moved from ${display(from)}` : '');
      }).catch((err) => vscode.window.showErrorMessage('PDF Ink: could not move the ink file: ' + err.message));
    });
    panel.onDidDispose(() => cfgSub.dispose());

    webview.onDidReceiveMessage(async (msg) => {
      try {
        switch (msg.type) {
          case 'ready': {
            // The configured location first; ink saved before the setting (or with another value of it)
            // still sits next to the PDF: read it from there and move it to the configured place.
            const inkUri = sidecarUri(pdfUri), legacy = legacySidecar(pdfUri);
            current = inkUri;
            let ink = await readJson(inkUri);
            if (ink === null && !same(inkUri, legacy)) {
              ink = await readJson(legacy);
              if (ink !== null) {
                current = legacy;
                await follow().catch(() => {}); // if the move fails, keep using the old file
              }
            }
            webview.postMessage({
              type: 'init',
              name: path.basename(pdfUri.path),
              pdfUrl: webview.asWebviewUri(pdfUri).toString(),
              ink,
              prefs: this.context.globalState.get('prefs') || null,
              signature: this.context.globalState.get('signature') || null,
              view: this.context.workspaceState.get(viewKey) || null,
              assets: {
                worker: webview.asWebviewUri(vscode.Uri.joinPath(media, 'pdf.worker.min.mjs')).toString(),
                base: webview.asWebviewUri(media).toString() + '/',
              },
            });
            break;
          }
          case 'needBytes': {
            // Fallback when the webview can't fetch the PDF URL. Base64 survives postMessage reliably.
            const raw = await vscode.workspace.fs.readFile(pdfUri);
            webview.postMessage({ type: 'bytes', b64: Buffer.from(raw).toString('base64') });
            break;
          }
          case 'save': {
            // Serialize writes so an older snapshot never overwrites a newer one.
            // Resolved per save, so a changed setting takes effect without reopening.
            const data = Buffer.from(JSON.stringify(msg.ink));
            writing = writing.catch(() => {}).then(async () => {
              const inkUri = current || sidecarUri(pdfUri);
              await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(inkUri, '..'));
              await vscode.workspace.fs.writeFile(inkUri, data);
            });
            await writing;
            webview.postMessage({ type: 'saved', seq: msg.seq });
            break;
          }
          case 'prefs':
            this.context.globalState.update('prefs', msg.prefs);
            break;
          case 'view':
            this.context.workspaceState.update(viewKey, msg.view);
            break;
          case 'export': {
            const base = pdfUri.path.replace(/\.pdf$/i, '');
            const target = await vscode.window.showSaveDialog({
              defaultUri: pdfUri.with({ path: base + '.annotated.pdf' }),
              filters: { PDF: ['pdf'] },
            });
            if (!target) return webview.postMessage({ type: 'exported', ok: false });
            await vscode.workspace.fs.writeFile(target, Buffer.from(msg.b64, 'base64'));
            webview.postMessage({ type: 'exported', ok: true });
            const pick = await vscode.window.showInformationMessage(
              `Exported ${path.basename(target.path)}`, 'Reveal');
            if (pick === 'Reveal') vscode.commands.executeCommand('revealFileInOS', target);
            break;
          }
          case 'getSettings':
            await sendSettings();
            break;
          case 'setInkFolder': {
            // scope 'workspace' → this project's .vscode/settings.json; 'global' → user settings (and the
            // project's own value is removed, otherwise it would still win)
            const cfg = vscode.workspace.getConfiguration('pdfInk', pdfUri);
            const value = String(msg.value || '').trim();
            const T = vscode.ConfigurationTarget;
            if (msg.scope === 'workspace' && wsFolder()) await cfg.update('inkFolder', value, T.WorkspaceFolder);
            else {
              await cfg.update('inkFolder', value || undefined, T.Global);
              const i = cfg.inspect('inkFolder') || {};
              if (wsFolder() && i.workspaceFolderValue !== undefined) await cfg.update('inkFolder', undefined, T.WorkspaceFolder);
              if (i.workspaceValue !== undefined) await cfg.update('inkFolder', undefined, T.Workspace);
            }
            await writing.catch(() => {});
            await sendSettings();
            break;
          }
          case 'pickFolder': {
            const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Use this folder' });
            if (pick && pick[0]) webview.postMessage({ type: 'pickedFolder', path: pick[0].fsPath });
            break;
          }
          case 'pickSignature': {
            const pick = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use as signature',
              filters: { Images: ['png', 'jpg', 'jpeg', 'webp'] } });
            if (!pick || !pick[0]) break;
            const raw = await vscode.workspace.fs.readFile(pick[0]);
            const ext = path.extname(pick[0].path).slice(1).toLowerCase();
            const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
            webview.postMessage({ type: 'signatureFile', dataUrl: `data:${mime};base64,${Buffer.from(raw).toString('base64')}` });
            break;
          }
          case 'saveSignature':
            await this.context.globalState.update('signature', msg.signature);
            break;
          case 'openSettings':
            vscode.commands.executeCommand('workbench.action.openSettings', '@ext:niklehmann.pdf-ink');
            break;
          case 'copy':
            await vscode.env.clipboard.writeText(String(msg.text || ''));
            break;
          case 'error':
            vscode.window.showErrorMessage('PDF Ink: ' + msg.message);
            break;
        }
      } catch (err) {
        vscode.window.showErrorMessage('PDF Ink: ' + (err && err.message ? err.message : err));
        if (msg.type === 'save') webview.postMessage({ type: 'saveFailed', seq: msg.seq });
      }
    });
  }

  html(webview, media) {
    const nonce = [...Array(32)].map(() => Math.random().toString(36)[2]).join('');
    const uri = (f) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
    const csp = [
      `default-src 'none'`,
      `img-src ${webview.cspSource} blob: data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}' ${webview.cspSource} 'wasm-unsafe-eval'`,
      `worker-src blob:`,
      `connect-src ${webview.cspSource}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('style.css')}">
</head>
<body>
<div id="toolbar"></div>
<div id="viewer"><div id="pages"></div></div>
<script type="module" nonce="${nonce}" src="${uri('webview.js')}"></script>
</body>
</html>`;
  }
}

async function exists(uri) {
  try { await vscode.workspace.fs.stat(uri); return true; } catch { return false; }
}

async function readJson(uri) {
  let raw;
  try {
    raw = await vscode.workspace.fs.readFile(uri);
  } catch {
    return null; // no sidecar yet
  }
  try {
    return JSON.parse(Buffer.from(raw).toString('utf8'));
  } catch (err) {
    // Keep the unreadable file so nothing is lost when we write fresh ink.
    const backup = uri.with({ path: uri.path + '.corrupt-' + Date.now() });
    await vscode.workspace.fs.copy(uri, backup);
    vscode.window.showWarningMessage(`PDF Ink: could not parse ${path.basename(uri.path)} (${err.message}). Backed it up as ${path.basename(backup.path)} and started with empty ink.`);
    return null;
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
