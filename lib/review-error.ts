export class ReviewError extends Error {
  // `latestOpensAt`: the opening time of the newest Jupiter Forecast BTC 15-minute market. It is set only on the
  // error that reports a window without one, and only when that market opened at least 1 800 s earlier.
  constructor(public readonly status: number, message: string, public readonly retryAfter?: number,
    public readonly latestOpensAt?: number) {
    super(message);
  }
}
