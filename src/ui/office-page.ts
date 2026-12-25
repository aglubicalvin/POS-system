import { readFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';

/** Where the office pages find the shop's database. The shop key is the till server's own and never goes to a browser. */
export interface OfficeDatabase {
  url: string;
  publicKey: string;
}

const PAGE = new URL('./static/office/index.html', import.meta.url);
const HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };

/**
 * Answers the office's own addresses, and says whether it did. Its scripts and styles are
 * ordinary static files. Nobody has to be known here: the pages hold no data, and the
 * database asks who signs in.
 */
export function serveOffice(database: OfficeDatabase | undefined, url: string, res: ServerResponse): boolean {
  if (url === '/office/' || url === '/office/index.html') {
    res.writeHead(308, { ...HEADERS, location: '/office' }).end();
    return true;
  }
  if (url === '/office') {
    // Scripts only from this server, data only from this shop's database, and in nobody's frame.
    const policy = [
      "default-src 'self'", `connect-src 'self'${database ? ` ${new URL(database.url).origin}` : ''}`, "img-src 'self' data: blob:",
      "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
    ].join('; ');
    res.writeHead(200, { ...HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': policy }).end(readFileSync(PAGE));
    return true;
  }
  if (url === '/office/connection.json') {
    const [status, answer] = database
      ? [200, { url: database.url, publicKey: database.publicKey }]
      : [404, { error: "This till isn't connected to the shop's database yet. On the server PC, run: npm run till:connect" }];
    res.writeHead(status, { ...HEADERS, 'content-type': 'application/json' }).end(JSON.stringify(answer));
    return true;
  }
  return false;
}
