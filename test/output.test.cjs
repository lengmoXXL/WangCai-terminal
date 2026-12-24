const assert = require('node:assert/strict');
const { test } = require('node:test');
const { terminalOutput } = require('../output.ts');

function setup(t) {
  const frames = new Map();
  let id = 0;
  global.requestAnimationFrame = callback => { frames.set(++id, callback); return id; };
  global.cancelAnimationFrame = id => frames.delete(id);
  t.after(() => { delete global.requestAnimationFrame; delete global.cancelAnimationFrame; });
  const writes = [];
  const resets = [];
  const output = terminalOutput({
    write: (bytes, done) => writes.push({ bytes, done }),
    reset: () => resets.push('reset'),
    resize: (cols, rows) => resets.push([cols, rows]),
  });
  const draw = () => {
    assert.equal(frames.size, 1);
    const [[key, callback]] = frames;
    frames.delete(key);
    callback();
  };
  return { output, frames, writes, resets, draw };
}

test('a stream of tiny packets stops pulling until xterm has parsed the frame', async t => {
  const { output, writes, draw } = setup(t);
  const input = Buffer.from('中文\x1b[32mout\x1b[0m\r\n'.repeat(100));
  let pulled = 0;
  const read = async () => {
    for (const byte of input) {
      pulled++;
      const pause = output.feed(Uint8Array.of(byte));
      if (pause) await pause;
    }
  };
  const done = read();
  assert.equal(pulled, 64);
  draw();
  await Promise.resolve();
  assert.equal(pulled, 64);
  while (pulled < input.length) {
    writes.at(-1).done();
    await Promise.resolve();
    draw();
  }
  await done;
  assert.deepEqual(Buffer.concat(writes.map(write => write.bytes)), input);
});

test('large packets hit the byte limit first and cancellation releases the reader', async t => {
  const { output, frames, writes } = setup(t);
  const packet = new Uint8Array(8192);
  for (let i = 0; i < 3; i++) assert.equal(output.feed(packet), undefined);
  const pause = output.feed(packet);
  assert.ok(pause instanceof Promise);
  output.clear();
  await pause;
  assert.equal(frames.size, 0);
  assert.equal(writes.length, 0);
});

test('a snapshot waits for the last write and replaces unflushed packets', async t => {
  const { output, frames, writes, resets, draw } = setup(t);
  output.feed(Uint8Array.of(1));
  draw();
  output.feed(Uint8Array.of(2));
  const snapshot = Buffer.alloc(100_000, 42);
  const replay = output.replay(snapshot, 80, 24);
  assert.equal(frames.size, 0);
  await Promise.resolve();
  assert.deepEqual(resets, []);
  writes[0].done();
  await Promise.resolve();
  assert.deepEqual(resets, ['reset', [80, 24]]);
  assert.ok(writes.every(write => write.bytes.length <= 32768));
  assert.deepEqual(Buffer.concat(writes.slice(1).map(write => write.bytes)), snapshot);
  writes.at(-1).done();
  await replay;
  output.feed(Uint8Array.of(3));
  draw();
  assert.deepEqual(writes.at(-1).bytes, Uint8Array.of(3));
});
