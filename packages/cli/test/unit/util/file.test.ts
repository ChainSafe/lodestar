import fs from "node:fs";
import path from "node:path";
import tmp from "tmp";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {fetch} from "@lodestar/utils";
import {
  downloadFile,
  downloadOrLoadFile,
  readFile,
  toPrintablePathOrUrl,
  writeFile600Perm,
} from "../../../src/util/file.js";

vi.mock("@lodestar/utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lodestar/utils")>()),
  fetch: vi.fn(),
}));

describe("writeFile600Perm", () => {
  let tmpDir: tmp.DirResult;
  let filepath: string;
  let originalUmask: number;

  beforeEach(() => {
    tmpDir = tmp.dirSync({unsafeCleanup: true});
    filepath = path.join(tmpDir.name, "file.txt");
    originalUmask = process.umask(0o022);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.umask(originalUmask);
    tmpDir.removeCallback();
  });

  for (const existing of [false, true]) {
    it.skipIf(process.platform === "win32")(`protects ${existing ? "existing" : "new"} files while writing`, () => {
      if (existing) {
        fs.writeFileSync(filepath, "previous longer contents", {mode: 0o644});
      }
      const writeFileSync = fs.writeFileSync;
      const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
        writeFileSync(file, data, options);
        const stats = typeof file === "number" ? fs.fstatSync(file) : fs.statSync(file);
        expect(stats.mode & 0o777).toBe(0o600);
      });

      writeFile600Perm(filepath, "new", {mode: 0o666});

      expect(writeSpy).toHaveBeenCalledOnce();
      expect(fs.readFileSync(filepath, "utf8")).toBe("new");
      expect(fs.statSync(filepath).mode & 0o777).toBe(0o600);
    });
  }

  it.skipIf(process.platform === "win32")("preserves symlinks and the target inode", () => {
    const target = path.join(tmpDir.name, "target.txt");
    fs.writeFileSync(target, "previous contents", {mode: 0o644});
    fs.symlinkSync(target, filepath);
    const inode = fs.statSync(target).ino;

    writeFile600Perm(filepath, "new");

    expect(fs.lstatSync(filepath).isSymbolicLink()).toBe(true);
    expect(fs.statSync(target).ino).toBe(inode);
    expect(fs.readFileSync(target, "utf8")).toBe("new");
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
  });

  for (const extension of ["json", "yaml", "yml"]) {
    it(`serializes ${extension} objects and creates parent directories`, () => {
      filepath = path.join(tmpDir.name, "nested", `file.${extension}`);
      const value = {name: "test", nested: {value: "123"}};

      writeFile600Perm(filepath, value);

      expect(readFile(filepath)).toEqual(value);
    });
  }

  const encodings: {name: string; options?: fs.WriteFileOptions; encoding: BufferEncoding}[] = [
    {name: "default", encoding: "utf8"},
    {name: "string", options: "utf16le", encoding: "utf16le"},
    {name: "object", options: {encoding: "utf16le"}, encoding: "utf16le"},
  ];
  for (const {name, options, encoding} of encodings) {
    it(`preserves ${name} encoding`, () => {
      const contents = "a secret with unicode: \u00e9";

      writeFile600Perm(filepath, contents, options);

      expect(fs.readFileSync(filepath)).toEqual(Buffer.from(contents, encoding));
    });
  }

  it("preserves append flags", () => {
    fs.writeFileSync(filepath, "first");

    writeFile600Perm(filepath, "second", {flag: "a"});

    expect(fs.readFileSync(filepath, "utf8")).toBe("firstsecond");
  });

  it("preserves exclusive creation flags", () => {
    writeFile600Perm(filepath, "first", {flag: "wx"});

    expect(() => writeFile600Perm(filepath, "second", {flag: "wx"})).toThrow(expect.objectContaining({code: "EEXIST"}));
    expect(fs.readFileSync(filepath, "utf8")).toBe("first");
  });

  it("closes the descriptor without writing if permissions cannot be restricted", () => {
    const openSpy = vi.spyOn(fs, "openSync");
    const writeSpy = vi.spyOn(fs, "writeFileSync");
    const error = new Error("chmod failed");
    vi.spyOn(fs, "fchmodSync").mockImplementation(() => {
      throw error;
    });
    vi.spyOn(fs, "chmodSync").mockImplementation(() => {
      throw error;
    });

    expect(() => writeFile600Perm(filepath, "secret")).toThrow(error);

    expect(writeSpy).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledOnce();
    const fd = openSpy.mock.results[0].value;
    expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({code: "EBADF"}));
    expect(fs.readFileSync(filepath, "utf8")).toBe("");
  });

  it("closes the descriptor if writing fails", () => {
    const openSpy = vi.spyOn(fs, "openSync");
    const error = new Error("write failed");
    vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw error;
    });

    expect(() => writeFile600Perm(filepath, "secret")).toThrow(error);

    expect(openSpy).toHaveBeenCalledOnce();
    const fd = openSpy.mock.results[0].value;
    expect(() => fs.fstatSync(fd)).toThrow(expect.objectContaining({code: "EBADF"}));
  });
});

describe("download errors", () => {
  it("only print the server of the URL", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response(null, {status: 401, statusText: "Unauthorized"}));
    const url = "https://example.com/s3cr3t/state.ssz?key=s3cr3t";
    const error = new Error("Failed to download file from https://example.com: 401 Unauthorized");

    await expect(downloadOrLoadFile(url), "downloadOrLoadFile").rejects.toThrow(error);
    await expect(downloadFile(path.join(tmp.tmpdir, "lodestar-not-downloaded"), url), "downloadFile").rejects.toThrow(
      error
    );
  });
});

describe("toPrintablePathOrUrl", () => {
  const testCases: {value: string; expected: string}[] = [
    {value: "https://user:pa%ss@example.com:8080/key/state.ssz?key=1", expected: "https://example.com:8080"},
    {value: "HTTPS://example.com/key/state.ssz", expected: "https://example.com"},
    {value: "/data/state.ssz", expected: "/data/state.ssz"},
    {value: "C:\\data\\state.ssz", expected: "C:\\data\\state.ssz"},
    {value: "http://%zz/state.ssz", expected: "http://%zz/state.ssz"},
  ];

  for (const {value, expected} of testCases) {
    it(value, () => {
      expect(toPrintablePathOrUrl(value), value).toBe(expected);
    });
  }
});
