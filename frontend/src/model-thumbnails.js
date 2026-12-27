// Low-resolution 3D thumbnails for result cards. A single renderer is
// shared by all cards and renders sequentially so the grid does not create
// one WebGL context per asset. The detail viewer keeps its own interactive
// viewer; this module only produces static PNG data URLs.

import { resolveAssetUrl } from './api.js';
import { detectModelFormat, modelLoaderName } from './model3d.js';
import {
  createModelThumbnailCache, modelThumbnailCacheKey,
} from './model-thumbnail-cache.js';
import {
  disposeObject3d, extractModelRoot, frameModel, loadModel3d,
} from './viewer3d.js';

export const MODEL_THUMBNAIL_WIDTH = 256;
export const MODEL_THUMBNAIL_HEIGHT = 160;

async function defaultImportThree() {
  return import('three');
}

async function defaultImportLoaderModule(format) {
  if (format === 'fbx') return import('three/addons/loaders/FBXLoader.js');
  if (format === 'obj') return import('three/addons/loaders/OBJLoader.js');
  return import('three/addons/loaders/GLTFLoader.js');
}

function loaderKey(format) {
  return format === 'glb' || format === 'gltf' ? 'gltf' : format;
}

/**
 * Create the shared, sequential thumbnail renderer. Dependencies are
 * injectable for Node tests; no WebGL context is created until the first
 * model has loaded successfully.
 */
export function createModelThumbnailRenderer(deps = {}) {
  const width = deps.width || MODEL_THUMBNAIL_WIDTH;
  const height = deps.height || MODEL_THUMBNAIL_HEIGHT;
  const loaders = deps.loaders ? { ...deps.loaders } : {};
  let threePromise = null;
  let renderer = deps.renderer || null;
  let disposed = false;
  let queue = Promise.resolve();

  function getThree() {
    if (deps.THREE) return Promise.resolve(deps.THREE);
    if (!threePromise) {
      threePromise = Promise.resolve()
        .then(() => (deps.importThree || defaultImportThree)())
        .catch((error) => {
          threePromise = null;
          throw error;
        });
    }
    return threePromise;
  }

  async function getLoaders(format) {
    if (deps.loaders) return deps.loaders;
    const key = loaderKey(format);
    if (loaders[key]) return loaders;
    const module = deps.loaderModules?.[format] ??
      (await (deps.importLoaderModule || defaultImportLoaderModule)(format));
    const LoaderClass = module?.[modelLoaderName(format)];
    if (!LoaderClass) throw new Error(`${modelLoaderName(format)} was not found in the three addons.`);
    loaders[key] = new LoaderClass();
    return loaders;
  }

  function getRenderer(THREE) {
    if (renderer) return renderer;
    renderer = new THREE.WebGLRenderer({
      antialias: false,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio?.(1);
    renderer.setSize?.(width, height, false);
    return renderer;
  }

  async function renderOne(originalUrl, format) {
    if (disposed) return null;
    const THREE = await getThree();
    const formatLoaders = await getLoaders(format);
    if (disposed) return null;
    const loaded = await loadModel3d(originalUrl, format, formatLoaders);
    if (disposed) {
      disposeObject3d(extractModelRoot(loaded));
      return null;
    }
    const root = extractModelRoot(loaded);
    if (!root) throw new Error(`The ${modelLoaderName(format)} loader returned no scene.`);

    let scene = null;
    try {
      scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 1000);
      if (THREE.Color) scene.background = new THREE.Color(0x22262f);
      if (THREE.HemisphereLight) scene.add(new THREE.HemisphereLight(0xffffff, 0x334155, 1.1));
      if (THREE.DirectionalLight) {
        const key = new THREE.DirectionalLight(0xffffff, 2);
        key.position.set(5, 10, 7);
        scene.add(key);
        const fill = new THREE.DirectionalLight(0xdbeafe, 0.6);
        fill.position.set(-6, 3, -5);
        scene.add(fill);
      }
      scene.add(root);
      if (!frameModel(camera, null, root, THREE, { fit: true })) {
        throw new Error('The model contains no renderable geometry.');
      }
      const activeRenderer = getRenderer(THREE);
      activeRenderer.render(scene, camera);
      const canvas = activeRenderer.domElement;
      const dataUrl = deps.toDataURL ? deps.toDataURL(canvas) : canvas?.toDataURL?.('image/png');
      if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
        throw new Error('The 3D renderer could not produce a PNG thumbnail.');
      }
      return dataUrl;
    } finally {
      scene?.remove?.(root);
      disposeObject3d(root);
    }
  }

  function render(asset, originalUrl) {
    if (disposed) return Promise.resolve(null);
    const format = detectModelFormat(asset, originalUrl);
    if (!format || !originalUrl) return Promise.resolve(null);
    const result = queue.then(() => renderOne(originalUrl, format));
    queue = result.catch(() => {});
    return result;
  }

  function dispose() {
    disposed = true;
    if (!renderer) return;
    renderer.dispose?.();
    renderer.forceContextLoss?.();
    renderer = null;
  }

  return { render, dispose };
}

