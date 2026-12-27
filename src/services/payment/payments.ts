import { transaction } from '../../shared/db.js';
import { AppError } from '../../shared/errors.js';
import { recordEvent } from '../../shared/events.js';
import { afterStatusChange, applyStatus, lockOrder, type OrderRow } from '../order/orders.js';

export interface PaymentEvent {
  id: string;
  data: { order_id: string; amount: number };
}

/** Marks the order paid and accepts it. Safe to call many times with the same event. */
export async function processPayment(event: PaymentEvent): Promise<{ duplicate: boolean }> {
  const result = await transaction(async (tx) => {
    const order = await lockOrder(tx, event.data.order_id);

    const seen = await tx.query('SELECT 1 FROM payment_events WHERE id = $1', [event.id]);
    if (seen.rowCount) return { duplicate: true, accepted: null };

    if (Math.round(event.data.amount * 100) !== Math.round(order.total * 100)) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'The amount does not match the order total', {
        expected: order.total, received: event.data.amount,
      });
    }

    // The primary key is the real guard: two copies arriving together cannot both insert.
    const inserted = await tx.query(
      'INSERT INTO payment_events (id, order_id, amount) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [event.id, order.id, event.data.amount],
    );
    if (inserted.rowCount === 0 || order.paid_at) return { duplicate: true, accepted: null };

    await tx.query('UPDATE orders SET paid_at = now() WHERE id = $1', [order.id]);
    await recordEvent(tx, order.id, 'PAYMENT_SUCCEEDED', null, { event_id: event.id });

    if (order.status !== 'PLACED') {
      // Paid after it was cancelled: keep the record and flag the money for return.
      await tx.query('UPDATE orders SET refund_due = true WHERE id = $1', [order.id]);
      return { duplicate: false, accepted: null };
    }
    const accepted: OrderRow = await applyStatus(tx, order, 'ACCEPTED', null, { by: 'payment' });
    return { duplicate: false, accepted };
  });

  if (result.accepted) await afterStatusChange(result.accepted);
  return { duplicate: result.duplicate };
}
