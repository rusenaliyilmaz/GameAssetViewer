// Runtime Three.js viewer for the asset detail dialog.
//
// Three.js is loaded lazily with dynamic `import()` (resolved through
// the import map in index.html to the local `three` package, so no
// CDN and no file:// dependency) and only when a user opens a 3D
// asset. Result-card thumbnails use model-thumbnails.js instead. All browser /
// Three.js access goes through injectable `deps`, so the loading,
// framing, animation and disposal logic is unit-testable in Node
// with fake THREE objects -- no real WebGL is needed for tests.

import { detectModelFormat, modelLoaderName, MODEL_FORMAT_LABELS } from './model3d.js';

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap',
  'aoMap', 'alphaMap', 'bumpMap', 'displacementMap', 'envMap',
];

export function extractModelRoot(loaded) {
  if (!loaded) return null;
  if (loaded.scene) return loaded.scene; // GLTFLoader result
  if (typeof loaded.traverse === 'function' || loaded.isObject3D || Array.isArray(loaded.children)) {
    return loaded; // FBXLoader / OBJLoader return the root object itself
  }
  if (loaded.root) return loaded.root;
  if (loaded.object) return loaded.object;
  return null;
}

export function extractAnimations(loaded) {
  if (Array.isArray(loaded?.animations)) return loaded.animations;
  if (Array.isArray(loaded?.animationClips)) return loaded.animationClips;
  return [];
}

/** Create an AnimationMixer and play every clip, or null when none. */
export function setupAnimationMixer(root, animations, THREE) {
  if (!root || !Array.isArray(animations) || animations.length === 0) return null;
  if (!THREE?.AnimationMixer) return null;
  const mixer = new THREE.AnimationMixer(root);
  for (const clip of animations) {
    try {
      const action = mixer.clipAction?.(clip);
      action?.play?.();
    } catch {
      // A single bad clip must not lose the model itself.
    }
  }
  return mixer;
}

/** Frame the model's bounding box: camera + controls target on its centre. */
export function frameModel(camera, controls, object, THREE, { fit = false } = {}) {
  if (!camera || !object || !THREE?.Box3 || !THREE?.Vector3) return null;
  const box = new THREE.Box3();
  box.setFromObject?.(object);
  if (box.isEmpty?.()) return null;
  const center = new THREE.Vector3();
  box.getCenter?.(center);
  const size = new THREE.Vector3();
  box.getSize?.(size);
  const maxDim = Math.max(size.x || 0, size.y || 0, size.z || 0, 1);
  let distance = maxDim * 1.8;
  if (fit) {
    const radius = Math.hypot(size.x, size.y, size.z) / 2;
    if (!Number.isFinite(radius) || radius <= 0) return null;
    const halfFov = camera.fov * Math.PI / 360;
    const limitingFov = Math.min(halfFov, Math.atan(Math.tan(halfFov) * camera.aspect));
    distance = 1.12 * radius / Math.sin(limitingFov);
    camera.near = distance - radius;
    camera.far = distance + radius * 1.1;
    camera.updateProjectionMatrix?.();
  }
  const direction = new THREE.Vector3(1, 0.65, 1);
  direction.normalize?.();
  direction.multiplyScalar?.(distance);
  direction.add?.(center);
  camera.position?.copy?.(direction);
  camera.lookAt?.(center);
  if (controls) {
    controls.target?.copy?.(center);
    controls.update?.();
  }
  return { center, size, distance };
}

function disposeMaterial(material) {
  if (!material) return;
  for (const slot of TEXTURE_SLOTS) {
    const texture = material[slot];
    if (texture && typeof texture.dispose === 'function') texture.dispose();
  }
  if (typeof material.dispose === 'function') material.dispose();
}

function disposeNodeResources(node) {
  if (node.geometry && typeof node.geometry.dispose === 'function') node.geometry.dispose();
  if (Array.isArray(node.material)) node.material.forEach(disposeMaterial);
  else disposeMaterial(node.material);
}

/** Dispose geometries, materials and textures under `root` (idempotent per node). */
export function disposeObject3d(root) {
  if (!root) return;
  const visited = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object' || visited.has(node)) return;
    visited.add(node);
    disposeNodeResources(node);
  };
  if (typeof root.traverse === 'function') {
    root.traverse(visit);
    return;
  }
  const walk = (node) => {
    visit(node);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
}

async function invokeLoader(loader, url) {
  if (typeof loader === 'function') return loader(url);
  if (loader && typeof loader.loadAsync === 'function') return loader.loadAsync(url);
  if (loader && typeof loader.load === 'function') {
    return new Promise((resolve, reject) => {
      loader.load(url, resolve, undefined, reject);
    });
  }
  throw new Error('Loader is not callable and has no loadAsync()/load() method.');
}

