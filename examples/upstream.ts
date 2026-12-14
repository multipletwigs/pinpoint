// The other services the examples call: a payment provider that declines, an exchange-rate feed,
// and a users and orders service whose orders are down.
import { createServer } from "node:http";

createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/charges") res.writeHead(402).end('{"error":"card_declined"}');
  else if (req.url === "/latest") res.end('{"EUR":0.92,"GBP":0.79}');
  else if (req.url === "/users/u_7") res.end('{"id":"u_7","name":"Ada"}');
  else if (req.url === "/orders/u_7") res.writeHead(503).end('{"error":"orders database is restarting"}');
  else res.writeHead(404).end("{}");
}).listen(4000, () => console.log("upstream on http://localhost:4000"));
