// zarr@0.6.3's package.json "exports" map omits a "types" condition, so
// TypeScript (moduleResolution: bundler) can't resolve its shipped .d.ts.
// This shim covers just what zarrLoader.ts uses.
declare module "zarr" {
  export class HTTPStore {
    constructor(url: string, options?: { fetchOptions?: RequestInit });
    url: string;
    containsItem(item: string): Promise<boolean>;
  }

  export function addCodec(
    id: string,
    importFn: () => { fromConfig(config: unknown): { decode(data: Uint8Array): Promise<Uint8Array> } }
  ): void;

  export class KeyError extends Error {
    constructor(key: string);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  export interface ZarrArray {
    shape: number[];
    chunks: number[];
    attrs: { asObject(): Promise<any> };
    get(selection: unknown): Promise<{ data: any; shape: number[] }>;
    /** Like get(), but `data` is one flat typed array instead of nested rows. */
    getRaw(
      selection: unknown,
      options?: { storeOptions?: RequestInit }
    ): Promise<{ data: ArrayLike<number>; shape: number[] }>;
    /** One whole decompressed chunk as a flat array; throws KeyError if absent. */
    getRawChunk(
      chunkCoords: number[],
      options?: { storeOptions?: RequestInit }
    ): Promise<{ data: ArrayLike<number> }>;
  }

  export function openArray(options: {
    store: HTTPStore;
    path: string;
    mode?: string;
  }): Promise<ZarrArray>;
}
