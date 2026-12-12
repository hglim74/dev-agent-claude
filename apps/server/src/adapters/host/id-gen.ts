import { randomBytes } from 'node:crypto';
import type { Clock } from './clock.js';

// TP-3: 난수 ID(ULID)는 IdGen으로 주입한다.

export interface IdGen {
  next(): string;
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32

function encodeTime(ms: number): string {
  let out = '';
  let n = ms;
  for (let i = 0; i < 10; i++) {
    out = ALPHABET[n % 32]! + out;
    n = Math.floor(n / 32);
  }
  return out;
}

function encodeRandom(bytes: Uint8Array): string {
  // 80비트(10바이트)를 5비트씩 16글자로 인코딩
  let bits = 0n;
  for (const b of bytes) bits = (bits << 8n) | BigInt(b);
  let out = '';
  for (let i = 0; i < 16; i++) {
    out = ALPHABET[Number(bits & 31n)]! + out;
    bits >>= 5n;
  }
  return out;
}

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** 실제 ULID 생성기: 같은 ms 안에서는 단조 증가한다. */
export class UlidGen implements IdGen {
  private lastTime = -1;
  private lastRandom = 0n;

  constructor(private readonly clock: Pick<Clock, 'now'>) {}

  next(): string {
    const time = this.clock.now();
    let rand: bigint;
    if (time <= this.lastTime) {
      rand = this.lastRandom + 1n;
      if (rand >= 1n << 80n) rand = 0n;
    } else {
      rand = BigInt('0x' + randomBytes(10).toString('hex'));
      this.lastTime = time;
    }
    this.lastRandom = rand;
    const bytes = Uint8Array.from(
      rand
        .toString(16)
        .padStart(20, '0')
        .match(/../g)!
        .map((h) => parseInt(h, 16)),
    );
    return encodeTime(this.lastTime) + encodeRandom(bytes);
  }
}

/** 시험용: 같은 순서면 항상 같은 ULID 형식 ID가 나온다. */
export class SequentialIdGen implements IdGen {
  private n = 0;

  next(): string {
    this.n += 1;
    return '00000000000000' + this.n.toString(32).toUpperCase().padStart(12, '0');
  }
}
