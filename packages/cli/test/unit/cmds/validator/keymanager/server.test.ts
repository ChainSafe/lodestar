import fs from "node:fs";
import path from "node:path";
import tmp from "tmp";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {KeymanagerApiMethods} from "@lodestar/api/keymanager/server";
import {config} from "@lodestar/config/default";
import {testLogger} from "@lodestar/logger/test-utils";
import {KeymanagerRestApiServer, apiTokenFileName} from "../../../../../src/cmds/validator/keymanager/server.js";

describe("KeymanagerRestApiServer", () => {
  let tmpDir: tmp.DirResult;
  let server: KeymanagerRestApiServer | undefined;

  beforeEach(() => {
    tmpDir = tmp.dirSync({unsafeCleanup: true});
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    tmpDir.removeCallback();
  });

  for (const content of ["", " \n"]) {
    it(`generates a new token if the token file contains ${JSON.stringify(content)}`, async () => {
      const tokenFile = path.join(tmpDir.name, apiTokenFileName);
      fs.writeFileSync(tokenFile, content);

      server = new KeymanagerRestApiServer(
        {isAuthEnabled: true, tokenDir: tmpDir.name},
        {config, logger: testLogger(), api: {} as KeymanagerApiMethods, metrics: null}
      );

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
  }
});
