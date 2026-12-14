import fs from "node:fs";
import path from "node:path";
import tmp from "tmp";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {KeymanagerApiMethods} from "@lodestar/api/keymanager/server";
import {config} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {KeymanagerRestApiServer, apiTokenFileName} from "../../../../../src/cmds/validator/keymanager/server.js";
import {YargsError} from "../../../../../src/util/index.js";

describe("KeymanagerRestApiServer", () => {
  let tmpDir: tmp.DirResult;
  let tokenFile: string;
  let server: KeymanagerRestApiServer | undefined;

  beforeEach(() => {
    tmpDir = tmp.dirSync({unsafeCleanup: true});
    tokenFile = path.join(tmpDir.name, apiTokenFileName);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    tmpDir.removeCallback();
  });

  function createServer(): KeymanagerRestApiServer {
    return new KeymanagerRestApiServer(
      {isAuthEnabled: true, tokenDir: tmpDir.name},
      {config, logger: testLogger(), api: {} as KeymanagerApiMethods, metrics: null}
    );
  }

  it("generates a new token if the token file does not exist", async () => {
    server = createServer();

    const token = fs.readFileSync(tokenFile, "utf8");
    expect(token).toMatch(/^api-token-0x[0-9a-f]{64}$/);

    const unauthorized = await server["server"].inject({method: "GET", url: "/eth/v1/keystores"});
    expect(unauthorized.statusCode).toBe(401);
    const authorized = await server["server"].inject({
      method: "GET",
      url: "/eth/v1/keystores",
      headers: {authorization: `Bearer ${token}`},
    });
    expect(authorized.statusCode).not.toBe(401);
  });

  for (const content of ["", " \n"]) {
    it(`throws if the token file contains ${JSON.stringify(content)}`, () => {
      fs.writeFileSync(tokenFile, content);

      expect(() => createServer()).toThrow(YargsError);
      expect(fs.readFileSync(tokenFile, "utf8")).toBe(content);
    });
  }
});
