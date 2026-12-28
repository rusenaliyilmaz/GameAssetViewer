// AssetIndexer Electron main process.
//
// Security posture:
//  * Renderer runs from a 127.0.0.1-only loopback static server
//    (electron/static-server.js), never file://, so ES modules and
//    the Three.js import map behave exactly as in a browser.
//  * contextIsolation: true, nodeIntegration: false, sandbox: true,
//    narrow folder-picker preload in library mode -- the renderer is plain web code with no
//    Node access. Configuration reaches it only via the existing
//    ?api= / ?demo= URL parameters.
//  * Navigation and new windows are restricted to the loopback
//    origin; http(s) external links open in the system browser.
//
// Configuration (environment / CLI):
//  * ASSETINDEXER_API_URL  -- backend base URL (http/https only)
//  * ASSETINDEXER_DEMO=1   -- offline demo catalogue (or --demo)
//  * ASSETINDEXER_PORT     -- pin the loopback port (default: 8765; 0 = ephemeral)

import { app, BrowserWindow, shell, ipcMain, dialog } from 'electron';
import { configuredEmbeddingBackend, packagedRuntimePython, startCatalog } from './backend.js';
import { installLibrary } from './library.js';
import path from 'node:path';
import {
  catalogHasActiveScans,
  ensureCatalogStorageDirectory,
  ensureStorageDirectory,
  resolveCatalogStorage,
  writeStorageSetting,
} from './storage.js';
import { fileURLToPath } from 'node:url';
import { buildRendererUrl, resolveElectronConfig } from './config.js';
import { startStaticServer } from './static-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');

let mainWindow = null;
let catalog = null;
let catalogStorage = null;
let staticServer = null;
let staticServerPromise = null;

function persistStorageChoice(directory, defaultPath) {
  const custom = path.resolve(directory) !== path.resolve(defaultPath);
  writeStorageSetting(librarySettingsDirectory(), custom ? directory : null);
  return { ...catalogStorage, path: path.resolve(directory), custom };
}

function librarySettingsDirectory() {
  return path.join(app.getPath('appData'), 'AssetIndexer');
}

async function stopCatalogServices() {
  const runningCatalog = catalog;
  catalog = null;
  if (runningCatalog) await runningCatalog.close();
  const server = staticServer;
  staticServer = null;
  if (server?.close) await server.close();
}

async function prepareCatalogStorage() {
  const plan = resolveCatalogStorage({
    env: process.env,
    userData: app.getPath('userData'),
    settingsDirectory: librarySettingsDirectory(),
    backend: configuredEmbeddingBackend(),
  });
  try {
    ensureCatalogStorageDirectory(plan);
    return plan;
  } catch (error) {
    if (plan.locked) {
      throw new Error(`ASSETINDEXER_STORAGE_ROOT is unavailable: ${plan.path}. ${error.message}`);
    }
    const choice = await dialog.showMessageBox({
      type: 'warning',
      message: 'The selected index folder is unavailable',
      detail: `${plan.path}\n\nReconnect the drive or choose another folder.`,
      buttons: ['Choose Folder…', 'Use Default Folder', 'Quit'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (choice.response === 0) {
      const selection = await dialog.showOpenDialog({
        title: 'Choose index folder',
        properties: ['openDirectory', 'createDirectory'],
        buttonLabel: 'Use This Folder',
      });
      if (selection.canceled || !selection.filePaths.length) {
        app.quit();
        return null;
      }
      const selected = path.resolve(selection.filePaths[0]);
      ensureStorageDirectory(selected);
      catalogStorage = { ...plan, path: selected };
      return persistStorageChoice(selected, plan.defaultPath);
    }
    if (choice.response === 1) {
      ensureStorageDirectory(plan.defaultPath);
      writeStorageSetting(librarySettingsDirectory(), null);
      return { ...plan, path: plan.defaultPath, custom: false };
    }
    app.quit();
    return null;
  }
}

async function changeCatalogStorage(directory) {
  if (!catalogStorage || catalogStorage.locked) {
    throw new Error('The index folder is controlled by ASSETINDEXER_STORAGE_ROOT.');
  }
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    throw new Error('Choose an absolute index folder.');
  }
  const next = path.resolve(directory);
  if (next === catalogStorage.path) return { restarting: false, path: next };
  ensureStorageDirectory(next, { create: false });
  // The native picker returns an existing folder. Check immediately before persistence.
  if (catalog && await catalogHasActiveScans(catalog)) {
    throw new Error('Wait for active scans to finish before changing the index folder.');
  }
  catalogStorage = persistStorageChoice(next, catalogStorage.defaultPath);
  await stopCatalogServices();
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 250);
  return { restarting: true, path: next };
}

async function ensureStaticServer(config) {
  if (staticServer) return staticServer;
  if (!staticServerPromise) {
    staticServerPromise = startStaticServer({ root: APP_ROOT, port: config.port })
      .then((server) => {
        staticServer = server;
        return server;
      })
      .finally(() => {
        staticServerPromise = null;
      });
  }
  return staticServerPromise;
}

async function createWindow() {
  const config = resolveElectronConfig(process.env, process.argv.slice(2));
  // Use a private origin in library mode. A fixed port is useful for the
  // desktop thumbnail cache; only the trusted window receives API access.
  const server = await ensureStaticServer(config);
  if (mainWindow) return mainWindow;
  const libraryMode = app.isPackaged || process.argv.includes('--library');
  if (libraryMode && !config.demo) {
    catalogStorage ??= await prepareCatalogStorage();
    if (!catalogStorage) return null;
    const python = process.env.ASSETINDEXER_PYTHON ||
      (app.isPackaged ? packagedRuntimePython(process.resourcesPath) : undefined);
    catalog ??= await startCatalog({
      root: path.resolve(APP_ROOT, '..'),
      storage: catalogStorage.path,
      origin: new URL(server.url).origin,
      python,
    });
    config.apiUrl = catalog.endpoint;
  }
  const rendererUrl = buildRendererUrl(server.url, config);
  const loopbackOrigin = new URL(server.url).origin;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    title: 'AssetIndexer',
    webPreferences: {
      ...(catalog ? { preload: path.join(__dirname, 'preload.cjs') } : {}),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
    },
  });

  if (catalog) {
    installLibrary({
      ipcMain,
      dialog,
      shell,
      window: mainWindow,
      origin: loopbackOrigin,
      ...catalog,
      storageInfo: catalogStorage,
      changeStorage: changeCatalogStorage,
    });
  }
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== loopbackOrigin) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  const window = mainWindow;
  window.once('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });

  await window.loadURL(rendererUrl);
  return window;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app
    .whenReady()
    .then(createWindow)
    .catch((error) => {
      if (app.isPackaged || process.argv.includes('--library'))
        dialog.showErrorBox('Could not open the local catalog', error.message);
      console.error('Failed to start AssetIndexer:', error);
      app.quit();
    });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow().catch((error) => console.error('Failed to recreate AssetIndexer window:', error));
    }
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', () => {
    catalog?.close();
    catalog = null;
    staticServer?.close?.();
    staticServer = null;
  });
}
