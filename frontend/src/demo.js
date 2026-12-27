// Offline demo catalogue: one asset per contract type plus a few extras,
// so the UI can be exercised end-to-end without a backend (?demo=1).
// Image previews are generated SVG data URIs; audio previews are short
// generated WAV data URIs. Video is intentionally not faked here: the
// video branch is covered by unit tests and activates when a backend
// returns a video/* preview or a .mp4/.webm preview_url.

import { ASSET_TYPES } from './assets.js';
import { semanticDemoMatches } from './demo-search.js';

function svgDataUri(svg) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function imagePreview({ title, gradient, shape }) {
  return svgDataUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400">` +
      `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
      `<stop offset="0" stop-color="${gradient[0]}"/><stop offset="1" stop-color="${gradient[1]}"/>` +
      `</linearGradient></defs><rect width="640" height="400" fill="url(#g)"/>${shape}` +
      `<text x="28" y="368" font-family="sans-serif" font-size="26" font-weight="700" fill="#ffffff" opacity="0.92">${title}</text></svg>`,
  );
}

function base64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function wavDataUri(frequency = 440, seconds = 1.2) {
  const sampleRate = 8000;
  const count = Math.floor(sampleRate * seconds);
  const data = new Uint8Array(44 + count * 2);
  const view = new DataView(data.buffer);
  const write = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, 'RIFF');
  view.setUint32(4, 36 + count * 2, true);
  write(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, 'data');
  view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i += 1) {
    const sample = Math.sin(2 * Math.PI * frequency * (i / sampleRate)) * 0.4;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }
  return `data:audio/wav;base64,${base64(data)}`;
}

function asset(overrides) {
  return {
    id: 'demo-000',
    name: 'Untitled asset',
    type: 'image_2d',
    description: '',
    style: 'Stylised',
    creator: 'Demo Studio',
    engine: 'Unity',
    perspective: 'none',
    size_bytes: 1024,
    pack: 'Starter Pack',
    tags: [],
    meta: {},
    content_hash: 'demo-hash',
    preview_url: '',
    original_url: '',
    ...overrides,
  };
}

export const DEMO_ASSETS = [
  asset({
    id: 'demo-model-01', name: 'Rusted Knight — Low Poly', type: 'model_3d',
    description: 'Hero knight with a weathered tabard, ready for rigging.',
    style: 'Low Poly', creator: 'Mira Chen', engine: 'Unreal Engine', perspective: 'none',
    size_bytes: 4_812_032, pack: 'Heroes & Monsters', tags: ['character', 'knight', 'hero'],
    meta: { format: 'glb', vertices: 12480, triangles: 24960, rigged: true, lod_levels: 3 },
    content_hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9',
    preview_url: '/api/assets/demo-model-01/preview',
    original_url: '/api/assets/demo-model-01/original',
  }),
  asset({
    id: 'demo-anim-01', name: 'Knight Idle Loop', type: 'animation_3d',
    description: 'Relaxed breathing idle for the rusted knight rig.',
    style: 'Low Poly', creator: 'Mira Chen', engine: 'Unreal Engine', perspective: 'none',
    size_bytes: 1_204_096, pack: 'Heroes & Monsters', tags: ['character', 'idle', 'loop'],
    meta: { format: 'fbx', duration_seconds: 2.4, fps: 30, loop: true },
    content_hash: 'b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a',
    preview_url: '/api/assets/demo-anim-01/preview',
    original_url: '/api/assets/demo-anim-01/original',
  }),
  asset({
    id: 'demo-mat-01', name: 'Brushed Copper PBR', type: 'material',
    description: 'PBR material with albedo, normal and roughness maps.',
    style: 'PBR', creator: 'Jonas Weber', engine: 'Unity', perspective: 'none',
    size_bytes: 8_388_608, pack: 'Surfaces', tags: ['metal', 'copper', 'pbr'],
    meta: { format: 'zip', resolution: '2048x2048', maps: ['albedo', 'normal', 'roughness'] },
    content_hash: 'c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1',
    preview_url: '/api/assets/demo-mat-01/preview',
    original_url: '/api/assets/demo-mat-01/original',
  }),
  asset({
    id: 'demo-tex-01', name: 'Cobblestone Diffuse', type: 'texture',
    description: 'Seamless cobblestone ground texture, tileable on all edges.',
    style: 'Realistic', creator: 'Jonas Weber', engine: 'Unreal Engine', perspective: 'none',
    size_bytes: 6_291_456, pack: 'Surfaces', tags: ['ground', 'stone', 'seamless'],
    meta: { format: 'png', resolution: '2048x2048', tileable: true },
    content_hash: 'd4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b',
    preview_url: imagePreview({
      title: 'Cobblestone Diffuse', gradient: ['#6b7280', '#374151'],
      shape: '<g fill="#9ca3af" opacity="0.55"><rect x="70" y="70" width="120" height="90" rx="18"/><rect x="230" y="60" width="130" height="100" rx="18"/><rect x="400" y="80" width="120" height="90" rx="18"/><rect x="150" y="210" width="130" height="100" rx="18"/><rect x="330" y="220" width="130" height="90" rx="18"/></g>',
    }),
    original_url: '/api/assets/demo-tex-01/original',
  }),
  asset({
    id: 'demo-sprite-01', name: 'Slime — 4-Frame Hop', type: 'sprite',
    description: 'Squishy green slime hopping cycle for 2D platformers.',
    style: 'Pixel Art', creator: 'Ava Park', engine: 'Godot', perspective: 'side',
    size_bytes: 98_304, pack: 'Critters', tags: ['enemy', 'slime', 'animation'],
    meta: { format: 'png', frames: 4, resolution: '128x128', fps: 8 },
    content_hash: 'e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2',
    preview_url: imagePreview({
      title: 'Slime — Hop', gradient: ['#22c55e', '#166534'],
      shape: '<ellipse cx="320" cy="230" rx="170" ry="115" fill="#4ade80"/><circle cx="275" cy="200" r="18" fill="#14532d"/><circle cx="365" cy="200" r="18" fill="#14532d"/><path d="M285 268 Q320 288 355 268" stroke="#14532d" stroke-width="10" fill="none" stroke-linecap="round"/>',
    }),
    original_url: '/api/assets/demo-sprite-01/original',
  }),
  asset({
    id: 'demo-ui-01', name: 'Health Potion Icon', type: 'ui_sprite',
    description: 'Inventory icon for a healing potion, 9-slice friendly.',
    style: 'Flat', creator: 'Ava Park', engine: 'Unity', perspective: 'front',
    size_bytes: 24_576, pack: 'UI Kit', tags: ['icon', 'potion', 'inventory'],
    meta: { format: 'png', resolution: '64x64', nine_slice: true },
    content_hash: 'f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3',
    preview_url: imagePreview({
      title: 'Health Potion Icon', gradient: ['#e11d48', '#7f1d1d'],
      shape: '<path d="M320 110 L370 190 L370 300 Q370 340 320 340 Q270 340 270 300 L270 190 Z" fill="#fda4af"/><rect x="300" y="80" width="40" height="40" rx="8" fill="#fbbf24"/>',
    }),
    original_url: '/api/assets/demo-ui-01/original',
  }),
  asset({
    id: 'demo-img-01', name: 'Sunset Canyon Backdrop', type: 'image_2d',
    description: 'Hand-painted canyon backdrop for menu and level screens.',
    style: 'Hand Painted', creator: 'Lena Ortiz', engine: 'Godot', perspective: 'side',
    size_bytes: 2_621_440, pack: { id: 'pack-backdrops', name: 'Backdrops' },
    tags: ['background', 'canyon', 'sunset'],
    meta: { format: 'png', resolution: '1920x1080' },
    content_hash: '0718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4',
    preview_url: imagePreview({
      title: 'Sunset Canyon', gradient: ['#fb923c', '#7c2d12'],
      shape: '<circle cx="470" cy="130" r="58" fill="#fde68a"/><path d="M0 330 L160 190 L320 330 L470 210 L640 330 L640 400 L0 400 Z" fill="#431407" opacity="0.85"/>',
    }),
    original_url: '/api/assets/demo-img-01/original',
  }),
  asset({
    id: 'demo-vfx-01', name: 'Explosion Burst — Fire', type: 'vfx',
    description: 'Additive fire burst, particle-driven with soft falloff.',
    style: 'Stylised', creator: 'Theo Brandt', engine: 'Unreal Engine', perspective: 'none',
    size_bytes: 3_145_728, pack: 'Effects', tags: ['explosion', 'fire', 'particles'],
    meta: { format: 'prefab', duration_seconds: 1.1, particles: 240 },
    content_hash: '18293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4e5',
    preview_url: '/api/assets/demo-vfx-01/preview',
    original_url: '/api/assets/demo-vfx-01/original',
  }),
  asset({
    id: 'demo-sfx-01', name: 'Blade Swing Whoosh', type: 'sfx',
    description: 'Short sword-swing whoosh, non-looping combat SFX.',
    style: 'Stylised', creator: 'Ruth Adler', engine: 'Unity', perspective: 'none',
    size_bytes: 131_072, pack: 'Combat Audio', tags: ['combat', 'sword', 'whoosh'],
    meta: { format: 'wav', duration_seconds: 0.45, channels: 2, loop: false },
    content_hash: '293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4e5f6',
    preview_url: wavDataUri(220, 0.6),
    original_url: '/api/assets/demo-sfx-01/original',
  }),
  asset({
    id: 'demo-audio-01', name: 'Tavern Ambience Loop', type: 'audio_fx',
    description: 'Warm looping tavern ambience: murmur, cups and fire crackle.',
    style: 'Realistic', creator: 'Ruth Adler', engine: 'Godot', perspective: 'none',
    size_bytes: 9_437_184, pack: 'Combat Audio', tags: ['ambience', 'loop', 'tavern'],
    meta: { format: 'ogg', duration_seconds: 24, channels: 2, loop: true },
    content_hash: '3a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4e5f607',
    preview_url: wavDataUri(330, 1.2),
    original_url: '/api/assets/demo-audio-01/original',
  }),
  asset({
    id: 'demo-sprite-02', name: 'Coin — Spin Sheet', type: 'sprite',
    description: 'Golden coin spin sheet for pickups.',
    style: 'Pixel Art', creator: 'Ava Park', engine: 'Godot', perspective: 'side',
    size_bytes: 49_152, pack: 'Critters', tags: ['pickup', 'coin', 'currency'],
    meta: { format: 'png', frames: 8, resolution: '64x64', fps: 10 },
    content_hash: '4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4e5f60718',
    preview_url: imagePreview({
      title: 'Coin — Spin Sheet', gradient: ['#f59e0b', '#92400e'],
      shape: '<circle cx="320" cy="200" r="110" fill="#fde047" stroke="#b45309" stroke-width="12"/><text x="320" y="228" text-anchor="middle" font-family="sans-serif" font-size="110" font-weight="700" fill="#b45309">$</text>',
    }),
    original_url: '/api/assets/demo-sprite-02/original',
  }),
  asset({
    id: 'demo-img-02', name: 'Top-Down Forest Tiles', type: 'image_2d',
    description: '',
    style: 'Stylised', creator: 'Lena Ortiz', engine: 'Unity', perspective: 'top_down',
    size_bytes: 1_835_008, pack: 'Backdrops', tags: ['tiles', 'forest', 'top-down'],
    meta: { format: 'png', resolution: '1024x1024', tileable: true },
    content_hash: '5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9a1b2c3d4e5f6071829',
    preview_url: imagePreview({
      title: 'Forest Tiles', gradient: ['#84cc16', '#365314'],
      shape: '<g fill="#4d7c0f"><circle cx="150" cy="140" r="60"/><circle cx="340" cy="110" r="75"/><circle cx="510" cy="160" r="55"/><circle cx="250" cy="280" r="70"/><circle cx="450" cy="280" r="65"/></g>',
    }),
    original_url: '/api/assets/demo-img-02/original',
  }),
];

export function demoFacets() {
  const collect = (key, normalize) => {
    const seen = new Map();
    for (const item of DEMO_ASSETS) {
      const value = normalize ? normalize(item[key]) : item[key];
      if (value) seen.set(String(value), { value: String(value), label: String(value) });
    }
    return [...seen.values()];
  };
  const packs = [];
  const seenPacks = new Set();
  for (const item of DEMO_ASSETS) {
    const pack = typeof item.pack === 'string' ? item.pack : item.pack?.name;
    if (pack && !seenPacks.has(pack)) {
      seenPacks.add(pack);
      packs.push({ value: pack, label: pack });
    }
  }
  return {
    types: ASSET_TYPES.map((value) => ({ value, label: value })),
    styles: collect('style'),
    creators: collect('creator'),
    engines: collect('engine'),
    perspectives: [...new Set(DEMO_ASSETS.map((a) => a.perspective))].map((value) => ({
      value, label: value,
    })),
    packs,
  };
}

export function searchDemoAssets(filters, { limit = 24, offset = 0 } = {}) {
  const q = (filters.q || '').toLowerCase();
  const inSize = (item) => {
    if (filters.min_size !== '' && item.size_bytes < Number(filters.min_size)) return false;
    if (filters.max_size !== '' && item.size_bytes > Number(filters.max_size)) return false;
    return true;
  };
  const classicMatches = DEMO_ASSETS.filter((item) => {
    if (filters.type && item.type !== filters.type) return false;
    if (filters.style && item.style !== filters.style) return false;
    if (filters.creator && item.creator !== filters.creator) return false;
    if (filters.engine && item.engine !== filters.engine) return false;
    if (filters.perspective && item.perspective !== filters.perspective) return false;
    if (filters.pack) {
      const pack = typeof item.pack === 'string' ? item.pack : item.pack?.name;
      if (pack !== filters.pack) return false;
    }
    if (!inSize(item)) return false;
    return true;
  });
  const lexicalMatches = q
    ? classicMatches.filter((item) => `${item.name} ${item.description} ${item.type} ${item.tags.join(' ')}`.toLowerCase().includes(q))
    : classicMatches;
  const matches = q && lexicalMatches.length === 0 ? semanticDemoMatches(classicMatches, q) : lexicalMatches;
  return { items: matches.slice(offset, offset + limit), total: matches.length };
}

export function getDemoAsset(id) {
  return DEMO_ASSETS.find((item) => item.id === id) ?? null;
}
