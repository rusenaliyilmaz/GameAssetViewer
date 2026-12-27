import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createModelThumbnailRenderer, mountModelThumbnails, requestModelThumbnail,
} from '../src/model-thumbnails.js';
import { cardHtml, modelThumbnailHtml, thumbHtml } from '../src/preview.js';

const PNG_A = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const PNG_B = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/5ncLrgAAAABJRU5ErkJggg==';

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  normalize() { const length = Math.hypot(this.x, this.y, this.z) || 1; return this.multiplyScalar(1 / length); }
  multiplyScalar(value) { this.x *= value; this.y *= value; this.z *= value; return this; }
  add(vector) { this.x += vector.x; this.y += vector.y; this.z += vector.z; return this; }
  copy(vector) { return this.set(vector.x, vector.y, vector.z); }
}

function fakeThree(renderers) {
  class Box3 {
    setFromObject() { return this; }
    isEmpty() { return false; }
    getCenter(target) { return target.set(0, 0, 0); }
    getSize(target) { return target.set(2, 2, 2); }
  }
  class Scene {
    constructor() { this.children = []; }
    add(object) { this.children.push(object); return this; }
    remove(object) { this.children = this.children.filter((child) => child !== object); }
  }
  class PerspectiveCamera {
    constructor(fov, aspect) { this.fov = fov; this.aspect = aspect; this.position = new Vector3(); }
    lookAt() {}
  }
  class WebGLRenderer {
    constructor() {
      this.renderCalls = 0;
      this.domElement = { toDataURL: () => PNG_A };
      renderers.push(this);
    }
    setPixelRatio() {}
    setSize() {}
    render() { this.renderCalls += 1; }
    dispose() { this.disposed = true; }
    forceContextLoss() { this.contextLost = true; }
  }
  class Light { constructor() { this.position = new Vector3(); } }
  return {
    Box3, Scene, PerspectiveCamera, WebGLRenderer,
    Vector3,
    Color: class {}, HemisphereLight: Light, DirectionalLight: Light,
  };
}

function modelRoot(name) {
  const root = {
    name,
    children: [],
    disposed: false,
    traverse(callback) { callback(this); },
    geometry: { dispose() { root.disposed = true; } },
  };
  return root;
}

const glbAsset = { id: 'model-1', name: 'Rock', type: 'model_3d', meta: { format: 'glb' } };

test('shared renderer is sequential, reuses one context, and disposes loaded models', async () => {
  const renderers = [];
  const roots = [];
  let active = 0;
  let maximumActive = 0;
  const load = async (url) => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const root = modelRoot(url);
    roots.push(root);
    active -= 1;
    return { scene: root };
  };
  const renderer = createModelThumbnailRenderer({
    THREE: fakeThree(renderers),
    loaders: { gltf: load, fbx: load, obj: load },
  });
  const first = renderer.render(glbAsset, '/models/rock.glb');
  const second = renderer.render({ ...glbAsset, id: 'model-2', meta: { format: 'obj' } }, '/models/rock.obj');
  const third = renderer.render({ ...glbAsset, id: 'model-3', meta: { format: 'fbx' } }, '/models/rock.fbx');
  const images = await Promise.all([first, second, third]);
  assert.equal(images.length, 3);
  assert.ok(images.every((image) => image.startsWith('data:image/png')));
  assert.equal(renderers.length, 1);
  assert.equal(renderers[0].renderCalls, 3);
  assert.equal(maximumActive, 1);
  assert.ok(roots.every((root) => root.disposed));
  renderer.dispose();
  assert.equal(renderers[0].disposed, true);
  assert.equal(renderers[0].contextLost, true);
});

test('an empty model falls back without rendering a blank image', async () => {
  const renderers = [];
  const THREE = fakeThree(renderers);
  THREE.Box3.prototype.isEmpty = () => true;
  const root = modelRoot('empty');
  const renderer = createModelThumbnailRenderer({ THREE, loaders: { obj: async () => root } });
  await assert.rejects(renderer.render({ meta: { format: 'obj' } }, '/empty.obj'), /no renderable geometry/);
  assert.equal(renderers.length, 0);
  assert.equal(root.disposed, true);
});

