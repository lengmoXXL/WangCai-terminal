import type { Terminal } from '@xterm/xterm';

const batchBytes = 32 * 1024;
const batchPackets = 64;

export function terminalOutput(term: Pick<Terminal, 'write' | 'reset' | 'resize'>) {
  let pending: { chunks: Uint8Array[]; size: number; frame: number; resume?: () => void } | undefined;
  let parsed = Promise.resolve();

  const flush = () => {
    const { chunks, size, resume } = pending!;
    pending = undefined;
    let batch = chunks[0];
    if (chunks.length > 1) {
      batch = new Uint8Array(size);
      let at = 0;
      for (const chunk of chunks) { batch.set(chunk, at); at += chunk.length; }
    }
    parsed = new Promise<void>(resolve => term.write(batch, () => { resolve(); resume?.(); }));
  };

  const clear = () => {
    if (!pending) return;
    cancelAnimationFrame(pending.frame);
    pending.resume?.();
    pending = undefined;
  };

  // Tiny packets can exhaust a frame before its bytes fill the batch. Stop pulling from
  // the socket at either limit until xterm has parsed the frame.
  const feed = (data: Uint8Array) => {
    const batch = pending ??= { chunks: [], size: 0, frame: requestAnimationFrame(flush) };
    batch.chunks.push(data);
    batch.size += data.length;
    if (batch.chunks.length >= batchPackets || batch.size >= batchBytes) {
      return new Promise<void>(resolve => { batch.resume = resolve; });
    }
  };

  const replay = async (data: Uint8Array, cols: number, rows: number) => {
    clear();
    // reset() does not discard writes already handed to xterm.
    await parsed;
    term.reset();
    term.resize(cols, rows);
    // A snapshot can contain 10,000 rows. xterm can yield only between writes.
    let at = 0;
    for (; at + batchBytes < data.length; at += batchBytes) term.write(data.subarray(at, at + batchBytes));
    await new Promise<void>(resolve => term.write(data.subarray(at), resolve));
  };

  return { feed, clear, replay };
}
