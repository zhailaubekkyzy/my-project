// server/services/payments/subjects/community.js - Сценарий 3: клиент оплачивает платное сообщество через Whop.
//
// Списание на подаккаунт автора сообщества, 1% — SmartFlow. Продаётся сообщество со входом «Платно», у которого
// автор указал цену в долларах и политику возврата, если у автора выплаты «готово» и флаг payments_whop; иначе — как
// раньше (ссылка автора, «Я оплатил(а)», автор подтверждает). «Каждый месяц» — подписка Whop с продлением;
// «Разово» — один платёж, доступ на срок, который выбрал автор (access_days), не выбрал — навсегда (решение 28 нояб.).
// После оплаты участник становится активным сам; деньги вернулись (возврат целиком или проигранный спор) — доступ
// закрывается. Уведомления сообществ — только на телефон, не у Бадди (решение владелицы 21 нояб.).
const db = require('../../../db');
const checkout = require('../checkout');

const TYPE = 'community';

function notify(userId, text, startParam) {
  require('../../notify-service').notifyUser(userId, text, { important: true, buttonText: { ru: 'Открыть', en: 'Open' }, startParam, buddy: false })
    .catch(err => console.warn('[SmartFlow Payments] not notified:', err.message));
}

function label(c) {
  return checkout.priceLabel(Number(c.price_minor), c.price_type === 'monthly');
}

/** Можно ли оплатить через Whop (для страницы сообщества): цена, политика возврата и готовый автор */
async function onlineOffer(c) {
  if (!c || c.join_mode !== 'paid' || !c.price_minor || !c.refund_policy) return null;
  if (!(await checkout.canSell(c.owner_id))) return null;
  return {
    priceMinor: Number(c.price_minor),
    currency: c.currency || checkout.CURRENCY,
    priceLabel: label(c),
    refundPolicy: c.refund_policy,
    recurring: c.price_type === 'monthly',
    accessDays: c.price_type === 'monthly' ? null : (c.access_days ? Number(c.access_days) : null)
  };
}

async function offer(communityId, buyerId) {
  const c = await db.get('SELECT * FROM communities WHERE id = ?', [communityId]);
  if (!c) throw new checkout.CheckoutError('Сообщество не найдено', 404, 'NOT_FOUND');
  if (c.owner_id === buyerId) throw new checkout.CheckoutError('Это ваше сообщество', 400, 'OWN');
  if (c.join_mode !== 'paid') throw new checkout.CheckoutError('В это сообщество вход без оплаты', 400, 'NOT_PAID');
  if (c.hidden_by_staff) throw new checkout.CheckoutError('Сообщество сейчас закрыто для новых участников', 403, 'HIDDEN');
  const m = await db.get('SELECT * FROM community_members WHERE community_id = ? AND user_id = ?', [c.id, buyerId]);
  if (m && m.status === 'banned') throw new checkout.CheckoutError('Автор закрыл вам доступ к этому сообществу', 403, 'BANNED');
  if (m && m.status === 'active') {
    const until = checkout.toDate(m.paid_until);
    const stillPaid = c.price_type === 'monthly'
      ? Boolean(until && until > new Date())        // месяц ещё оплачен
      : (!until || until > new Date());             // разово: навсегда или срок ещё не кончился
    if (['owner', 'moderator'].includes(m.role) || stillPaid) {
      throw new checkout.CheckoutError(c.price_type === 'monthly' && m.payment_order_id ? 'Подписка уже оформлена — продлевается сама каждый месяц' : 'Вы уже в сообществе', 409, 'ALREADY');
    }
  }
  return {
    kind: 'community',
    sellerId: c.owner_id,
    title: `Сообщество «${c.name}»`.slice(0, 80),
    priceMinor: Number(c.price_minor) || 0,
    currency: c.currency || checkout.CURRENCY,
    recurring: c.price_type === 'monthly',
    accessDays: c.price_type === 'monthly' ? null : (c.access_days ? Number(c.access_days) : null),
    refundPolicy: c.refund_policy || '',
    product: { table: 'communities', id: c.id, productId: c.whop_product_id || null }
  };
}

async function onPaid(order, { renewal, accessUntil }) {
  const until = accessUntil ? checkout.sqlTime(accessUntil) : null;
  const now = checkout.sqlTime();
  const c = await db.get('SELECT id, name, owner_id FROM communities WHERE id = ?', [order.subject_id]);
  const m = await db.get('SELECT * FROM community_members WHERE community_id = ? AND user_id = ?', [order.subject_id, order.buyer_user_id]);
  if (m) {
    await db.run(
      `UPDATE community_members SET status = 'active', role = CASE WHEN role IN ('owner', 'moderator') THEN role ELSE 'member' END, paid_until = ?,
         payment_order_id = ?, joined_at = COALESCE(joined_at, ?), read_at = COALESCE(read_at, ?), last_active_at = ?, decline_reason = NULL,
         renewal_requested_at = NULL, renewal_note = NULL, updated_at = ? WHERE community_id = ? AND user_id = ?`,
      [until, order.id, now, now, now, now, order.subject_id, order.buyer_user_id]
    );
  } else {
    await db.run(
      `INSERT INTO community_members (community_id, user_id, role, status, paid_until, payment_order_id, joined_at, read_at, last_active_at, created_at, updated_at)
       VALUES (?, ?, 'member', 'active', ?, ?, ?, ?, ?, ?, ?)`,
      [order.subject_id, order.buyer_user_id, until, order.id, now, now, now, now, now]
    );
  }
  await db.run('UPDATE communities SET changed_at = ? WHERE id = ?', [now, order.subject_id]);
  if (!renewal && c) {
    notify(order.buyer_user_id, { ru: `✅ Оплата прошла — добро пожаловать в «${c.name}».`, en: `✅ Payment received — welcome to «${c.name}».` }, `K_${c.id}`);
    notify(c.owner_id, { ru: `💳 Новый участник оплатил «${c.name}»: ${checkout.priceLabel(Number(order.amount_minor), Number(order.recurring) === 1)}. Деньги придут на ваш счёт Whop.`, en: `💳 A new member paid for «${c.name}».` }, `K_${c.id}`);
  }
}

async function onRevoked(order, why) {
  const m = await db.get('SELECT * FROM community_members WHERE community_id = ? AND user_id = ? AND payment_order_id = ?', [order.subject_id, order.buyer_user_id, order.id]);
  if (!m || ['owner', 'moderator'].includes(m.role)) return;
  const now = checkout.sqlTime();
  const reason = why === 'dispute' ? 'Спор закрыт в пользу покупателя — деньги вернулись' : 'Возврат — деньги вернулись';
  await db.run(`UPDATE community_members SET status = 'removed', decline_reason = ?, paid_until = ?, updated_at = ? WHERE community_id = ? AND user_id = ?`,
    [reason, now, now, order.subject_id, order.buyer_user_id]);
  await db.run('UPDATE communities SET changed_at = ? WHERE id = ?', [now, order.subject_id]);
  notify(order.buyer_user_id, { ru: `↩️ Деньги за «${order.title}» вернулись вам — доступ закрыт.`, en: `↩️ Your money for «${order.title}» was returned — access is closed.` }, `K_${order.subject_id}`);
}

function register() {
  checkout.registerSubject(TYPE, { offer, onPaid, onRevoked });
}

module.exports = { TYPE, register, onlineOffer, offer, onPaid, onRevoked };
