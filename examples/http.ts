// A small HTTP client for the Effect example: a response that is not 2xx is a failure.
import { Effect } from "effect";

export const getJson = (url: string) =>
  Effect.tryPromise(async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${res.status} from ${new URL(url).pathname}`);
    return res.json();
  });
