import type { Socket } from 'node:net';

/**
 * Where the time goes when a new FTP connection opens: one `ftp_connect` log line per connection, only where
 * FTP_TIMING=on (staging). Durations, the hosting server's name and its addresses; never the user, password or site.
 */
export class ConnectTimer {
  private readonly t0 = performance.now();
  private readonly at: { slot?: number; start?: number; lookup?: number; connect?: number; greeting?: number } = {};
  private readonly attempts: { address: string; from: number; ms?: number; result?: string }[] = [];

  /** `configMs`: reading the site's stored login (database and decryption), which happens before; absent on a reconnect. */
  constructor(private readonly host: string, private readonly configMs?: number) {}

  /** The connection has its place (ftplimit.ts). */
  slotTaken(): void {
    this.at.slot = performance.now();
  }

  /** Call right after the client starts connecting, with its socket: nothing has been looked up or dialled yet. */
  watch(socket: Socket): void {
    this.at.start = performance.now();
    const mark = (k: 'lookup' | 'connect' | 'greeting') => () => void (this.at[k] ??= performance.now());
    const end = (address: string, result: string) => {
      const a = this.attempts.find((x) => x.address === address && !x.result);
      if (a) Object.assign(a, { ms: ms(a.from, performance.now()), result });
    };
    socket.once('lookup', mark('lookup'));
    socket.on('connectionAttempt', (address: string) => this.attempts.push({ address, from: performance.now() }));
    socket.on('connectionAttemptFailed', (address: string) => end(address, 'failed'));
    socket.on('connectionAttemptTimeout', (address: string) => end(address, 'timeout'));
    socket.once('connect', () => {
      mark('connect')();
      end(socket.remoteAddress ?? '', 'connected');
    });
    socket.once('data', mark('greeting'));
  }

  /** Logs the line. A step that was never reached has no value. A call that opened no connection (it shared another
   * call's refused login) logs nothing. */
  done(ok: boolean): void {
    const { slot, start, lookup, connect, greeting } = this.at;
    if (start === undefined) return;
    const end = performance.now();
    console.log(JSON.stringify({
      t: new Date().toISOString(),
      event: 'ftp_connect',
      ok,
      host: this.host,
      config_ms: this.configMs === undefined ? undefined : Math.round(this.configMs),
      slot_ms: ms(this.t0, slot),
      login_wait_ms: ms(slot, start),
      lookup_ms: ms(start, lookup),
      connect_ms: ms(lookup ?? start, connect),
      greeting_ms: ms(connect, greeting),
      login_ms: ms(greeting, end), // TLS, login and session settings
      total_ms: ms(this.t0, end), // all of the above except config_ms
      attempts: this.attempts.map(({ address, ms: took, result }) => ({ address, ms: took, result })),
    }));
  }
}

const ms = (from?: number, to?: number) => (from === undefined || to === undefined ? undefined : Math.round(to - from));