/**
 * Load a model with the injected loader for its format. `loaders`
 * maps format keys (glb/gltf/fbx/obj) -- or loader class names
 * (GLTFLoader/FBXLoader/OBJLoader) -- to a function, a loader
 * instance with loadAsync(), or a Three loader with load().
 */
export async function loadModel3d(url, format, loaders = {}) {
  const loaderName = modelLoaderName(format);
  if (!loaderName) throw new Error(`Unsupported 3D format: ${String(format || '(unknown)')}.`);
  const key = format === 'fbx' ? 'fbx' : format === 'obj' ? 'obj' : 'gltf';
  const loader = loaders[key] || loaders[format] || loaders[loaderName];
  if (!loader) {
    throw new Error(`No ${loaderName} available for ${format} models. Is the three package installed?`);
  }
  const loaded = await invokeLoader(loader, url);
  if (!loaded) throw new Error(`The ${loaderName} returned no model for ${url}.`);
  return loaded;
}

async function defaultImportThree() {
  return import('three');
}

async function defaultImportLoaderModule(format) {
  if (format === 'fbx') return import('three/addons/loaders/FBXLoader.js');
  if (format === 'obj') return import('three/addons/loaders/OBJLoader.js');
  return import('three/addons/loaders/GLTFLoader.js');
}

async function defaultImportControlsModule() {
  return import('three/addons/controls/OrbitControls.js');
}

function showViewerError(container, statusEl, errorEl, host, message) {
  if (statusEl) statusEl.textContent = '';
  if (errorEl) {
    errorEl.hidden = false;
    errorEl.textContent = message;
  }
  if (host) host.dataset.modelError = 'true';
}

/**
 * Mount the viewer into a container produced by
 * modelViewerHtml() in preview.js. Returns synchronously with a
 * `{ dispose(), resize(), ready }` handle; `ready` settles when the
 * model is loaded (or the fallback error is shown). Disposing
 * before load completes prevents the model from being added.
 *
 * deps (all optional, for tests): THREE, loaders, loaderModules,
 * OrbitControls, importThree(), importLoaderModule(format),
 * importControls(), requestAnimationFrame, cancelAnimationFrame,
 * ResizeObserver, window, now().
 */
