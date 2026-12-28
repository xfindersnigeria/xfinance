import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';

export interface PaystackVerify {
  status: string; // 'success' when paid
  reference: string;
  amount: number; // kobo
  currency: string;
  id: number;
  channel?: string;
  paid_at?: string;
}

/** Thin Paystack client. The secret key comes from PAYSTACK_SECRET_KEY and is never logged. */
@Injectable()
export class PaystackService {
  private readonly logger = new Logger(PaystackService.name);
  private readonly base = 'https://api.paystack.co';

  private get secret(): string {
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key) {
      throw new HttpException('Online payment is not set up yet. Please contact support.', HttpStatus.SERVICE_UNAVAILABLE);
    }
    return key;
  }

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${this.secret}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      if (e instanceof HttpException) throw e;
      this.logger.error(`Paystack request failed: ${path}`);
      throw new HttpException('Could not reach the payment provider. Please try again.', HttpStatus.BAD_GATEWAY);
    }
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json.status === false) {
      this.logger.warn(`Paystack ${path} -> ${res.status}: ${json?.message ?? 'no message'}`);
      throw new HttpException(json?.message || 'The payment provider rejected the request.', HttpStatus.BAD_GATEWAY);
    }
    return json.data as T;
  }

  initialize(input: { email: string; amountKobo: number; reference: string; callbackUrl: string; metadata: Record<string, unknown> }) {
    return this.call<{ authorization_url: string; reference: string }>('/transaction/initialize', {
      method: 'POST',
      body: JSON.stringify({
        email: input.email,
        amount: input.amountKobo,
        currency: 'NGN',
        reference: input.reference,
        callback_url: input.callbackUrl,
        metadata: input.metadata,
      }),
    });
  }

  verify(reference: string) {
    return this.call<PaystackVerify>(`/transaction/verify/${encodeURIComponent(reference)}`, { method: 'GET' });
  }

  /** Webhook authenticity: x-paystack-signature = HMAC-SHA512(raw body, secret key). */
  isValidSignature(rawBody: Buffer | undefined, signature: string | undefined): boolean {
    const key = process.env.PAYSTACK_SECRET_KEY;
    if (!key || !rawBody || !signature) return false;
    const expected = createHmac('sha512', key).update(rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
