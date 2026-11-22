import type { ObjectSource } from './store.js';

const encoder = new TextEncoder();

export function memorySource(objects: Record<string, string | Uint8Array>): ObjectSource {
  return {
    async get(key) {
      const value = Object.hasOwn(objects, key) ? objects[key] : undefined;
      if (value === undefined) return null;
      const bytes = typeof value === 'string' ? encoder.encode(value) : value;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      return { body, size: bytes.length };
    },
  };
}
