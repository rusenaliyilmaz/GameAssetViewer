import { DEMO_ASSET_VECTORS, DEMO_QUERY_VECTORS } from './demo-embeddings.js';

function normalizedAverage(vectors) {
  if (!vectors.length) return [];
  const average = Array(vectors[0].length).fill(0);
  for (const vector of vectors) {
    for (let index = 0; index < average.length; index += 1) average[index] += vector[index] / vectors.length;
  }
  const norm = Math.hypot(...average);
  return norm ? average.map((value) => value / norm) : [];
}

function cosine(left, right) {
  if (!left.length || left.length !== right.length) return 0;
  const leftNorm = Math.hypot(...left);
  const rightNorm = Math.hypot(...right);
  if (!leftNorm || !rightNorm) return 0;
  return left.reduce((sum, value, index) => sum + value * right[index], 0) / (leftNorm * rightNorm);
}

export function semanticDemoMatches(items, query) {
  const tokens = String(query || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  const vectors = tokens.map((token) => DEMO_QUERY_VECTORS[token]);
  if (!vectors.length || vectors.some((vector) => !vector)) return [];
  const queryVector = normalizedAverage(vectors);
  return items
    .map((item) => ({ item, score: cosine(queryVector, DEMO_ASSET_VECTORS[item.id] || []) }))
    .filter(({ score }) => score >= 0.65)
    .sort((left, right) => right.score - left.score || left.item.id.localeCompare(right.item.id))
    .map(({ item }) => item);
}
