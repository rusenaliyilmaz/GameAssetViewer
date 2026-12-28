const { app, dialog } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'library-storage-test-'));
const appData = path.join(tmp, 'app-data');
const userData = path.join(tmp, 'user-data');
const chosenIndex = path.join(tmp, 'My Asset Index');
fs.mkdirSync(chosenIndex, { recursive: true });
app.setPath('appData', appData);
app.setPath('userData', userData);
delete process.env.ASSETINDEXER_STORAGE_ROOT;
process.env.ASSETINDEXER_EMBEDDING_BACKEND = 'hash';
process.env.ASSETINDEXER_PORT = '0';
process.argv.push('--library');

let relaunched = false;
app.relaunch = () => {
  relaunched = true;
};
app.exit = () => {};
app.once('quit', () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [chosenIndex] });
dialog.showMessageBox = async () => ({ response: 1 });
dialog.showErrorBox = (_, message) => {
  console.log('ERROR', message);
  app.exit = (code) => process.exit(code || 3);
  app.exit(3);
};

app.on('browser-window-created', (_, win) => {
  win.hide();
  const wc = win.webContents;
  wc.once('did-finish-load', async () => {
    const js = (code) => wc.executeJavaScript(code, true);
    const check = async (condition) => {
      for (let i = 0; i < 80; i++) {
        if (await js('Boolean(' + condition + ')')) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error('missing ' + condition);
    };
    try {
      await check('document.querySelector(".library-folders-trigger")');
      await js('document.querySelector(".library-folders-trigger").click()');
      await check('document.querySelector(".library-storage__path")');
      const before = await js('document.querySelector(".library-storage__path").textContent');
      if (!before.includes('catalog-hash')) throw new Error('unexpected default index folder: ' + before);
      const disabled = await js('document.querySelector(".library-storage__button").disabled');
      if (disabled) throw new Error('index folder button was disabled');
      await js('document.querySelector(".library-storage__button").click()');
      for (let i = 0; i < 80 && !relaunched; i++) await new Promise((resolve) => setTimeout(resolve, 100));
      if (!relaunched) throw new Error('restart was not requested');
      const settings = JSON.parse(
        fs.readFileSync(path.join(appData, 'AssetIndexer', 'library-settings.json'), 'utf8'),
      );
      if (settings.indexDirectory !== chosenIndex) {
        throw new Error('chosen folder was not persisted: ' + JSON.stringify(settings));
      }
      if (!fs.statSync(chosenIndex).isDirectory()) throw new Error('chosen folder is missing');
      console.log('PASS index folder picker persisted the chosen directory and requested restart.');
    } catch (error) {
      console.log('FAIL', String(error));
      process.exitCode = 1;
    } finally {
      app.quit();
    }
  });
});

import(pathToFileURL(path.join(__dirname, '../electron/main.js')).href).catch((error) => {
  console.error(error);
  app.exit(2);
});
