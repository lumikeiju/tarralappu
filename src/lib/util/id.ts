export function newId(): string {
  return crypto.randomUUID();
}

/** Keep the slight tilt of a sticky note stable across renders and reloads. */
export function noteRotation(id: string): number {
  let hash = 5381;
  for (let i = 0; i < id.length; i++) {
    hash = (((hash << 5) + hash) ^ id.charCodeAt(i)) >>> 0;
  }
  return ((hash % 15) - 7) * 0.14;
}
