/**
 * MCP Microtools — a dependency-light stdio server for small, deterministic tasks.
 * Run with `npm install && npm start`, or add `node /path/to/index.js` to an MCP
 * client's stdio server configuration. Exposes JSON, URL, Base64, hash, and
 * timestamp tools; it does not access files or call external services.
 */
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const MAX_TEXT = 1_000_000;
const annotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
};

function result(value) {
  return {
    content: [{
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2)
    }]
  };
}

function failure(error) {
  return {
    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
    isError: true
  };
}

function register(server, name, config, handler) {
  server.registerTool(name, { ...config, annotations }, async (args) => {
    try {
      return result(await handler(args));
    } catch (error) {
      return failure(error);
    }
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON: ${error.message}`);
  }
}

function parseJsonPath(path) {
  if (path === "" || path === "$") return [];
  if (path.startsWith("$") && !path.startsWith("$.") && !path.startsWith("$[")) {
    throw new Error("A JSON path starting with $ must use $.key or $[index].");
  }
  let input = path.startsWith("$") ? path.slice(1) : path;
  if (input.startsWith(".")) {
    input = input.slice(1);
    if (input.length === 0) throw new Error("JSON path must include a key after the root.");
  }
  const parts = [];
  let index = 0;

  while (index < input.length) {
    if (input[index] === ".") {
      index += 1;
      if (index === input.length) throw new Error("JSON path cannot end with a dot.");
    }

    if (input[index] === "[") {
      const close = input.indexOf("]", index + 1);
      if (close < 0) throw new Error("Unclosed bracket in JSON path.");
      const token = input.slice(index + 1, close);
      if (!/^\d+$/.test(token)) {
        throw new Error("Bracket notation supports array indexes only; use dot notation for object keys.");
      }
      parts.push(Number(token));
      index = close + 1;
    } else {
      const match = /^[A-Za-z_$][\w$-]*/.exec(input.slice(index));
      if (!match) throw new Error(`Invalid JSON path near: ${input.slice(index)}`);
      parts.push(match[0]);
      index += match[0].length;
    }

    if (index < input.length && input[index] !== "." && input[index] !== "[") {
      throw new Error(`Invalid JSON path near: ${input.slice(index)}`);
    }
  }

  return parts;
}

function createServer() {
  const server = new McpServer({ name: "mcp-microtools", version: "1.0.0" });

  register(server, "json_format", {
    description: "Validate and pretty-print a JSON string.",
    inputSchema: {
      json: z.string().max(MAX_TEXT).describe("JSON text to validate and format."),
      indent: z.number().int().min(0).max(8).default(2).describe("Indent width from 0 to 8 spaces.")
    }
  }, ({ json, indent }) => JSON.stringify(parseJson(json), null, indent));

  register(server, "json_query", {
    description: "Read a value from JSON using a simple path such as user.name or items[0].id.",
    inputSchema: {
      json: z.string().max(MAX_TEXT).describe("JSON text to inspect."),
      path: z.string().max(512).describe("Dot keys and numeric array indexes; $ or an empty path selects the root.")
    }
  }, ({ json, path }) => {
    let value = parseJson(json);
    for (const part of parseJsonPath(path)) {
      if (value === null || typeof value !== "object" || !Object.hasOwn(value, part)) {
        throw new Error(`Path not found: ${path}`);
      }
      value = value[part];
    }
    return value;
  });

  register(server, "url_parse", {
    description: "Parse an absolute URL into its components and query parameters.",
    inputSchema: {
      url: z.string().min(1).max(4096).describe("Absolute URL, for example https://example.com/search?q=mcp.")
    }
  }, ({ url }) => {
    const parsed = new URL(url);
    const query = Object.create(null);
    for (const [key, value] of parsed.searchParams) {
      if (Object.hasOwn(query, key)) {
        query[key] = Array.isArray(query[key]) ? [...query[key], value] : [query[key], value];
      } else {
        query[key] = value;
      }
    }
    return {
      href: parsed.href,
      origin: parsed.origin,
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      query
    };
  });

  register(server, "url_build", {
    description: "Set, append, or remove query parameters on an absolute URL.",
    inputSchema: {
      url: z.string().min(1).max(4096).describe("Base absolute URL; existing query parameters are retained unless overwritten."),
      params: z.record(z.string(), z.union([z.string(), z.array(z.string()), z.null()])).describe("Query values to set; arrays create repeated keys and null removes a key.")
    }
  }, ({ url, params }) => {
    const parsed = new URL(url);
    for (const [key, value] of Object.entries(params)) {
      parsed.searchParams.delete(key);
      if (value === null) continue;
      for (const item of Array.isArray(value) ? value : [value]) parsed.searchParams.append(key, item);
    }
    return parsed.toString();
  });

  register(server, "base64_encode", {
    description: "Encode UTF-8 text as Base64 or URL-safe Base64.",
    inputSchema: {
      text: z.string().max(MAX_TEXT).describe("Text to encode as UTF-8."),
      url_safe: z.boolean().default(false).describe("Use the URL-safe alphabet and omit padding.")
    }
  }, ({ text, url_safe }) => Buffer.from(text, "utf8").toString(url_safe ? "base64url" : "base64"));

  register(server, "base64_decode", {
    description: "Decode Base64 text as UTF-8, rejecting malformed data and invalid UTF-8.",
    inputSchema: {
      encoded: z.string().max(1_500_000).describe("Base64 text to decode."),
      url_safe: z.boolean().default(false).describe("Expect the URL-safe alphabet.")
    }
  }, ({ encoded, url_safe }) => {
    const alphabet = url_safe ? /^[A-Za-z0-9_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/;
    const unpadded = encoded.replace(/=+$/, "");
    if (!alphabet.test(encoded) || unpadded.length % 4 === 1 || (encoded.includes("=") && encoded.length % 4 !== 0)) {
      throw new Error("Invalid Base64. Check the selected alphabet and padding.");
    }
    const padded = unpadded + "=".repeat((4 - unpadded.length % 4) % 4);
    const bytes = Buffer.from(padded, url_safe ? "base64url" : "base64");
    const canonical = bytes.toString(url_safe ? "base64url" : "base64").replace(/=+$/, "");
    if (canonical !== unpadded) throw new Error("Invalid Base64 encoding.");
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("Decoded data is not valid UTF-8 text.");
    }
  });

  register(server, "text_hash", {
    description: "Return a hexadecimal SHA-256 or SHA-512 digest of UTF-8 text.",
    inputSchema: {
      text: z.string().max(MAX_TEXT).describe("Text to hash as UTF-8."),
      algorithm: z.enum(["sha256", "sha512"]).default("sha256").describe("Digest algorithm.")
    }
  }, ({ text, algorithm }) => createHash(algorithm).update(text, "utf8").digest("hex"));

  register(server, "timestamp_convert", {
    description: "Convert an ISO date or Unix timestamp to ISO 8601, seconds, and milliseconds.",
    inputSchema: {
      value: z.string().min(1).max(128).describe("ISO 8601 date or numeric Unix timestamp."),
      numeric_unit: z.enum(["seconds", "milliseconds"]).default("seconds").describe("Unit used when value is numeric.")
    }
  }, ({ value, numeric_unit }) => {
    const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value);
    const milliseconds = numeric
      ? Number(value) * (numeric_unit === "seconds" ? 1000 : 1)
      : Date.parse(value);
    const date = new Date(milliseconds);
    if (!Number.isFinite(milliseconds) || Number.isNaN(date.getTime())) {
      throw new Error("Invalid date or Unix timestamp. Use ISO 8601 or a numeric timestamp.");
    }
    return {
      iso: date.toISOString(),
      unix_seconds: date.getTime() / 1000,
      unix_milliseconds: date.getTime()
    };
  });

  return server;
}

void serveStdio(createServer);
