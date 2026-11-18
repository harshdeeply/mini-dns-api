import { appendFile } from 'node:fs/promises';

export function createQueryLog(path: string, append: (path: string, text: string) => Promise<void> = appendFile) {
  const queue: Array<{ at: number; hostname: string; status: number }> = [];
  let writing: Promise<void> | undefined;
  let dropped = 0;
  function flush() {
    if (writing || !queue.length) return writing;
    const batch = queue.splice(0, 128);
    writing = Promise.resolve().then(() => append(path, batch.map(entry => JSON.stringify(entry)).join('\n') + '\n'))
      .catch(err => {
        dropped += batch.length;
        console.error('DNS query log append failed:', err.message);
      }).finally(() => {
        writing = undefined;
        if (queue.length >= 128) flush();
      });
    return writing;
  }
  const timer = setInterval(() => {
    if (dropped) { console.warn('Dropped DNS query logs:', dropped); dropped = 0; }
    flush();
  }, 250);
  timer.unref();
  return {
    record(hostname: string, status: number) {
      if (queue.length >= 4096) { dropped++; return; }
      queue.push({ at: Date.now(), hostname, status });
      if (queue.length >= 128) flush();
    },
    async close() {
      clearInterval(timer);
      while (writing || queue.length) await (writing ?? flush());
      if (dropped) console.warn('Dropped DNS query logs:', dropped);
    }
  };
}
