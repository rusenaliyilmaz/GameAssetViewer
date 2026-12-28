export function installLibrary({
  ipcMain,
  dialog,
  shell,
  window,
  origin,
  endpoint,
  token,
  request = fetch,
  storageInfo = null,
  changeStorage = null,
}) {
  async function call(route, method = 'GET', body) {
    const response = await request(endpoint + '/api/library/' + route, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: { 'X-Library-Token': token, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(typeof error.detail === 'string' ? error.detail : 'Library service unavailable.');
    }
    return response.json();
  }

  async function chooseFolder(route, label) {
    const selection = await dialog.showOpenDialog(window, {
      title: label,
      properties: ['openDirectory'],
      buttonLabel: label,
    });
    if (selection.canceled || !selection.filePaths.length) return null;
    if (route !== 'folders') {
      const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        message: 'Reconnect using this folder?',
        detail:
          selection.filePaths[0] +
          '\nThe next scan replaces the previous folder’s catalog entries. Your files stay where they are.',
        buttons: ['Cancel', 'Reconnect'],
        cancelId: 0,
        defaultId: 0,
      });
      if (response !== 1) return null;
    }
    await call(route, 'POST', { path: selection.filePaths[0] });
    return true;
  }

  const uuid = /^[a-f0-9]{32}$/;
  const storage = () => storageInfo && {
    path: storageInfo.path,
    custom: Boolean(storageInfo.custom),
    locked: Boolean(storageInfo.locked),
    defaultPath: storageInfo.defaultPath,
  };
  const actions = {
    async list() {
      const rows = await call('folders');
      return rows.map(({ identity, ...folder }) => folder);
    },
    async add() {
      return chooseFolder('folders', 'Add folder');
    },
    async reconnect(id) {
      if (!uuid.test(id)) throw new Error('Invalid folder');
      return chooseFolder(`folders/${id}/reconnect`, 'Reconnect folder');
    },
    async rescan(id) {
      if (!uuid.test(id)) throw new Error('Invalid folder');
      await call(`folders/${id}/rescan`, 'POST');
      return true;
    },
    async remove(id) {
      if (!uuid.test(id)) throw new Error('Invalid folder');
      await call(`folders/${id}`, 'DELETE');
      return true;
    },
    async reveal(id) {
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid asset');
      const { path } = await call('locations/' + id);
      shell.showItemInFolder(path);
      return true;
    },
    async storage() {
      return storage();
    },
    async chooseStorage() {
      if (!storageInfo || typeof changeStorage !== 'function') {
        throw new Error('Index folder selection is unavailable.');
      }
      if (storageInfo.locked) {
        throw new Error('The index folder is controlled by ASSETINDEXER_STORAGE_ROOT.');
      }
      const folders = await call('folders');
      if (folders.some((folder) => ['queued', 'scanning'].includes(folder.status))) {
        throw new Error('Wait for active scans to finish before changing the index folder.');
      }
      const selection = await dialog.showOpenDialog(window, {
        title: 'Choose index folder',
        defaultPath: storageInfo.path,
        properties: ['openDirectory', 'createDirectory'],
        buttonLabel: 'Use This Folder',
      });
      if (selection.canceled || !selection.filePaths.length) return null;
      const selected = selection.filePaths[0];
      if (selected === storageInfo.path) return { restarting: false, path: selected };
      const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        message: 'Use this index folder?',
        detail:
          selected +
          '\n\nAssetIndexer will restart to use this folder. The existing catalog stays in its current folder, and source assets are untouched.',
        buttons: ['Cancel', 'Restart and Use Folder'],
        cancelId: 0,
        defaultId: 0,
      });
      if (response !== 1) return null;
      const result = await changeStorage(selected);
      if (result?.restarting) {
        storageInfo.path = result.path;
        storageInfo.custom = result.path !== storageInfo.defaultPath;
      }
      return result;
    },
  };
  const contents = window.webContents;
  for (const [action, run] of Object.entries(actions)) {
    ipcMain.handle('library:' + action, (event, id) => {
      if (
        !event.senderFrame ||
        event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        new URL(event.senderFrame.url).origin !== origin
      )
        throw new Error('Untrusted window');
      return run(id);
    });
  }
  const network = contents.session.webRequest;
  network.onBeforeSendHeaders({ urls: [endpoint + '/api/*'] }, (details, callback) => {
    if (
      details.webContentsId === contents.id &&
      new URL(details.url).origin === endpoint &&
      (!details.frame || details.frame === contents.mainFrame)
    ) {
      details.requestHeaders['X-Library-Token'] = token;
    }
    callback({ requestHeaders: details.requestHeaders });
  });
  window.once('closed', () => {
    for (const action of Object.keys(actions)) ipcMain.removeHandler('library:' + action);
    network.onBeforeSendHeaders(null);
  });
}
