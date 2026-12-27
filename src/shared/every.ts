/** Repeats `work`, never overlapping itself. Returns a function that stops it. */
export function every(ms: number, name: string, work: () => Promise<void>): () => void {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await work();
    } catch (error) {
      console.error(`${name} failed, will retry:`, (error as Error).message);
    } finally {
      running = false;
    }
  }, ms);
  return () => clearInterval(timer);
}
