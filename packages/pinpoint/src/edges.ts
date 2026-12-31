import diagnostics from "node:diagnostics_channel";
import zlib from "node:zlib";
import type { ClientRequest, IncomingMessage, ServerResponse } from "node:http";
import type { InboundHandle, Runtime } from "./runtime.ts";
import type { Edge } from "./types.ts";

// Message shapes of Node's built-in channels (only the fields read here).
interface UndiciRequest {
  method: string;
  origin: string;
  path: string;
}
interface UndiciMessage {
  request: UndiciRequest;
  /** `headers` is the raw list: name, value, name, value. */
  response?: { statusCode: number; headers?: readonly (Buffer | string)[] };
  chunk?: Buffer | string;
  error?: unknown;
}

/** How many characters of each request and response body a trace keeps. */
const BODY_CHARS = 64 * 1024;
/** Raw bytes kept while a body is in flight; a compressed body may expand past BODY_CHARS and is then cut. */
const BODY_BYTES = 64 * 1024;

/** The first bytes of a body, copied as its chunks pass by. The app's stream is never read. */
class BodyCapture {
  private readonly parts: Buffer[] = [];
  private size = 0;
  total = 0;
  encoding = "";

  add(chunk: Buffer | string | undefined): void {
    if (chunk === undefined) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    this.total += bytes.length;
    const room = BODY_BYTES - this.size;
    if (room <= 0) return;
    // A copy, so the socket's larger read buffer is not kept alive.
    const part = Buffer.from(bytes.subarray(0, room));
    this.parts.push(part);
    this.size += part.length;
  }

  text(): string | undefined {
    if (!this.total) return undefined;
    let bytes = Buffer.concat(this.parts);
    const partial = { finishFlush: zlib.constants.Z_SYNC_FLUSH };
    try {
      if (this.encoding === "gzip" || this.encoding === "x-gzip") bytes = zlib.gunzipSync(bytes, partial);
      else if (this.encoding === "deflate") bytes = zlib.inflateSync(bytes, partial);
      else if (this.encoding === "br") bytes = zlib.brotliDecompressSync(bytes, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH });
      else if (this.encoding && this.encoding !== "identity") return `(${this.total} bytes, ${this.encoding})`;
    } catch {
      return `(${this.total} bytes, ${this.encoding}, could not be read)`;
    }
    const text = bytes.toString("utf8");
    return text.length > BODY_CHARS || this.total > this.size ? `${text.slice(0, BODY_CHARS)}…` : text;
  }
}

/** `method` from a JSON-RPC request body, or the methods of a batch. */
function rpcMethod(body: string | undefined): string | undefined {
  if (!body || (body[0] !== "{" && body[0] !== "[") || !body.includes('"jsonrpc"')) return undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    const methods = (Array.isArray(parsed) ? parsed : [parsed]).map((call) => (call as { method?: unknown } | null)?.method);
    if (!methods.length || !methods.every((m): m is string => typeof m === "string")) return undefined;
    const unique = [...new Set(methods)];
    return unique.length > 4 ? `${unique.slice(0, 4).join(",")},…` : unique.join(",");
  } catch {
    // A body cut at BODY_CHARS is not valid JSON; the method is near its start.
    return /"method"\s*:\s*"([^"]+)"/.exec(body)?.[1];
  }
}
interface HttpClientMessage {
  request: ClientRequest;
  response?: IncomingMessage;
  error?: unknown;
}
interface HttpServerMessage {
  request: IncomingMessage;
  response: ServerResponse;
}

/**
 * Where a `node:http` request went. A ClientRequest does not say its port, except in the Host header
 * Node writes itself. A Host the app set may name another place, so then the port is the `port` of
 * the connection, once there is one.
 */
function urlOf(request: ClientRequest, port?: number): string {
  const host = request.host.includes(":") && !request.host.startsWith("[") ? `[${request.host}]` : request.host;
  // Node writes "Host"; a header passed on from an incoming request is "host".
  const header = request.getRawHeaderNames().includes("Host") ? String(request.getHeader("host")) : "";
  const standard = request.protocol === "https:" ? 443 : 80;
  const authority = header === host || header.startsWith(`${host}:`) ? header : port && port !== standard ? `${host}:${port}` : host;
  return `${request.protocol}//${authority}${request.path}`;
}

