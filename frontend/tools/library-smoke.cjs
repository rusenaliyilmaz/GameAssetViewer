const { app, dialog, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
// Developer smoke check. Isolate the catalog, stub only picker, confirmation and Finder.
const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'library-desktop-test-'));
const folder = path.join(tmp, 'usb-test');
fs.mkdirSync(folder, { recursive: true });
const disk = path.join(folder, 'tree.obj');
fs.writeFileSync(disk, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3');
app.once('quit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
app.setPath('userData', path.join(tmp, 'user-data'));
process.env.ASSETINDEXER_STORAGE_ROOT = path.join(tmp, 'electron-database');
fs.mkdirSync(process.env.ASSETINDEXER_STORAGE_ROOT, { recursive: true });
process.env.ASSETINDEXER_EMBEDDING_BACKEND ||= 'hash';
process.env.ASSETINDEXER_PORT = '0';
process.argv.push('--library');
dialog.showOpenDialog = async () => ({ filePaths: [folder], canceled: false });
dialog.showErrorBox = (_, msg) => {
  console.log('ERROR', msg);
  app.exit(3);
};
dialog.showMessageBox = async () => ({ response: 1 });
let found;
shell.showItemInFolder = (p) => {
  found = p;
};
app.on('browser-window-created', (event, win) => {
  win.hide();
  const wc = win.webContents;
  wc.on('preload-error', (_, name, err) => console.log('preload error', err.message));
  wc.on('console-message', (_, level, message) => {
    if (level > 1) console.log('renderer', String(message).slice(0, 168));
  });
  wc.once('did-finish-load', async () => {
    let js = (x) => wc.executeJavaScript(x, true);
    const check = async (condition) => {
      for (let i = 0; i < 50; i++) {
        if (await js('Boolean(' + condition + ')')) return;
        await new Promise((r) => setTimeout(r, 200));
      }
      throw Error(
        'missing ' +
          condition +
          ' ' +
          (await js(
            'document.body.innerText.slice(0,280) + document.querySelector(".library-dialog")?.innerText',
          )),
      );
    };
    try {
      await check('document.querySelector(".library-folders-trigger")');
      await js('document.querySelector(".library-folders-trigger").click()');
      await check('document.querySelector(".library-dialog[open] .library-add")');
      await js('document.querySelector(".library-add").click()');
      await check('document.querySelector(".library-status[data-status=online]")');
      await check('document.querySelector(".card-title")');
      console.log(await js('document.querySelector(".library-dialog").innerText'));
      await js(
        'document.querySelector(".library-close").click();document.querySelector(".card-title").click()',
      );
      await check('document.querySelector("[data-reveal]:not(:disabled)")');
      await js('document.querySelector("[data-reveal]").click()');
      await new Promise((r) => setTimeout(r, 350));
      if (!found || fs.realpathSync(found) !== fs.realpathSync(disk)) throw Error('Reveal failed');
      await js('document.querySelector("#detail-close").click()');
      fs.renameSync(folder, folder + '-offline');
      await js('document.querySelector(".library-folders-trigger").click()');
      await check('document.querySelector(".library-status[data-status=offline]")');
      await js(
        'document.querySelector(".library-close").click();document.querySelector(".card-title").click()',
      );
      await check('document.querySelector("[data-reveal]:disabled")');
      await js('document.querySelector("#detail-close").click()');
      const returned = folder + '-reconnected';
      fs.renameSync(folder + '-offline', returned);
      dialog.showOpenDialog = async () => ({ filePaths: [returned], canceled: false });
      await js('document.querySelector(".library-folders-trigger").click()');
      await check('document.querySelector(".library-status[data-status=offline]")');
      await js('document.querySelector(".library-folder__actions button").click()');
      await check('document.querySelector(".library-status[data-status=online]")');
      await js(
        'document.querySelector(".library-close").click();document.querySelector(".card-title").click()',
      );
      await check('document.querySelector("[data-reveal]:not(:disabled)")');
      await js('document.querySelector("[data-reveal]").click()');
      await new Promise((r) => setTimeout(r, 300));
      if (fs.realpathSync(found) !== fs.realpathSync(path.join(returned, 'tree.obj')))
        throw Error('Reconnect reveal failed');
      console.log(
        'PASS reconnect. PASS actual Electron preload, live picker, online and offline catalog, Finder bridge.',
      );
    } catch (error) {
      console.log('FAIL', String(error));
      process.exitCode = 1;
    } finally {
      app.quit();
    }
  });
});
import(pathToFileURL(path.join(__dirname, '../electron/main.js')).href).catch((e) => {
  console.error(e);
  app.exit(2);
});
