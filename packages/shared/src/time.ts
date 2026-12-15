/** 24-hour accounting epochs aligned to 00:00 UTC. */

export const EPOCH_SECONDS = 86_400;

/** Epoch id = UTC day number since Unix epoch (e.g. 20442). */
export function epochIdAt(unixMs: number = Date.now()): number {
  return Math.floor(unixMs / 1000 / EPOCH_SECONDS);
}

export function epochStartMs(epochId: number): number {
  return epochId * EPOCH_SECONDS * 1000;
}

export function epochEndMs(epochId: number): number {
  return (epochId + 1) * EPOCH_SECONDS * 1000;
}

export function msUntilNextEpoch(nowMs: number = Date.now()): number {
  return epochEndMs(epochIdAt(nowMs)) - nowMs;
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function nowMs(): number {
  return Date.now();
}
