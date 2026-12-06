// Which hackathon each part of the app came from, colour-coded the same way
// in the tab bar, on panels and in the Help page (scripts/gen-help.mjs).
export type Version = 1 | 2 | 3;
export const VERSIONS: Record<Version, { label: string; hex: string; text: string; dot: string }> = {
  1: { label: "v1 · formula", hex: "#38bdf8", text: "text-sky-400", dot: "bg-sky-400" },
  2: { label: "v2 · spread, margin & RFQ vaults", hex: "#f59e0b", text: "text-amber-400", dot: "bg-amber-400" },
  3: { label: "v3 · agents & books", hex: "#e879f9", text: "text-fuchsia-400", dot: "bg-fuchsia-400" },
};
export function VersionBadge({ v }: { v: Version }) {
  return <span className={`ml-2 align-middle rounded px-1.5 py-0.5 text-[10px] font-semibold border border-current ${VERSIONS[v].text}`}>v{v}</span>;
}
