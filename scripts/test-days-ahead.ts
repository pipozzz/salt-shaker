/*
 * With TEST_DAYS_AHEAD=n, the unit tests run with the clock that many days ahead, still ticking
 * (npm run test:later). A test that passes today but fails then depends on today's date: its
 * fixtures fall out of a retention window, say. Without the variable, this does nothing.
 */
const ahead = Number(process.env.TEST_DAYS_AHEAD ?? 0) * 86400_000

if (ahead) {
  const RealDate = Date
  class LaterDate extends RealDate {
    constructor(...args: [] | ConstructorParameters<DateConstructor>) {
      if (args.length === 0) super(RealDate.now() + ahead)
      else super(...(args as [string | number | Date]))
    }
    static now() {
      return RealDate.now() + ahead
    }
  }
  globalThis.Date = LaterDate as DateConstructor
}
