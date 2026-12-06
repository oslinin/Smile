// The quote board: the open interface takers and other agents read. It
// serves only the agent's current signed quotes, never keys or internals.

import { createServer } from "node:http";

import { quoteToJson } from "./quotes.mjs";

export function startBoard(port, getState) {
  const server = createServer((req, res) => {
    if (req.method === "GET" && (req.url === "/quotes" || req.url === "/")) {
      const { agent, lp, rfq, chainId, quotes, bids = [], venue, book, writer } = getState();
      const now = Math.floor(Date.now() / 1000);
      const live = quotes.filter((q) => Number(q.quote.ttl) > now);
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" });
      res.end(JSON.stringify({ agent, lp, rfq, chainId, venue, book, writer, quotes: live.map((q) => ({ ...q, quote: quoteToJson(q.quote) })), bids: bids.filter((b) => Number(b.bid.ttl) > now).map((b) => ({ ...b, bid: quoteToJson(b.bid) })) }));
      return;
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}
