import test from 'node:test';
import assert from 'node:assert/strict';
import {
  disposeObject3d, extractAnimations, extractModelRoot, frameModel, loadModel3d,
  mountModelViewer, setupAnimationMixer,
} from '../src/viewer3d.js';

// Minimal fake DOM: only the surface viewer3d.js uses.
class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.hidden = false;
    this.textContent = '';
    this.clientWidth = 800;
    this.clientHeight = 500;
    this.parentNode = null;
  }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }
  }
  querySelector(selector) {
    const rawKey = selector.match(/^\[([\w-]+)\]$/)?.[1];
    // Attribute selector [data-model-canvas] maps to dataset['model-canvas'] here.
    const key = rawKey?.startsWith('data-') ? rawKey.slice(5) : rawKey;
    if (!key) return null;
    const queue = [...this.children];
    while (queue.length) {
      const el = queue.shift();
      if (el.dataset && key in el.dataset) return el;
      queue.push(...el.children);
    }
    return null;
  }
}

function makeViewerDom() {
  const container = new FakeElement();
  const host = new FakeElement();
  host.dataset['model-canvas'] = '';
  const status = new FakeElement('p');
  status.dataset['model-status'] = '';
  status.textContent = 'Loading…';
  const error = new FakeElement('p');
  error.dataset['model-error'] = '';
  error.hidden = true;
  container.appendChild(host);
  container.appendChild(status);
  container.appendChild(error);
  return { container, host, status, error };
}

class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  normalize() { const len = Math.hypot(this.x, this.y, this.z) || 1; return this.multiplyScalar(1 / len); }
  multiplyScalar(s) { this.x *= s; this.y *= s; this.z *= s; return this; }
  add(v) { this.x += v.x; this.y += v.y; this.z += v.z; return this; }
  copy(v) { return this.set(v.x, v.y, v.z); }
}

function makeFakeTHREE() {
  const renderers = [];
  const scenes = [];
  const mixers = [];
  class Box3 {
    setFromObject() { return this; }
    isEmpty() { return false; }
    getCenter(target) { target.set(1, 2, 3); return target; }
    getSize(target) { target.set(2, 2, 2); return target; }
  }
  class Scene { constructor() { scenes.push(this); this.added = []; } add(obj) { this.added.push(obj); return this; } }
  class PerspectiveCamera {
    constructor(fov, aspect) { this.fov = fov; this.aspect = aspect; this.position = new Vector3(0, 0, 0); }
    lookAt() {} updateProjectionMatrix() {}
  }
  class WebGLRenderer {
    constructor(options) {
      renderers.push(this);
      this.options = options;
      this.domElement = new FakeElement('canvas');
      this.setSizeCalls = [];
      this.renderCalls = 0;
      this.disposed = false;
      this.contextLost = false;
    }
    setSize(w, h) { this.setSizeCalls.push([w, h]); }
    setPixelRatio() {}
    render() { this.renderCalls += 1; }
    dispose() { this.disposed = true; }
    forceContextLoss() { this.contextLost = true; }
  }
  class Light { constructor() { this.position = new Vector3(); } }
  class AnimationMixer {
    constructor(root) { mixers.push(this); this.root = root; this.actions = []; this.updates = 0; }
    clipAction(clip) {
      const action = { clip, played: false, play() { this.played = true; } };
      this.actions.push(action);
      return action;
    }
    update() { this.updates += 1; }
  }
  const THREE = {
    Vector3, Box3, Scene, PerspectiveCamera, WebGLRenderer,
    HemisphereLight: Light, DirectionalLight: Light, GridHelper: class {},
    Color: class { constructor(value) { this.value = value; } },
    AnimationMixer,
  };
  return { THREE, renderers, scenes, mixers };
}

function makeModelRoot() {
  const child = {
    geometry: { disposed: false, dispose() { this.disposed = true; } },
    material: {
      map: { disposed: false, dispose() { this.disposed = true; } },
      disposed: false, dispose() { this.disposed = true; },
    },
  };
  const root = { children: [child] };
  root.traverse = (cb) => { cb(root); cb(child); };
  return { root, child };
}

class FakeOrbitControls {
  constructor(camera, dom) { FakeOrbitControls.instances.push(this); this.camera = camera; this.dom = dom; this.target = new Vector3(); this.disposed = false; }
  update() {}
  dispose() { this.disposed = true; }
}
FakeOrbitControls.instances = [];

