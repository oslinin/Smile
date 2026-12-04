#!/usr/bin/env python3
"""Black-Scholes reference vectors for test/BlackScholes.t.sol.

Regenerate the REF array in test/BlackScholes.t.sol with:

    python3 test/vectors/bs_reference.py

Conventions match src/swapvm/BlackScholes.sol: r = 0, T = seconds / 365 days,
prices in WAD (1e18 = $1). The normal CDF is exact to double precision
(math.erf), so the on-chain Abramowitz-Stegun approximation is measured
against it, not against itself. Puts use their own closed form
K*N(-d2) - S*N(-d1), not put-call parity, so the parity the contract enforces
is checked independently.

Order: for sigma in SIGMAS, for T in TIMES, for K in STRIKES: call, put.
"""
import math

SPOT = 3000
STRIKES = [1500, 2400, 2800, 3000, 3150, 3300, 3600, 6000]
TIMES = [3600, 86400, 7 * 86400, 30 * 86400, 365 * 86400]  # 1h, 1d, 7d, 30d, 365d
SIGMAS = ["0.2", "0.8", "1.5"]
YEAR = 365 * 86400


def ncdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def bs(s: float, k: float, t_sec: int, sigma: float) -> tuple[float, float]:
    t = t_sec / YEAR
    v = sigma * math.sqrt(t)
    d1 = (math.log(s / k) + 0.5 * v * v) / v
    d2 = d1 - v
    call = s * ncdf(d1) - k * ncdf(d2)
    put = k * ncdf(-d2) - s * ncdf(-d1)
    return call, put


def wad(x: float) -> int:
    return max(0, int(round(x * 1e18)))


def main() -> None:
    out = []
    for sig in SIGMAS:
        for t in TIMES:
            for k in STRIKES:
                c, p = bs(SPOT, k, t, float(sig))
                out.append(f"        {wad(c)}, // call K={k} T={t}s sigma={sig}")
                out.append(f"        {wad(p)}, // put  K={k} T={t}s sigma={sig}")
    print(f"// {len(out)} values")
    print("\n".join(out))


if __name__ == "__main__":
    main()
