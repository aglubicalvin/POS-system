import { createInterface } from 'node:readline';

/** Questions on the terminal, or answers piped in, one per line. A secret isn't shown while it is typed. */
export function questions() {
  const interactive = Boolean(process.stdin.isTTY);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
  let muted = false;
  (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = (text: string) => {
    if (!muted) process.stdout.write(text);
  };
  const lines = rl[Symbol.asyncIterator]();
  return {
    async ask(question: string, { secret = false, fallback = '' } = {}): Promise<string> {
      process.stdout.write(question);
      muted = secret && interactive;
      const next = await lines.next();
      muted = false;
      if (secret || !interactive) process.stdout.write('\n');
      const answer = next.done ? '' : String(next.value).trim();
      return answer === '' ? fallback : answer;
    },
    close: (): void => rl.close(),
  };
}
