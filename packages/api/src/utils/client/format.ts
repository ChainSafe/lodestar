import {stringify as queryStringStringify} from "qs";

/**
 * Ethereum Beacon API requires the query with format:
 * - arrayFormat: repeat `topic=topic1&topic=topic2`
 */
export function stringifyQuery(query: unknown): string {
  return queryStringStringify(query, {arrayFormat: "repeat"});
}

/**
 * TODO: Optimize, two regex is a bit wasteful
 */
export function urlJoin(...args: string[]): string {
  return (
    args
      .join("/")
      .replace(/([^:]\/)\/+/g, "$1")
      // Remove duplicate slashes in the front
      .replace(/^(\/)+/, "/")
  );
}

/**
 * Appends `path` to the path of `baseUrl` and `query` to its query, so a query in `baseUrl` (e.g. an API key)
 * stays in the query instead of ending up in front of `path`
 */
export function joinBaseUrl(baseUrl: string, path: string, query?: string): URL {
  const url = new URL(baseUrl);
  url.pathname = urlJoin(url.pathname, path);
  if (query) {
    url.search = url.search ? `${url.search}&${query}` : query;
  }
  return url;
}
