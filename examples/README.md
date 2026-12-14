# Examples

Seven small Node apps, each with a different thing going wrong and a request where it goes right.
They are the examples on the landing page, and none of them mentions Pinpoint in its code. Their
database is `db.ts`, a stand-in whose queries each take a few milliseconds, so they show up in a
trace as real ones do.

| Run | App | Works | Goes wrong | What the trace shows |
|---|---|---|---|---|
| `npm run express` | Express | `curl localhost:3000/orders/42` | `curl localhost:3000/orders/7` | a missing order reaches `priceOf` as `null` |
| `npm run hono` | Hono | `curl -X POST localhost:3000/checkout/41` | `curl -X POST localhost:3000/checkout/42` | the payment provider's 402 and its response body |
| `npm run fastify` | Fastify | `curl 'localhost:3000/orders?status=closed'` | `curl 'localhost:3000/orders?status=open'` | one database lookup per order, twenty in a row |
| `npm run koa` | Koa | `curl localhost:3000/cart/41/total` | `curl localhost:3000/cart/42/total` | a 200 with the wrong total, and the coupon that caused it |
| `npm run node` | `node:http` | `curl localhost:3000/me -H 'authorization: Bearer tok_9f2'` | the same with `bearer` in lower case | a 401, and what the session lookup was given |
| `npm run effect` | Effect on `node:http` | `curl localhost:3000/dashboard/u_3` | `curl localhost:3000/dashboard/u_7` | a 200 with a guest's dashboard, and the 503 the fallback hid |
| `npm run worker` | a timer | two ticks in three | every third tick | the rates feed leaves out EUR and the prices are saved as `NaN` |

```sh
npm install
npm run upstream     # in another terminal: the services the Hono, Effect and worker examples call
npm run express      # starts on port 3000 with the recorder loaded
```

Then make both requests, find their numbers in the list, read the one that went wrong, and
compare the two runs:

```sh
curl localhost:3000/orders/42
curl localhost:3000/orders/7
pinpoint list                  # the two requests are traces 2 and 3
pinpoint show                  # the newest trace: the request that went wrong
pinpoint diff 2 3 --values     # what differed, in the order it happened
```

The Next.js example on the landing page is a route handler in a Next.js app (`next dev`), so it
is not in this folder.

`npm run` finds the `pinpoint` command once `usepinpoint` is installed here or globally. This
folder is not part of the workspace, so install it on its own.
