import { createServer } from "node:http";
import { countOrders, findSession, getUser, type User } from "./db.ts";
createServer(async (req, res) => {
  const user = await authenticate(req.headers.authorization);
  if (!user) return res.writeHead(401).end();
  res.end(JSON.stringify(await profile(user)));
}).listen(Number(process.env.PORT ?? 3000), () => console.log("listening on http://localhost:3000"));

async function authenticate(header?: string) {
  const token = header?.replace("Bearer ", "");
  return token ? verify(token) : null;
}

async function verify(token: string) {
  const session = await findSession(token);
  return session ? getUser(session.userId) : null;
}

async function profile(user: User) {
  return { ...user, orders: await countOrders(user.id) };
}