interface NetError {
  message?: unknown;
  port?: number;
  /** One per address tried, when a name has several. The message of the whole is then empty. */
  errors?: NetError[];
}
const errorText = (error: unknown): string => {
  const { message, errors } = (error ?? {}) as NetError;
  return String(message || errors?.map((e) => e.message).join(", ") || error);
};

const on = <T>(channel: string, handler: (message: T) => void): void =>
  diagnostics.subscribe(channel, (message) => handler(message as T));

/** Subscribes to Node's I/O channels: incoming requests start a trace, outgoing ones attach to the current call. */
export function installEdges(runtime: Runtime): void {
  const now = (): number => performance.now();
  const edgeOf = new WeakMap<object, Edge>();
  const start = (key: object, edge: Edge): void => {
    edgeOf.set(key, edge);
    runtime.addEdge(edge);
  };
  const fail = (edge: Edge, error: unknown): void => {
    edge.error = errorText(error);
    edge.tEnd = now();
  };

  on<UndiciMessage>("undici:request:create", ({ request }) =>
    start(request, { kind: "fetch", method: request.method, url: `${request.origin}${request.path}`, t0: now() }),
  );
  const sentOf = new WeakMap<object, BodyCapture>();
  const receivedOf = new WeakMap<object, BodyCapture>();
  const capture = (map: WeakMap<object, BodyCapture>, request: object): BodyCapture => {
    let body = map.get(request);
    if (!body) map.set(request, (body = new BodyCapture()));
    return body;
  };
  /** Turns what was captured so far into text on the edge. Runs when the request body is sent and when the response ends. */
  const settle = (request: object, edge: Edge): void => {
    const sent = sentOf.get(request)?.text();
    if (sent !== undefined) {
      edge.reqBody = sent;
      const rpc = rpcMethod(sent);
      if (rpc) edge.rpc = rpc;
    }
    const received = receivedOf.get(request)?.text();
    if (received !== undefined) edge.resBody = received;
  };

  on<UndiciMessage>("undici:request:bodyChunkSent", ({ request, chunk }) => {
    if (edgeOf.has(request)) capture(sentOf, request).add(chunk);
  });
  on<UndiciMessage>("undici:request:bodySent", ({ request }) => {
    const edge = edgeOf.get(request);
    if (edge) settle(request, edge);
  });
  on<UndiciMessage>("undici:request:headers", ({ request, response }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    edge.status = response?.statusCode;
    edge.tHeaders = now();
    const headers = response?.headers ?? [];
    for (let i = 0; i + 1 < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === "content-encoding") capture(receivedOf, request).encoding = String(headers[i + 1]).trim().toLowerCase();
    }
  });
  on<UndiciMessage>("undici:request:bodyChunkReceived", ({ request, chunk }) => {
    if (edgeOf.has(request)) capture(receivedOf, request).add(chunk);
  });
  on<UndiciMessage>("undici:request:trailers", ({ request }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    edge.tEnd = now();
    settle(request, edge);
  });
  on<UndiciMessage>("undici:request:error", ({ request, error }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    fail(edge, error);
    settle(request, edge);
  });

  on<HttpClientMessage>("http.client.request.start", ({ request }) =>
    start(request, { kind: "http", method: request.method, url: urlOf(request), t0: now() }),
  );
  on<HttpClientMessage>("http.client.response.finish", ({ request, response }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    edge.url = urlOf(request, request.socket?.remotePort);
    edge.status = response?.statusCode;
    edge.tEnd = now();
    // Published when the headers are in. A body that is then cut off may be an error on the response only.
    response?.once("close", () => {
      if (response.errored && !edge.error) fail(edge, response.errored);
    });
  });
  on<HttpClientMessage>("http.client.request.error", ({ request, error }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    const { port, errors } = (error ?? {}) as NetError;
    edge.url = urlOf(request, port ?? errors?.[0]?.port ?? request.socket?.remotePort);
    fail(edge, error);
  });

  const inboundOf = new WeakMap<object, InboundHandle>();
  on<HttpServerMessage>("http.server.request.start", ({ request, response }) => {
    const handle = runtime.beginInbound({ method: request.method ?? "?", url: request.url ?? "" });
    inboundOf.set(request, handle);
    // A connection that closes before the response finishes still ends the request.
    response.once("close", () => runtime.endInbound(handle, response.writableFinished ? response.statusCode : undefined));
  });
  on<HttpServerMessage>("http.server.response.finish", ({ request, response }) => {
    const handle = inboundOf.get(request);
    if (handle) runtime.endInbound(handle, response.statusCode);
  });
}
