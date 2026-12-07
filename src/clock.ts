/** Virtual time in minutes, shared by the mock services and the connector so a 60-minute scenario runs in seconds. */
export class Clock {
  constructor(private t = 0) {}
  now(): number {
    return this.t;
  }
  set(min: number): void {
    if (min < this.t) throw new Error(`clock cannot go back from ${this.t} to ${min}`);
    this.t = min;
  }
  /** Waiting (for a Retry-After or a backoff) moves the clock forward. */
  sleepSeconds(s: number): void {
    this.t += s / 60;
  }
}