let sharedRenderer = null;
let sharedCache = null;

function defaultRenderer() {
  if (!sharedRenderer) sharedRenderer = createModelThumbnailRenderer();
  return sharedRenderer;
}

function defaultCache() {
  if (!sharedCache) sharedCache = createModelThumbnailCache();
  return sharedCache;
}

/** Return a cached thumbnail or render and cache it exactly once per key. */
export function requestModelThumbnail(asset, originalUrl, options = {}) {
  const key = modelThumbnailCacheKey(asset, originalUrl);
  if (!key) return Promise.resolve(null);
  const cache = options.cache || defaultCache();
  if (asset?.linked && (asset.available === false || asset.size_bytes > 32 * 1024 ** 2)) {
    return Promise.resolve().then(() => cache.get(key));
  }
  const renderer = options.renderer || defaultRenderer();
  return Promise.resolve().then(() => cache.getOrCreate(key, () => renderer.render(asset, originalUrl)));
}

export function modelOriginalUrl(asset, apiBase = '') {
  const resolved = resolveAssetUrl(asset?.original_url, apiBase);
  if (resolved) return resolved;
  if (!asset?.id) return '';
  return resolveAssetUrl(`/api/assets/${encodeURIComponent(asset.id)}/original`, apiBase);
}

/**
 * Mount thumbnail generation for model cards already rendered by preview.js.
 * The returned handle invalidates DOM updates when results are refreshed;
 * in-flight renders may still finish and populate the persistent cache.
 */
export function mountModelThumbnails(root, assets, options = {}) {
  if (!root?.querySelectorAll) return { dispose() {} };
  const elements = [...root.querySelectorAll('[data-model-thumbnail]')];
  if (!elements.length) return { dispose() {} };
  const cache = options.cache || defaultCache();
  const renderer = options.renderer || defaultRenderer();
  const originalUrlFor = options.originalUrlFor || ((asset) => modelOriginalUrl(asset, options.apiBase));
  const assetList = Array.isArray(assets) ? assets : [];
  let disposed = false;

  for (const element of elements) {
    const assetElement = element.closest?.('[data-asset-id]');
    const asset = assetList.find((item) => String(item.id) === String(assetElement?.dataset.assetId));
    const image = element.querySelector('[data-model-thumbnail-image]');
    const placeholder = element.querySelector('[data-model-thumbnail-placeholder]');
    const status = element.querySelector('[data-model-thumbnail-status]');
    if (!image) continue;

    const showImage = () => {
      if (disposed) return;
      image.hidden = false;
      if (placeholder) placeholder.hidden = true;
      if (status) status.hidden = true;
    };
    const showFallback = () => {
      if (disposed) return;
      image.hidden = true;
      if (placeholder) placeholder.hidden = false;
      if (status) {
        status.textContent = '3D preview unavailable';
        status.hidden = false;
      }
    };
    // Offline content IDs can still hit the local thumbnail cache.
    const originalUrl = asset?.linked ? modelOriginalUrl(asset, options.apiBase) : asset ? originalUrlFor(asset) : '';
    if (!originalUrl || !detectModelFormat(asset, originalUrl)) {
      showFallback();
      continue;
    }
    image.addEventListener('load', showImage, { once: true });
    image.addEventListener('error', () => {
      showFallback();
      cache.delete?.(modelThumbnailCacheKey(asset, originalUrl)).catch(() => {});
    }, { once: true });

    requestModelThumbnail(asset, originalUrl, { cache, renderer })
      .then((dataUrl) => {
        if (disposed) return;
        if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
          showFallback();
          return;
        }
        image.src = dataUrl;
        // Some test DOMs and cached data URLs complete synchronously.
        if (image.complete && image.naturalWidth) showImage();
      })
      .catch(showFallback);
  }

  return { dispose() { disposed = true; } };
}