export function mountModelViewer(container, asset, originalUrl, deps = {}) {
  if (!container || typeof container !== 'object') {
    return { dispose() {}, resize() {}, ready: Promise.resolve(null) };
  }
  const host = container.querySelector?.('[data-model-canvas]') || container;
  const statusEl = container.querySelector?.('[data-model-status]') || null;
  const errorEl =
    container.querySelector?.('[data-model-error]') ||
    container.querySelector?.('[data-preview-note]') ||
    null;
  const browserWindow = deps.window ?? (typeof globalThis !== 'undefined' ? globalThis.window : undefined);
  const requestAnimationFrameFn = deps.requestAnimationFrame ?? globalThis.requestAnimationFrame;
  const cancelAnimationFrameFn = deps.cancelAnimationFrame ?? globalThis.cancelAnimationFrame;
  const ResizeObserverCtor = deps.ResizeObserver ?? globalThis.ResizeObserver;
  const nowFn = deps.now ?? (() => (typeof globalThis !== 'undefined' && globalThis.performance?.now
    ? globalThis.performance.now()
    : Date.now()));

  let disposed = false;
  let rafId = null;
  let observer = null;
  let windowResizeHandler = null;
  let renderer = null;
  let camera = null;
  let controls = null;
  let scene = null;
  let mixer = null;
  let rootObject = null;

  function resize() {
    if (!renderer || !camera || !host) return;
    const width = host.clientWidth || 640;
    const height = host.clientHeight || 400;
    if (typeof camera.aspect === 'number') camera.aspect = width / height;
    camera.updateProjectionMatrix?.();
    renderer.setSize?.(width, height);
    const dpr = Math.min(browserWindow?.devicePixelRatio || 1, 2);
    renderer.setPixelRatio?.(dpr);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (rafId !== null && typeof cancelAnimationFrameFn === 'function') {
      cancelAnimationFrameFn(rafId);
      rafId = null;
    }
    if (observer) {
      observer.disconnect?.();
      observer = null;
    }
    if (windowResizeHandler && browserWindow?.removeEventListener) {
      browserWindow.removeEventListener('resize', windowResizeHandler);
      windowResizeHandler = null;
    }
    controls?.dispose?.();
    controls = null;
    if (rootObject) {
      disposeObject3d(rootObject);
      rootObject = null;
    }
    if (renderer) {
      renderer.dispose?.();
      renderer.forceContextLoss?.();
      const canvas = renderer.domElement;
      if (canvas) {
        if (typeof canvas.remove === 'function') canvas.remove();
        else if (canvas.parentNode?.removeChild) canvas.parentNode.removeChild(canvas);
      }
      renderer = null;
    }
    mixer = null;
    scene = null;
    camera = null;
  }

  async function init() {
    const format = detectModelFormat(asset, originalUrl);
    if (!originalUrl) {
      showViewerError(container, statusEl, errorEl, host,
        'No original file URL is available for this asset, so a 3D preview cannot be loaded. Use “Open original” if a file is attached.');
      return null;
    }
    if (!format) {
      showViewerError(container, statusEl, errorEl, host,
        'The file format of this asset is not a supported 3D format (GLB, glTF, FBX or OBJ). Use “Open original” to inspect it in its native tool.');
      return null;
    }
    if (statusEl) statusEl.textContent = `Loading ${MODEL_FORMAT_LABELS[format]} preview…`;

    try {
      const THREE = deps.THREE ?? (await (deps.importThree ?? defaultImportThree)());
      if (disposed) return null;

      let loaders = deps.loaders;
      if (!loaders) {
        const loaderModule = deps.loaderModules?.[format] ??
          (await (deps.importLoaderModule ?? defaultImportLoaderModule)(format));
        const LoaderClass = loaderModule?.[modelLoaderName(format)];
        if (!LoaderClass) throw new Error(`${modelLoaderName(format)} was not found in the three addons.`);
        const instance = new LoaderClass();
        loaders = { [format === 'glb' ? 'gltf' : format]: instance };
      }
      if (disposed) return null;

      let OrbitControlsClass = deps.OrbitControls ?? null;
      if (!OrbitControlsClass && !deps.loaders) {
        try {
          const controlsModule = await (deps.importControls ?? defaultImportControlsModule)();
          OrbitControlsClass = controlsModule?.OrbitControls ?? null;
        } catch {
          OrbitControlsClass = null; // Viewer still renders, just without orbiting.
        }
      }
      if (disposed) return null;

      const width = host.clientWidth || 640;
      const height = host.clientHeight || 400;
      scene = new THREE.Scene();
      if (THREE.Color) scene.background = new THREE.Color(0x22262f);
      camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 1000);
      camera.position.set(3, 2, 4);
      renderer = new THREE.WebGLRenderer({ antialias: true });
      renderer.setPixelRatio?.(Math.min(browserWindow?.devicePixelRatio || 1, 2));
      renderer.setSize?.(width, height);
      if (renderer.domElement && typeof host.appendChild === 'function') {
        host.appendChild(renderer.domElement);
      }
      if (THREE.HemisphereLight) scene.add(new THREE.HemisphereLight(0xffffff, 0x334155, 1.1));
      if (THREE.DirectionalLight) {
        const key = new THREE.DirectionalLight(0xffffff, 2);
        key.position.set(5, 10, 7);
        scene.add(key);
        const fill = new THREE.DirectionalLight(0xdbeafe, 0.6);
        fill.position.set(-6, 3, -5);
        scene.add(fill);
      }
      if (THREE.GridHelper) scene.add(new THREE.GridHelper(10, 10, 0x4b5563, 0x374151));
      if (OrbitControlsClass) {
        controls = new OrbitControlsClass(camera, renderer.domElement);
        controls.enableDamping = true;
        controls.dampingFactor = 0.08;
      }

      const loaded = await loadModel3d(originalUrl, format, loaders);
      if (disposed) {
        disposeObject3d(extractModelRoot(loaded));
        return null;
      }
      rootObject = extractModelRoot(loaded);
      if (!rootObject) throw new Error(`The ${modelLoaderName(format)} returned no scene for this file.`);
      scene.add(rootObject);
      mixer = setupAnimationMixer(rootObject, extractAnimations(loaded), THREE);
      frameModel(camera, controls, rootObject, THREE);
      if (statusEl) statusEl.hidden = true;
      if (host) host.dataset.modelReady = 'true';

      if (typeof ResizeObserverCtor === 'function') {
        observer = new ResizeObserverCtor(() => resize());
        observer.observe?.(host);
      } else if (browserWindow?.addEventListener) {
        windowResizeHandler = () => resize();
        browserWindow.addEventListener('resize', windowResizeHandler);
      }

      let last = nowFn();
      const loop = () => {
        if (disposed || !renderer || !scene || !camera) return;
        const now = nowFn();
        const delta = Math.min(Math.max((now - last) / 1000, 0), 0.1);
        last = now;
        mixer?.update?.(delta);
        controls?.update?.();
        renderer.render(scene, camera);
        if (!disposed && typeof requestAnimationFrameFn === 'function') {
          rafId = requestAnimationFrameFn(loop);
        }
      };
      loop();
      return { format, mixer, renderer, controls, scene, camera };
    } catch (error) {
      if (!disposed) {
        showViewerError(container, statusEl, errorEl, host,
          `3D preview could not be loaded (${MODEL_FORMAT_LABELS[format]}): ${error?.message || 'unknown error'}. ` +
          'The file may reference external resources or be corrupt. Use “Open original” to inspect it in its native tool.');
        dispose();
      }
      return null;
    }
  }

  const ready = init();
  return { dispose, resize, ready };
}
