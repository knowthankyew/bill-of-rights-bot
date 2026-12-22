import { createWorker } from 'tesseract.js';

export interface OcrProgress {
  status: string;
  progress: number; // 0 to 1
}

export class OcrAbortedError extends Error {
  constructor(message = 'Local OCR aborted: worker was terminated.') {
    super(message);
    this.name = 'OcrAbortedError';
  }
}

let cachedWorker: any = null;
let pendingWorkerPromise: Promise<any> | null = null;
let pendingWorkerCorePath: string | null = null;
let pendingWorkerGeneration = -1;
let workerGeneration = 0;
const abortListeners = new Set<() => void>();

function raceWithAbort<T>(promise: Promise<T>, opGeneration: number): Promise<T> {
  // Prevent unhandled rejection if the underlying promise rejects after abort
  promise.catch(() => {});

  if (opGeneration !== workerGeneration) {
    return Promise.reject(new OcrAbortedError());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      abortListeners.delete(onAbort);
      reject(new OcrAbortedError());
    };
    abortListeners.add(onAbort);

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        abortListeners.delete(onAbort);
        if (opGeneration !== workerGeneration) {
          reject(new OcrAbortedError());
        } else {
          resolve(value);
        }
      },
      (err) => {
        if (settled) return;
        settled = true;
        abortListeners.delete(onAbort);
        if (opGeneration !== workerGeneration) {
          reject(new OcrAbortedError());
        } else {
          reject(err);
        }
      }
    );
  });
}

async function createLocalWorker(
  corePath: string,
  opGeneration: number,
  onProgress?: (progressInfo: OcrProgress) => void,
  includeStatusProgress = true
): Promise<any> {
  if (cachedWorker && opGeneration === workerGeneration) {
    return cachedWorker;
  }

  // Deduplicate overlapping cold-start OCR requests so only one worker is created per generation/corePath.
  if (
    pendingWorkerPromise &&
    pendingWorkerGeneration === opGeneration &&
    pendingWorkerCorePath === corePath
  ) {
    const sharedWorker = await raceWithAbort(pendingWorkerPromise, opGeneration);
    if (opGeneration !== workerGeneration) {
      throw new OcrAbortedError();
    }
    return sharedWorker;
  }

  const workerPromise = createWorker('eng', 1, {
    workerPath: '/ocr/worker.min.js',
    corePath,
    langPath: '/ocr/lang-data',
    gzip: true,
    logger: (m: any) => {
      if (opGeneration !== workerGeneration) return;
      if (m.status === 'recognizing text') {
        onProgress?.({
          status: 'Recognizing text from image...',
          progress: 0.1 + (m.progress || 0) * 0.85,
        });
      } else if (includeStatusProgress && m.status) {
        onProgress?.({
          status: m.status,
          progress: 0.08,
        });
      }
    },
  });

  pendingWorkerPromise = workerPromise;
  pendingWorkerCorePath = corePath;
  pendingWorkerGeneration = opGeneration;

  // Clear pending slot once settled (if it is still the active promise).
  workerPromise.then(
    () => {
      if (pendingWorkerPromise === workerPromise) {
        pendingWorkerPromise = null;
        pendingWorkerCorePath = null;
        pendingWorkerGeneration = -1;
      }
    },
    () => {
      if (pendingWorkerPromise === workerPromise) {
        pendingWorkerPromise = null;
        pendingWorkerCorePath = null;
        pendingWorkerGeneration = -1;
      }
    }
  );

  // If terminateOcrWorker() is called while createWorker is still pending, or another worker
  // already won cachedWorker, terminate the late-resolving worker so it does not leak.
  workerPromise.then(
    (lateWorker) => {
      if (
        (opGeneration !== workerGeneration || (cachedWorker && cachedWorker !== lateWorker)) &&
        lateWorker &&
        typeof lateWorker.terminate === 'function'
      ) {
        Promise.resolve(lateWorker.terminate()).catch(() => {});
      }
    },
    () => {}
  );

  const worker = await raceWithAbort(workerPromise, opGeneration);
  if (opGeneration !== workerGeneration) {
    if (worker && typeof worker.terminate === 'function') {
      await Promise.resolve(worker.terminate()).catch(() => {});
    }
    throw new OcrAbortedError();
  }
  cachedWorker = worker;
  return worker;
}