function makeDeps({ THREE, loaders, renderers }) {
  const cancelled = [];
  let rafId = 0;
  return {
    THREE, loaders,
    OrbitControls: FakeOrbitControls,
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.observed = null; this.disconnected = false; }
      observe(el) { this.observed = el; }
      disconnect() { this.disconnected = true; }
    },
    requestAnimationFrame: () => { rafId += 1; return rafId; },
    cancelAnimationFrame: (id) => cancelled.push(id),
    now: () => 1000,
    _cancelled: cancelled,
  };
}

const glbAsset = {
  id: 'm-1', name: 'Knight', type: 'model_3d', meta: { format: 'glb' },
  preview_url: '/api/assets/m-1/preview', original_url: '/api/assets/m-1/original',
};

test('extractModelRoot / extractAnimations handle GLTF, FBX and OBJ result shapes', () => {
  const scene = { marker: 'scene' };
  assert.equal(extractModelRoot({ scene, animations: [] }), scene);
  const group = { children: [], traverse() {} };
  assert.equal(extractModelRoot(group), group);
  assert.equal(extractModelRoot(null), null);
  assert.deepEqual(extractAnimations({ animations: ['a'] }), ['a']);
  assert.deepEqual(extractAnimations({ animationClips: ['b'] }), ['b']);
  assert.deepEqual(extractAnimations({}), []);
});

test('setupAnimationMixer plays every clip and returns null without clips or AnimationMixer', () => {
  const { THREE, mixers } = makeFakeTHREE();
  const root = {};
  const mixer = setupAnimationMixer(root, [{ name: 'idle' }, { name: 'walk' }], THREE);
  assert.equal(mixer, mixers[0]);
  assert.equal(mixer.root, root);
  assert.equal(mixer.actions.length, 2);
  assert.ok(mixer.actions.every((a) => a.played));
  assert.equal(setupAnimationMixer(root, [], THREE), null);
  assert.equal(setupAnimationMixer(root, [{ name: 'idle' }], {}), null);
});

test('frameModel centres the camera and controls target on the bounding box', () => {
  const { THREE } = makeFakeTHREE();
  const camera = new THREE.PerspectiveCamera(45, 1);
  const controls = { target: new THREE.Vector3(), updates: 0, update() { this.updates += 1; } };
  const result = frameModel(camera, controls, {}, THREE);
  assert.equal(result.center.x, 1);
  assert.equal(result.center.y, 2);
  assert.equal(result.center.z, 3);
  assert.equal(result.distance, 3.6); // maxDim 2 * 1.8
  assert.ok(camera.position.x > 1 && camera.position.y > 2 && camera.position.z > 3);
  assert.equal(controls.target.x, 1);
  assert.equal(controls.updates, 1);
  assert.equal(frameModel(camera, controls, {}, {}), null);
});

test('disposeObject3d disposes geometry, materials and textures, walking children without traverse', () => {
  const material = {
    map: { disposed: false, dispose() { this.disposed = true; } },
    disposed: false, dispose() { this.disposed = true; },
  };
  const root = {
    geometry: { disposed: false, dispose() { this.disposed = true; } },
    material: [material],
    children: [{ geometry: { disposed: false, dispose() { this.disposed = true; } }, material: null, children: [] }],
  };
  disposeObject3d(root);
  assert.equal(root.geometry.disposed, true);
  assert.equal(material.disposed, true);
  assert.equal(material.map.disposed, true);
  assert.equal(root.children[0].geometry.disposed, true);
  disposeObject3d(null); // no-op
});

test('loadModel3d dispatches by format to function, loadAsync and load() loaders', async () => {
  assert.deepEqual(await loadModel3d('/a.glb', 'glb', { gltf: async (url) => ({ url }) }), { url: '/a.glb' });
  assert.deepEqual(await loadModel3d('/a.fbx', 'fbx', { fbx: { loadAsync: async () => 'fbx-result' } }), 'fbx-result');
  assert.deepEqual(await loadModel3d('/a.obj', 'obj', {
    OBJLoader: { load(url, onLoad) { onLoad({ url }); } },
  }), { url: '/a.obj' });
  await assert.rejects(() => loadModel3d('/a.png', 'png', {}), /Unsupported 3D format/);
  await assert.rejects(() => loadModel3d('/a.fbx', 'fbx', {}), /No FBXLoader/);
  await assert.rejects(() => loadModel3d('/a.obj', 'obj', { obj: async () => null }), /no model/);
});

