import { useBlock } from "wagmi";

/** Seconds on the chain's clock, not the browser's. Anvil runs ahead of the
 *  wall clock once local.sh's seeded tape moves time, so a quote ttl from
 *  Date.now() would already be expired on-chain. Returns a function so callers
 *  read it at click time. */
export function useChainNow(): () => number {
  const { data: block } = useBlock({ watch: true });
  return () => {
    const wall = Math.floor(Date.now() / 1000);
    return block ? Math.max(wall, Number(block.timestamp)) : wall;
  };
}