/**
 * Perform 100% local, offline OCR extraction using in-browser WebAssembly.
 * All worker scripts, core wasm binaries, and traineddata models are loaded
 * exclusively from local /ocr/ paths with zero external network connectivity.
 */
export async function performLocalOcr(
  imageSource: File | Blob | string,
  onProgress?: (progressInfo: OcrProgress) => void
): Promise<string> {
  const opGeneration = workerGeneration;
  onProgress?.({ status: 'Initializing local OCR engine...', progress: 0.05 });

  try {
    let worker = cachedWorker;
    if (!worker) {
      worker = await createLocalWorker('/ocr/tesseract-core-simd-lstm.wasm.js', opGeneration, onProgress, true);
    }

    if (opGeneration !== workerGeneration) {
      throw new OcrAbortedError();
    }

    onProgress?.({ status: 'Processing image...', progress: 0.1 });
    const ret = await raceWithAbort(worker.recognize(imageSource) as Promise<any>, opGeneration);
    if (opGeneration !== workerGeneration) {
      throw new OcrAbortedError();
    }
    onProgress?.({ status: 'Text extraction complete', progress: 1.0 });

    return ret.data.text || '';
  } catch (error) {
    if (error instanceof OcrAbortedError || opGeneration !== workerGeneration) {
      throw error instanceof OcrAbortedError ? error : new OcrAbortedError();
    }

    // If SIMD fails in an older environment, fallback to standard core
    console.warn('Local OCR SIMD attempt failed or worker error, attempting fallback...', error);
    try {
      if (cachedWorker) {
        const staleWorker = cachedWorker;
        cachedWorker = null;
        await Promise.resolve(staleWorker.terminate()).catch(() => {});
      }
      if (opGeneration !== workerGeneration) {
        throw new OcrAbortedError();
      }
      const fallbackWorker = await createLocalWorker(
        '/ocr/tesseract-core-lstm.wasm.js',
        opGeneration,
        onProgress,
        false
      );
      const fallbackRet = await raceWithAbort(
        fallbackWorker.recognize(imageSource) as Promise<any>,
        opGeneration
      );
      if (opGeneration !== workerGeneration) {
        throw new OcrAbortedError();
      }
      onProgress?.({ status: 'Text extraction complete', progress: 1.0 });
      return fallbackRet.data.text || '';
    } catch (fallbackError) {
      if (fallbackError instanceof OcrAbortedError || opGeneration !== workerGeneration) {
        throw fallbackError instanceof OcrAbortedError ? fallbackError : new OcrAbortedError();
      }
      console.error('Local OCR completely failed:', fallbackError);
      throw new Error(
        'Unable to perform local OCR on image. Ensure the image is clear and in a supported format.'
      );
    }
  }
}

type BurnHook = () => Promise<void> | void;
const burnHooks: BurnHook[] = [];

/**
 * Register a cleanup callback to be invoked whenever OCR / document memory is purged.
 */
export function registerBurnHook(hook: BurnHook): void {
  burnHooks.push(hook);
}

/**
 * Terminate and flush the worker and all registered amnesiac buffers on "Burn Local Data".
 */
export async function terminateOcrWorker(): Promise<void> {
  workerGeneration += 1;
  const workerToTerminate = cachedWorker;
  cachedWorker = null;
  pendingWorkerPromise = null;
  pendingWorkerCorePath = null;
  pendingWorkerGeneration = -1;

  for (const listener of Array.from(abortListeners)) {
    listener();
  }

  for (const hook of burnHooks) {
    try {
      await hook();
    } catch {
      // Ignore hook errors during burn
    }
  }

  if (workerToTerminate) {
    try {
      await workerToTerminate.terminate();
    } catch {
      // Ignore termination errors
    }
  }
}
