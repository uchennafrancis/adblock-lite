// Serves tests/fixtures on http://127.0.0.1:8080 so the content script runs on the test page.
// (Content scripts do not run on file:// pages, and "localhost" cannot be allowlisted.)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const HOST = "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8080);
const ROOT = resolve("tests/fixtures");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

createServer(async (request, response) => {
  try {
    const { pathname } = new URL(request.url, `http://${HOST}`);
    const file = resolve(ROOT, `.${decodeURIComponent(pathname === "/" ? "/test-page.html" : pathname)}`);
    if (!file.startsWith(ROOT + sep)) {
      response.writeHead(403).end("Forbidden");
      return;
    }
    const body = await readFile(file);
    response.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404).end("Not found");
  }
}).listen(PORT, HOST, () => console.log(`ClearShield test page: http://${HOST}:${PORT}/`));