test('requestModelThumbnail delegates cache keys and renderer work', async () => {
  const keys = [];
  let renders = 0;
  const cache = { getOrCreate(key, factory) { keys.push(key); return factory(); } };
  const renderer = { async render() { renders += 1; return PNG_A; } };
  const image = await requestModelThumbnail(glbAsset, '/models/rock.glb', { cache, renderer });
  assert.equal(image, PNG_A);
  assert.equal(keys.length, 1);
  assert.match(keys[0], /model-1|rock/i);
  assert.equal(renders, 1);
});

function fakeCard() {
  const assetElement = { dataset: { assetId: 'model-1' } };
  const image = {
    hidden: true, complete: false, naturalWidth: 0, src: '', listeners: {},
    addEventListener(type, callback) { this.listeners[type] = callback; },
  };
  const placeholder = { hidden: false };
  const status = { hidden: false, textContent: 'Rendering 3D preview…' };
  const element = {
    closest: () => assetElement,
    querySelector(selector) {
      return {
        '[data-model-thumbnail-image]': image,
        '[data-model-thumbnail-placeholder]': placeholder,
        '[data-model-thumbnail-status]': status,
      }[selector] || null;
    },
  };
  return {
    element, image, placeholder, status,
    root: { querySelectorAll: () => [element] },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('card mount displays a cached thumbnail without invoking the renderer', async () => {
  const card = fakeCard();
  let renders = 0;
  const cache = { getOrCreate: async (key, factory) => PNG_A };
  const renderer = { render: async () => { renders += 1; return PNG_B; } };
  mountModelThumbnails(card.root, [glbAsset], {
    cache, renderer, originalUrlFor: () => '/models/rock.glb',
  });
  await tick();
  assert.equal(card.image.src, PNG_A);
  assert.equal(renders, 0);
  card.image.complete = true;
  card.image.naturalWidth = 256;
  card.image.listeners.load();
  assert.equal(card.image.hidden, false);
  assert.equal(card.placeholder.hidden, true);
  assert.equal(card.status.hidden, true);
});

test('card mount preserves the placeholder when thumbnail generation fails', async () => {
  const card = fakeCard();
  const cache = { getOrCreate: async () => { throw new Error('WebGL unavailable'); } };
  mountModelThumbnails(card.root, [glbAsset], {
    cache, renderer: { render: async () => null }, originalUrlFor: () => '/models/rock.glb',
  });
  await tick();
  assert.equal(card.image.hidden, true);
  assert.equal(card.placeholder.hidden, false);
  assert.equal(card.status.textContent, '3D preview unavailable');
});

test('card mount clears loading when the original URL is absent', () => {
  const card = fakeCard();
  mountModelThumbnails(card.root, [glbAsset], { originalUrlFor: () => '' });
  assert.equal(card.image.hidden, true);
  assert.equal(card.placeholder.hidden, false);
  assert.equal(card.status.textContent, '3D preview unavailable');
});

test('model cards emit a thumbnail slot but non-3D previews keep their existing media', () => {
  const asset = {
    ...glbAsset,
    original_url: '/models/rock.glb',
    preview_url: '/api/assets/model-1/preview',
    preview_content_type: 'image/svg+xml',
  };
  const html = thumbHtml(asset);
  assert.match(html, /data-model-thumbnail/);
  assert.match(html, /data-model-thumbnail-image/);
  assert.doesNotMatch(html, /data-model-viewer/);
  const imageAsset = { ...asset, preview_content_type: 'image/png' };
  assert.doesNotMatch(thumbHtml(imageAsset), /data-model-thumbnail/);
  assert.match(thumbHtml(imageAsset), /<img/);
  assert.match(modelThumbnailHtml(asset), /Rendering 3D preview/);
});

test('card thumbnails support GLB, glTF, FBX and OBJ formats', () => {
  for (const format of ['glb', 'gltf', 'fbx', 'obj']) {
    const html = modelThumbnailHtml({ ...glbAsset, meta: { format } }, '');
    assert.match(html, new RegExp(`data-model-format="${format}"`));
    assert.match(html, /data-model-thumbnail-image/);
  }
});

test('cards can suppress model thumbnail slots for non-servable demo URLs', () => {
  const asset = {
    ...glbAsset,
    original_url: '/api/assets/demo-model/original',
    preview_url: '',
  };
  const html = cardHtml(asset, '', { allowModelThumbnails: false });
  assert.doesNotMatch(html, /data-model-thumbnail/);
  assert.match(html, /placeholder-preview/);
});
