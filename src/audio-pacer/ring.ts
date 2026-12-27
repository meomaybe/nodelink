import { EngineError } from '../core-types/error.js';
import type { OpusFrame } from '../core-types/audio.js';

/**
 * Bounded ring buffer standing in for Rustlink's lock-free SPSC `rtrb::RingBuffer<OpusFrame>`.
 * JS runs the producer and pacer on the same event loop (or across a worker boundary through a
 * dedicated producer proxy), so explicit head/tail indices reproduce the same slot accounting.
 */
export class RingBuffer<T> {
  private readonly slots: Array<T | undefined>;
  private head = 0; // next read
  private tail = 0; // next write
  private count = 0;

  constructor(readonly capacity: number) {
    if (capacity <= 0) throw EngineError.pacer('ring_capacity must be greater than zero');
    this.slots = new Array<T | undefined>(capacity);
  }

  /** Pushes an item; returns false when full. */
  push(item: T): boolean {
    if (this.count >= this.capacity) return false;
    this.slots[this.tail] = item;
    this.tail = (this.tail + 1) % this.capacity;
    this.count++;
    return true;
  }

  /** Pops the oldest item; returns undefined when empty. */
  pop(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.slots[this.head];
    this.slots[this.head] = undefined;
    this.head = (this.head + 1) % this.capacity;
    this.count--;
    return item;
  }

  /** Number of occupied slots. */
  get len(): number {
    return this.count;
  }

  /** Number of free slots (equivalent to `rtrb::Producer::slots`). */
  freeSlots(): number {
    return this.capacity - this.count;
  }

  isFull(): boolean {
    return this.count >= this.capacity;
  }

  isEmpty(): boolean {
    return this.count === 0;
  }

  clear(): number {
    const drained = this.count;
    this.slots.fill(undefined);
    this.head = 0;
    this.tail = 0;
    this.count = 0;
    return drained;
  }
}

/**
 * Producer handle matching `rtrb::Producer<OpusFrame>` semantics. A taken producer gains
 * exclusive direct-push access; `AudioPacerHandle.pushFrame` then reports the producer as taken.
 */
export class RingProducer<T> {
  private attached = true;

  constructor(
    private readonly ring: RingBuffer<T>,
    private readonly onCountChanged?: (count: number) => void,
  ) {}

  /** Pushes an item directly. Throws when the ring is full (mirrors `push` returning Err). */
  push(item: T): void {
    if (!this.attached) throw EngineError.pacer('audio pacer producer has been returned');
    if (!this.ring.push(item)) throw EngineError.pacer('audio pacer ring buffer is full');
    this.onCountChanged?.(this.ring.len);
  }

  /** Number of free slots before a push. */
  slots(): number {
    return this.ring.freeSlots();
  }

  /** Marks this handle as detached (called when returned to the pacer handle). */
  detach(): void {
    this.attached = false;
  }

  isAttached(): boolean {
    return this.attached;
  }
}

/**
 * Mirrors Rustlink's `buffered_after_push`: occupied slots after pushing one item given the
 * free slot count before the push.
 */
export function bufferedAfterPush(capacity: number, slotsBeforePush: number): number {
  const occupiedBefore = Math.min(capacity, Math.max(0, capacity - slotsBeforePush));
  return Math.min(capacity, occupiedBefore + 1);
}
