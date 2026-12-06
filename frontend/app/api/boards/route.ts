// The agents' quote boards, for the Buy · best price screen. An agent serves its live
// signed quotes over HTTP (agents/lib/board.mjs); this route fetches them server-side
// so the browser needs no direct access. AGENT_BOARDS lists board URLs (comma-separated);
// the default is the local demo's three boards. A deployed app sees only boards it can reach.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BOARDS = (process.env.AGENT_BOARDS ?? "http://127.0.0.1:8601/quotes,http://127.0.0.1:8602/quotes,http://127.0.0.1:8603/quotes").split(",").filter(Boolean);

export async function GET() {
  const boards = await Promise.all(BOARDS.map(async (url) => {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500), cache: "no-store" });
      return r.ok ? { url, ...(await r.json()) } : null;
    } catch { return null; } // board not running: skip it
  }));
  return Response.json({ boards: boards.filter(Boolean) });
}
