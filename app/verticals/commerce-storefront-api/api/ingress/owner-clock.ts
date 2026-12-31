/**
 * The owners' clock (their one database) as this process can know it: never by comparing it with the clock of this
 * process, which may stand minutes away, but by the exchanges that carried an owner's instant. An instant named between
 * a dispatch and a receipt bounds how far the two clocks stand apart, and every later instant must agree with the bounds
 * of the earlier ones. A lifetime an owner stated is then counted from the dispatch, so no distance between the clocks
 * refuses a fresh answer or prolongs an old one.
 */
export class OwnerClock {
  private least = Number.NEGATIVE_INFINITY;
  private most = Number.POSITIVE_INFINITY;
  /** The latest instant an owner has named: the owners have reached it, so it may be named back to any of them. */
  reached = Number.NEGATIVE_INFINITY;

  copy() {
    const copied = new OwnerClock();
    copied.join(this);
    return copied;
  }

  join(other: OwnerClock) {
    this.least = Math.max(this.least, other.least);
    this.most = Math.min(this.most, other.most);
    this.reached = Math.max(this.reached, other.reached);
  }

  /** Whether an owner can have named `instant` within this exchange, given every instant named before. */
  observes(instant: number, dispatchedAt: number, receivedAt: number) {
    const least = Math.max(this.least, instant - receivedAt);
    const most = Math.min(this.most, instant - dispatchedAt);
    // Both clocks are read in whole milliseconds, so bounds that touch may read one apart.
    if (!(dispatchedAt <= receivedAt && least <= most + 1)) {
      return false;
    }
    this.least = least;
    this.most = most;
    this.reached = Math.max(this.reached, instant);
    return true;
  }

  /** The latest the owners' clock can stand at this process's `local` time; infinite while no owner named an instant. */
  latestAt(local: number) {
    return local + this.most;
  }

  /** This process's time by which the owners' `end` has certainly not passed yet; infinite while none is known. */
  localEnd(end: number) {
    return this.most === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : end - this.most;
  }
}
