import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { createWorkerMock } = vi.hoisted(() => ({
  createWorkerMock: vi.fn(),
}));

vi.mock('tesseract.js', () => ({
  createWorker: createWorkerMock,
}));

import {
  performLocalOcr,
  terminateOcrWorker,
  OcrAbortedError,
  type OcrProgress,
} from '../../src/core/ocr-engine';

describe('ocr-engine', () => {
  beforeEach(async () => {
    await terminateOcrWorker();
    createWorkerMock.mockReset();
  });

  afterEach(async () => {
    await terminateOcrWorker();
  });

  it('extracts text via performLocalOcr, reuses cached worker, and terminates/resets worker state', async () => {
    // Terminating before any worker exists is a clean no-op
    await expect(terminateOcrWorker()).resolves.toBeUndefined();
    expect(createWorkerMock).not.toHaveBeenCalled();

    let capturedLogger: ((m: any) => void) | undefined;
    const mockWorker1 = {
      recognize: vi.fn(async () => {
        capturedLogger?.({ status: 'loading tesseract core', progress: 0 });
        capturedLogger?.({ status: 'recognizing text', progress: 0.5 });
        return { data: { text: 'Auto-renewal requires affirmative consent.' } };
      }),
      terminate: vi.fn().mockResolvedValue(undefined),
    };
    const mockWorker2 = {
      recognize: vi.fn().mockResolvedValue({ data: { text: 'Fresh worker extracted text.' } }),
      terminate: vi.fn().mockResolvedValue(undefined),
    };

    createWorkerMock
      .mockImplementationOnce(async (_lang: string, _oem: number, opts: any) => {
        capturedLogger = opts.logger;
        return mockWorker1;
      })
      .mockImplementationOnce(async () => mockWorker2);

    const progressUpdates: OcrProgress[] = [];
    const blob = new Blob(['synthetic-image'], { type: 'image/png' });
    const extracted = await performLocalOcr(blob, (p) => progressUpdates.push(p));

    expect(extracted).toBe('Auto-renewal requires affirmative consent.');
    expect(createWorkerMock).toHaveBeenCalledTimes(1);
    expect(createWorkerMock).toHaveBeenCalledWith(
      'eng',
      1,
      expect.objectContaining({
        workerPath: '/ocr/worker.min.js',
        corePath: '/ocr/tesseract-core-simd-lstm.wasm.js',
        langPath: '/ocr/lang-data',
        gzip: true,
      })
    );
    expect(mockWorker1.recognize).toHaveBeenCalledWith(blob);
    expect(progressUpdates[0]).toEqual({ status: 'Initializing local OCR engine...', progress: 0.05 });
    expect(progressUpdates.some((p) => p.status === 'loading tesseract core' && p.progress === 0.08)).toBe(true);
    expect(progressUpdates.some((p) => p.status === 'Recognizing text from image...' && p.progress === 0.525)).toBe(true);
    expect(progressUpdates[progressUpdates.length - 1]).toEqual({
      status: 'Text extraction complete',
      progress: 1.0,
    });

    // Second call reuses the cached worker without calling createWorker again
    const reusedExtracted = await performLocalOcr('second-page.png');
    expect(reusedExtracted).toBe('Auto-renewal requires affirmative consent.');
    expect(createWorkerMock).toHaveBeenCalledTimes(1);
    expect(mockWorker1.recognize).toHaveBeenCalledTimes(2);

    // Terminating invokes worker.terminate() and clears cached worker state
    await terminateOcrWorker();
    expect(mockWorker1.terminate).toHaveBeenCalledTimes(1);

    // Subsequent OCR call must spin up a brand new worker
    const afterReset = await performLocalOcr('third-page.png');
    expect(afterReset).toBe('Fresh worker extracted text.');
    expect(createWorkerMock).toHaveBeenCalledTimes(2);
    expect(mockWorker2.recognize).toHaveBeenCalledWith('third-page.png');

    // Overlapping cold-start performLocalOcr calls must share one pending worker creation
    await terminateOcrWorker();
    let resolveShared!: (w: any) => void;
    const sharedWorker = {
      recognize: vi.fn().mockResolvedValue({ data: { text: 'Shared concurrent result.' } }),
      terminate: vi.fn().mockResolvedValue(undefined),
    };
    createWorkerMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveShared = resolve;
        })
    );

    const p1 = performLocalOcr('concurrent-1.png');
    const p2 = performLocalOcr('concurrent-2.png');
    resolveShared(sharedWorker);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('Shared concurrent result.');
    expect(r2).toBe('Shared concurrent result.');
    expect(createWorkerMock).toHaveBeenCalledTimes(3);
    await terminateOcrWorker();
    expect(sharedWorker.terminate).toHaveBeenCalledTimes(1);
  });

  it('aborts and rejects in-flight performLocalOcr when terminateOcrWorker() is called mid-flight and falls back on SIMD error', async () => {
    // 1. Abort mid-flight during worker.recognize()
    let recognizeStarted!: () => void;
    const recognizeStartedPromise = new Promise<void>((res) => {
      recognizeStarted = res;
    });

    const slowWorker = {
      recognize: vi.fn(
        () =>
          new Promise(() => {
            recognizeStarted();
          })
      ),
      terminate: vi.fn().mockResolvedValue(undefined),
    };
    const healthyWorker = {
      recognize: vi.fn().mockResolvedValue({ data: { text: 'Recovered after abort.' } }),
      terminate: vi.fn().mockResolvedValue(undefined),
    };

    createWorkerMock
      .mockResolvedValueOnce(slowWorker)
      .mockResolvedValueOnce(healthyWorker);

    const midFlightPromise = performLocalOcr('midflight.png');
    await recognizeStartedPromise;

    await terminateOcrWorker();
    expect(slowWorker.terminate).toHaveBeenCalledTimes(1);

    await expect(midFlightPromise).rejects.toThrow(OcrAbortedError);
    // Must NOT fall back to a second worker when terminated mid-flight
    expect(createWorkerMock).toHaveBeenCalledTimes(1);

    // Worker state was reset cleanly: next call creates a fresh worker and succeeds
    await expect(performLocalOcr('after-abort.png')).resolves.toBe('Recovered after abort.');
    expect(createWorkerMock).toHaveBeenCalledTimes(2);

    await terminateOcrWorker();
    expect(healthyWorker.terminate).toHaveBeenCalledTimes(1);

    // 2. Abort mid-flight while createWorker() itself is still pending
    let resolvePendingWorker!: (w: any) => void;
    const pendingCreatePromise = new Promise<any>((res) => {
      resolvePendingWorker = res;
    });
    const lateWorker = {
      recognize: vi.fn().mockResolvedValue({ data: { text: 'Should never run' } }),
      terminate: vi.fn().mockResolvedValue(undefined),
    };
    createWorkerMock.mockReturnValueOnce(pendingCreatePromise);

    const initMidFlightPromise = performLocalOcr('init-midflight.png');
    await terminateOcrWorker();
    await expect(initMidFlightPromise).rejects.toThrow(OcrAbortedError);

    // Resolving the delayed createWorker must terminate the late worker instead of caching or running it
    resolvePendingWorker(lateWorker);
    await Promise.resolve();
    await Promise.resolve();
    expect(lateWorker.terminate).toHaveBeenCalledTimes(1);
    expect(lateWorker.recognize).not.toHaveBeenCalled();

    // 3. Genuine SIMD failure (not aborted) falls back to non-SIMD core
    const fallbackWorker = {
      recognize: vi.fn().mockResolvedValue({ data: { text: 'Non-SIMD fallback result' } }),
      terminate: vi.fn().mockResolvedValue(undefined),
    };
    createWorkerMock
      .mockRejectedValueOnce(new Error('WebAssembly SIMD unsupported'))
      .mockResolvedValueOnce(fallbackWorker);

    const fallbackText = await performLocalOcr('fallback.png');
    expect(fallbackText).toBe('Non-SIMD fallback result');
    expect(createWorkerMock).toHaveBeenLastCalledWith(
      'eng',
      1,
      expect.objectContaining({
        corePath: '/ocr/tesseract-core-lstm.wasm.js',
      })
    );
  });
});
