import type { DocumentProgress } from '@pactmd/core';

// Never hold up a fast command to show UI, or mix UI into structured output.
export async function withProgress<T>(format: string | undefined, run: (notify?: DocumentProgress) => T | Promise<T>): Promise<T> {
  const stream = process.stderr;
  if (!stream.isTTY || !process.stdout.isTTY || format !== 'text') return run();
  let visible = false;
  let next = performance.now() + 350;
  let message = 'Discovering documents…';
  const draw = () => {
    visible = true;
    next = performance.now() + 250;
    stream.clearLine(0);
    stream.write('\r' + message);
  };
  // A batch of worker threads can be busy while the host has no callbacks.
  const timer = setTimeout(() => { if (!visible) draw(); }, 350).unref();
  try {
    return await run((done, total) => {
      message = `${done === total ? 'Checking' : 'Preparing'} ${done}/${total} documents…`;
      if (performance.now() >= next || (visible && done === total)) draw();
    });
  } finally {
    clearTimeout(timer);
    if (visible) {
      stream.clearLine(0);
      stream.cursorTo(0);
    }
  }
}
