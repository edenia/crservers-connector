import { createServer } from 'node:net';

/**
 * Ports for one test FTP server (ftp-srv): a control port and a passive range, both free and used by nobody else.
 *
 * ftp-srv walks its passive range and checks each port just before using it. A port that something else holds, or
 * takes right after that check, makes it answer "400 Unable to find valid port" or not at all. So the range stays
 * below 32768, where Linux starts handing out ports to outgoing connections (the test database, HTTP calls, the
 * proxy in ftp-limit), and each caller gets a block of its own: the block's first port is held as a claim until the
 * process ends, which also keeps out test files and checkouts running at the same time.
 */
const FIRST = 20_000;
const SIZE = 500;
const BLOCKS = 25; // up to 32499

export async function claimFtpPorts(): Promise<{ port: number; pasv_min: number; pasv_max: number }> {
  const start = Math.floor(Math.random() * BLOCKS);
  for (let i = 0; i < BLOCKS; i++) {
    const base = FIRST + ((start + i) % BLOCKS) * SIZE;
    if (await claim(base)) return { port: base + 1, pasv_min: base + 2, pasv_max: base + SIZE - 1 };
  }
  throw new Error('No free block of ports for a test FTP server');
}

const claim = (port: number) =>
  new Promise<boolean>((resolve, reject) => {
    const guard = createServer();
    guard.once('error', (e: NodeJS.ErrnoException) => (e.code === 'EADDRINUSE' ? resolve(false) : reject(e)));
    guard.listen(port, '127.0.0.1', () => {
      guard.unref();
      resolve(true);
    });
  });
