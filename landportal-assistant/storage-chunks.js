'use strict';
/**
 * landportal-assistant/storage-chunks.js
 */
(function exposeStorageChunks(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  Object.assign(root, api);
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildStorageChunkApi() {
  const LP_STORAGE = {
    legacyKey: 'lpa_state',
    metaKey: 'lpa_meta',
    indexKey: 'lpa_index',
    propsPrefix: 'lpa_props_',
    chunkSize: 250
  };

  function chunkIndexFor(index, chunkSize = LP_STORAGE.chunkSize) {
    return Math.floor(Number(index) / chunkSize);
  }

  function chunkKey(index) {
    return `${LP_STORAGE.propsPrefix}${index}`;
  }

  function chunkProperties(properties, chunkSize = LP_STORAGE.chunkSize) {
    const list = Array.isArray(properties) ? properties : [];
    const chunks = [];
    for (let i = 0; i < list.length; i += chunkSize) {
      chunks.push(list.slice(i, i + chunkSize));
    }
    return chunks;
  }

  function chunkCountFor(total, chunkSize = LP_STORAGE.chunkSize) {
    return Math.ceil(Number(total || 0) / chunkSize);
  }

  function indexForProperties(properties, chunkSize = LP_STORAGE.chunkSize) {
    const total = Array.isArray(properties) ? properties.length : 0;
    return { chunkSize, chunkCount: chunkCountFor(total, chunkSize), total };
  }

  function reassembleChunks(chunks, index) {
    const meta = index || {};
    const count = Number(meta.chunkCount || 0);
    const total = Number(meta.total || 0);
    const out = [];

    for (let i = 0; i < count; i += 1) {
      const chunk = Array.isArray(chunks && chunks[i]) ? chunks[i] : [];
      for (const row of chunk) out.push(row);
    }

    return out.slice(0, total);
  }

  function migrateLegacyState(legacy, chunkSize = LP_STORAGE.chunkSize) {
    const properties = Array.isArray(legacy && legacy.properties) ? legacy.properties : [];
    const meta = legacy && typeof legacy.meta === 'object' ? legacy.meta : {};
    const chunks = chunkProperties(properties, chunkSize);
    return {
      meta,
      index: indexForProperties(properties, chunkSize),
      chunks
    };
  }

  return {
    LP_STORAGE,
    chunkIndexFor,
    chunkKey,
    chunkProperties,
    chunkCountFor,
    indexForProperties,
    reassembleChunks,
    migrateLegacyState
  };
});
