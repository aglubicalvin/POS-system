import { createServer, type Server, type Socket } from 'node:net';

/** A receipt printer on port 9100, on this machine: keeps every job it is sent. */
export class FakePrinter {
  readonly jobs: Buffer[] = [];
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  port = 0;

  async start(port = 0): Promise<this> {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => this.jobs.push(Buffer.concat(chunks)));
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((done) => this.server!.listen(port, '127.0.0.1', () => done()));
    this.port = (this.server!.address() as { port: number }).port;
    return this;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
    this.server = undefined;
  }

  text(job: number): string {
    return this.jobs[job]!.toString('latin1');
  }
}
