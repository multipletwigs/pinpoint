# Examples

Seven small Node apps, each with a different thing going wrong. They are the examples on the
landing page, and none of them mentions Pinpoint in its code.

| Run | App | Request | What the trace shows |
|---|---|---|---|
| `npm run express` | Express | `curl localhost:3000/orders/7` | a missing order reaches `priceOf` as `null` |
| `npm run hono` | Hono | `curl -X POST localhost:3000/checkout -d '{"customer":"cus_9","total":5997}'` | the payment provider's 402 and its response body |
| `npm run fastify` | Fastify | `curl localhost:3000/orders` | one database lookup per order, twenty in a row |
| `npm run koa` | Koa | `curl localhost:3000/cart/42/total` | a 200 with the wrong total, and the coupon that caused it |
| `npm run node` | `node:http` | `curl localhost:3000/me -H 'authorization: bearer tok_9f2'` | a 401, and the header `authenticate` was given |
| `npm run effect` | Effect on `node:http` | `curl localhost:3000/dashboard/u_7` | a 200 with a guest's dashboard, and the 503 the fallback hid |
| `npm run worker` | a timer | none: wait ten seconds | a `[background]` trace with the request it made |

```sh
npm install
npm run upstream     # in another terminal: the services the Hono, Effect and worker examples call
npm run express      # starts on port 3000 with the recorder loaded
curl localhost:3000/orders/7
pinpoint list
pinpoint show
```

The Next.js example on the landing page is a route handler in a Next.js app (`next dev`), so it
is not in this folder.

`npm run` finds the `pinpoint` command once `usepinpoint` is installed here or globally. This
folder is not part of the workspace, so install it on its own.