test('mountModelViewer loads, frames, animates, resizes and fully disposes', async () => {
  const { THREE, renderers, scenes, mixers } = makeFakeTHREE();
  FakeOrbitControls.instances = [];
  const { root, child } = makeModelRoot();
  const seenUrls = [];
  const deps = makeDeps({
    THREE,
    loaders: { gltf: async (url) => { seenUrls.push(url); return { scene: root, animations: [{ name: 'idle' }] }; } },
  });
  const { container, host, status, error } = makeViewerDom();
  const handle = mountModelViewer(container, glbAsset, 'https://example.test/knight.glb', deps);
  const result = await handle.ready;
  assert.equal(result.format, 'glb');
  assert.deepEqual(seenUrls, ['https://example.test/knight.glb']);
  assert.equal(renderers.length, 1);
  assert.equal(renderers[0].domElement.parentNode, host);
  assert.deepEqual(renderers[0].setSizeCalls[0], [800, 500]);
  assert.ok(renderers[0].renderCalls >= 1);
  assert.ok(scenes[0].added.includes(root));
  assert.equal(mixers.length, 1);
  assert.equal(mixers[0].actions[0].played, true);
  assert.equal(status.hidden, true);
  assert.equal(host.dataset.modelReady, 'true');
  assert.equal(error.hidden, true);
  assert.equal(FakeOrbitControls.instances[0].target.x, 1);

  host.clientWidth = 400;
  host.clientHeight = 300;
  handle.resize();
  assert.deepEqual(renderers[0].setSizeCalls.at(-1), [400, 300]);

  handle.dispose();
  assert.equal(renderers[0].disposed, true);
  assert.equal(renderers[0].contextLost, true);
  assert.equal(FakeOrbitControls.instances[0].disposed, true);
  assert.equal(child.geometry.disposed, true);
  assert.equal(child.material.disposed, true);
  assert.equal(renderers[0].domElement.parentNode, null);
  assert.ok(deps._cancelled.length >= 1);
  handle.dispose(); // idempotent
});

test('mountModelViewer shows a useful error fallback when the loader fails', async () => {
  const { THREE, renderers } = makeFakeTHREE();
  const deps = makeDeps({
    THREE,
    loaders: { gltf: async () => { throw new Error('corrupt chunk'); } },
  });
  const { container, status, error } = makeViewerDom();
  const handle = mountModelViewer(container, glbAsset, 'https://example.test/knight.glb', deps);
  assert.equal(await handle.ready, null);
  assert.equal(status.textContent, '');
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /3D preview could not be loaded/);
  assert.match(error.textContent, /corrupt chunk/);
  assert.match(error.textContent, /Open original/);
  assert.equal(renderers[0].disposed, true);
  assert.equal(renderers[0].contextLost, true);
  assert.equal(renderers[0].domElement.parentNode, null);
});

test('mountModelViewer disposes a model that arrives after disposal', async () => {
  const { THREE, renderers } = makeFakeTHREE();
  const { root, child } = makeModelRoot();
  let resolveLoad;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const deps = makeDeps({
    THREE,
    loaders: {
      gltf: () => {
        markStarted();
        return new Promise((resolve) => { resolveLoad = resolve; });
      },
    },
  });
  const { container } = makeViewerDom();
  const handle = mountModelViewer(container, glbAsset, 'https://example.test/knight.glb', deps);
  await started;
  handle.dispose();
  resolveLoad({ scene: root });
  assert.equal(await handle.ready, null);
  assert.equal(child.geometry.disposed, true);
  assert.equal(child.material.disposed, true);
  assert.equal(renderers[0].disposed, true);
  assert.equal(renderers[0].contextLost, true);
});

test('mountModelViewer explains a missing original URL instead of throwing', async () => {
  const { container, error } = makeViewerDom();
  const handle = mountModelViewer(container, glbAsset, '', { THREE: makeFakeTHREE().THREE });
  assert.equal(await handle.ready, null);
  assert.equal(error.hidden, false);
  assert.match(error.textContent, /No original file URL/);
});
