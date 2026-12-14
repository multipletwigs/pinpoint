import { createServer } from "node:http";
const sessions = new Map([["tok_9f2", { id: "u_1", name: "Ada" }]]);
const profile = (user: { id: string; name: string }) => user;
createServer((req, res) => {
  const user = authenticate(req.headers.authorization);
  if (!user) return res.writeHead(401).end();
  res.end(JSON.stringify(profile(user)));
}).listen(3000, () => console.log("listening on http://localhost:3000"));

function authenticate(header?: string) {
  const token = header?.replace("Bearer ", "");
  return token ? verify(token) : null;
}

function verify(token: string) {
  return sessions.get(token) ?? null;
}
