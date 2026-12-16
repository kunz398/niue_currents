import Blosc from "numcodecs/blosc";

// Decompression parameters are in each chunk's own header, so one codec
// instance handles every array.
const codec = Blosc.fromConfig({ id: "blosc" });

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<{ id: number; data: Uint8Array }>) => void) | null;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

scope.onmessage = async ({ data: { id, data } }) => {
  try {
    const result = await codec.decode(data);
    scope.postMessage({ id, result }, [result.buffer as ArrayBuffer]);
  } catch (err) {
    scope.postMessage({ id, error: String(err) });
  }
};
