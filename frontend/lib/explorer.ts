// Per-chain tx explorer base URLs. Chains absent here (e.g. the local Anvil
// mainnet fork, 31337) have no public explorer, so links are omitted.
export const EXPLORER_TX: Record<number, string> = {
  1:        "https://etherscan.io/tx/",
  11155111: "https://sepolia.etherscan.io/tx/",
  5042002:  "https://testnet.arcscan.app/tx/",
  296:      "https://hashscan.io/testnet/transaction/",
  1301:     "https://sepolia.uniscan.xyz/tx/",
};

export const EXPLORER_ADDRESS: Record<number, string> = {
  1:        "https://etherscan.io/address/",
  11155111: "https://sepolia.etherscan.io/address/",
  5042002:  "https://testnet.arcscan.app/address/",
  296:      "https://hashscan.io/testnet/contract/",
  1301:     "https://sepolia.uniscan.xyz/address/",
};

export function explorerAddressUrl(chainId: number, address: string): string | null {
  const base = EXPLORER_ADDRESS[chainId];
  return base ? base + address : null;
}

// Returns a clickable explorer URL for the tx, or null when the chain has no
// public explorer (callers should fall back to plain text in that case).
export function explorerTxUrl(chainId: number, hash: string): string | null {
  const base = EXPLORER_TX[chainId];
  return base ? base + hash : null;
}
