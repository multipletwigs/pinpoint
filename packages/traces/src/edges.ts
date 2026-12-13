import diagnostics from "node:diagnostics_channel";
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
  response?: { statusCode: number };
  error?: unknown;
}
interface HttpClientMessage {
  request: ClientRequest;
  response?: IncomingMessage;
}
interface HttpServerMessage {
  request: IncomingMessage;
  response: ServerResponse;
}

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

  on<UndiciMessage>("undici:request:create", ({ request }) =>
    start(request, { kind: "fetch", method: request.method, url: `${request.origin}${request.path}`, t0: now() }),
  );
  on<UndiciMessage>("undici:request:headers", ({ request, response }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    edge.status = response?.statusCode;
    edge.tHeaders = now();
  });
  on<UndiciMessage>("undici:request:trailers", ({ request }) => {
    const edge = edgeOf.get(request);
    if (edge) edge.tEnd = now();
  });
  on<UndiciMessage>("undici:request:error", ({ request, error }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    edge.error = String((error as { message?: unknown } | undefined)?.message ?? error);
    edge.tEnd = now();
  });

  on<HttpClientMessage>("http.client.request.start", ({ request }) =>
    start(request, { kind: "http", method: request.method, url: `${request.protocol}//${request.host}${request.path}`, t0: now() }),
  );
  on<HttpClientMessage>("http.client.response.finish", ({ request, response }) => {
    const edge = edgeOf.get(request);
    if (!edge) return;
    edge.status = response?.statusCode;
    edge.tEnd = now();
  });

  const inboundOf = new WeakMap<object, InboundHandle>();
  on<HttpServerMessage>("http.server.request.start", ({ request }) => {
    inboundOf.set(request, runtime.beginInbound({ method: request.method ?? "?", url: request.url ?? "" }));
  });
  on<HttpServerMessage>("http.server.response.finish", ({ request, response }) => {
    const handle = inboundOf.get(request);
    if (handle) runtime.setStatus(handle, response.statusCode);
  });
}
