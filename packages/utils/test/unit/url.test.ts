import {describe, expect, it} from "vitest";
import {toAsciiHttpUrl, toPrintableUrl} from "../../src/url.js";

describe("toAsciiHttpUrl", () => {
  const testCases: {url: string; expected: string | null}[] = [
    {url: "https://platåberget.dev", expected: "https://xn--platberget-45a.dev/"},
    {url: "https://builder.example.com/é?x=1", expected: "https://builder.example.com/%C3%A9?x=1"},
    {url: "https://builder.example.com:8080/path", expected: "https://builder.example.com:8080/path"},
    {url: "ftp://builder.example.com", expected: null},
    {url: "builder.example.com", expected: null},
  ];

  for (const {url, expected} of testCases) {
    it(url, () => {
      expect(toAsciiHttpUrl(url)).toBe(expected);
    });
  }
});

describe("toPrintableUrl", () => {
  const testCases: {url: string; expected: string}[] = [
    {url: "https://user:password@example.com:8080/path?key=1#hash", expected: "https://example.com:8080"},
    {url: "https://example.com:443/path", expected: "https://example.com"},
    {url: "httsp://example.com/path", expected: "httsp://example.com"},
    {url: "localhost:8080/path", expected: "invalid URL"},
    {url: "example.com/path", expected: "invalid URL"},
  ];

  for (const {url, expected} of testCases) {
    it(url, () => {
      expect(toPrintableUrl(url), url).toBe(expected);
    });
  }
});
