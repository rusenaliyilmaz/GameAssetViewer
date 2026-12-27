import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const arrayBuffer = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
const meshCount = (root) => { let count = 0; root.traverse((object) => { if (object.isMesh) count += 1; }); return count; };

test('GLB fixture parses into a mesh with GLTFLoader', async () => {
  const bytes = Buffer.from(fixture('triangle.glb.b64').toString('utf8').trim(), 'base64');
  const gltf = await new Promise((resolve, reject) => new GLTFLoader().parse(arrayBuffer(bytes), '', resolve, reject));
  assert.equal(meshCount(gltf.scene), 1);
});

test('FBX fixture parses into a mesh with FBXLoader', () => {
  const model = new FBXLoader().parse(arrayBuffer(fixture('triangle.fbx')), '');
  assert.equal(meshCount(model), 1);
});

test('OBJ fixture parses into a mesh with OBJLoader', () => {
  const model = new OBJLoader().parse(fixture('cube.obj').toString('utf8'));
  assert.equal(meshCount(model), 1);
});

test('binary FBX fixture parses into a mesh with FBXLoader', () => {
  const bytes = Buffer.from(fixture('triangle-binary.fbx.b64').toString('utf8').trim(), 'base64');
  const model = new FBXLoader().parse(arrayBuffer(bytes), '');
  assert.equal(meshCount(model), 1);
});
