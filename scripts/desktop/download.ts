// One file from the network for the build. A build makes a dozen downloads from three hosts; one dropped connection must
// not end it. On GitHub's Mac the first download after the compile steps failed twice out of two ("other side closed"):
// probably a kept connection that the server closed while the build was busy; not reproduced on Linux.
// Only what may pass by itself is tried again: a broken connection, 429 and 5xx. The caller checks the hash.
const WAITS = [2_000, 10_000, 30_000];

export async function download(url: string, waits = WAITS, say: (m: string) => void = console.log): Promise<Buffer> {
  for (let n = 0; ; n++) {
    let problem: string;
    try {
      const r = await fetch(url);
      if (r.ok) return Buffer.from(await r.arrayBuffer());
      await r.body?.cancel();
      problem = `HTTP ${r.status}`;
      if (r.status !== 429 && r.status < 500) n = waits.length;
    } catch (e) {
      const { message, cause } = e as Error;
      problem = cause instanceof Error ? `${message} (${cause.message})` : message;
    }
    const wait = waits[n];
    if (wait === undefined) throw new Error(`${url}: ${problem}`);
    say(`${url}: ${problem}, trying again in ${wait / 1000} s`);
    await new Promise((done) => setTimeout(done, wait));
  }
}
