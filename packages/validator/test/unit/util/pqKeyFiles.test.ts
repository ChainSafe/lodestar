import fs from "node:fs";
import http from "node:http";
import {AddressInfo} from "node:net";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {afterAll, beforeAll, describe, expect, it} from "vitest";
import {openPqKeyFile, vrfCacheSize, vrfStateRecordSize, xmssCacheSize} from "../../../src/util/pqKeyFiles.js";

describe("PQ key files", () => {
  const records = Buffer.from(Array.from({length: 15}, (_, i) => i));
  let dir: string;
  let server: http.Server;
  let baseUrl: string;
  let requests = 0;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodestar-pq-key-files-"));
    fs.writeFileSync(path.join(dir, "keys.bin"), records);

    server = http.createServer((req, res) => {
      requests++;
      if (req.url === "/error") {
        res.writeHead(503).end();
        return;
      }
      // Drops the connection after the headers, while the body is read
      if (req.url === "/drop-once" && requests === 1) {
        res.writeHead(206, {"content-length": 5});
        res.write(records.subarray(5, 7));
        setTimeout(() => res.socket?.destroy(), 50);
        return;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
      if (req.url === "/no-ranges" || range === null) {
        res.writeHead(200).end(records);
        return;
      }
      const start = Number(range[1]);
      if (start >= records.length) {
        res.writeHead(416).end();
        return;
      }
      res.writeHead(206).end(records.subarray(start, Math.min(Number(range[2]) + 1, records.length)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, {recursive: true, force: true});
  });

  it("has the sizes of the files of the genesis tool", () => {
    const range = {first: 0, last: 2 ** 20 - 1};
    expect(xmssCacheSize(range)).toBe(2570);
    expect(vrfCacheSize(range)).toBe(40970);
    expect(vrfStateRecordSize(range)).toBe(41008);
  });

  for (const [kind, location] of [
    ["a path", () => path.join(dir, "keys.bin")],
    ["a file URL", () => pathToFileURL(path.join(dir, "keys.bin")).href],
    ["an http URL", () => `${baseUrl}/keys.bin`],
  ] as const) {
    it(`reads the records of ${kind}`, async () => {
      const file = openPqKeyFile(location());
      expect(await file.read(1, 5)).toEqual(new Uint8Array([5, 6, 7, 8, 9]));
      expect(await file.read(0, 5)).toEqual(new Uint8Array([0, 1, 2, 3, 4]));
      expect(await file.read(3, 5), "a record after the end").toBeNull();
      expect(await file.read(2, 6), "a record across the end").toBeNull();
      await file.close();
    });
  }

  it("refuses a server that answers with the whole file", async () => {
    await expect(openPqKeyFile(`${baseUrl}/no-ranges`).read(1, 5)).rejects.toThrow("with status 200");
  });

  it("retries a server error", {timeout: 10_000}, async () => {
    requests = 0;
    await expect(openPqKeyFile(`${baseUrl}/error`).read(1, 5)).rejects.toThrow("with status 503");
    expect(requests).toBe(3);
  });

  it("retries a connection that drops in the body", {timeout: 10_000}, async () => {
    requests = 0;
    expect(await openPqKeyFile(`${baseUrl}/drop-once`).read(1, 5)).toEqual(new Uint8Array([5, 6, 7, 8, 9]));
    expect(requests).toBe(2);
  });

  it("refuses a missing local file", async () => {
    await expect(openPqKeyFile(path.join(dir, "missing.bin")).read(0, 5)).rejects.toThrow("ENOENT");
  });
});
