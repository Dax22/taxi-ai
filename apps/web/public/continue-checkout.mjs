import { createApiClient } from './dashboard/api-client.mjs';
import { readCheckoutContinuation, readCheckoutPaymentResponse, safeCheckoutUrl } from '/shared/checkout-payments.mjs';
import { formatPaymentNaira } from '/shared/payments.mjs';

export function createCheckoutContinuation({ client, hash, render, navigate }) {
  let generation = 0;
  function clear() {
    generation++;
    render({ message: 'Checking your payment…', busy: true });
  }
  async function check(open = false) {
    clear();
    const epoch = generation;
    const target = readCheckoutContinuation(hash());
    if (!target) {
      render({ message: 'Open the checkout link from your Taxi Ai booking or food order.' });
      return;
    }
    try {
      const raw = await client.request(`/api/checkout-payments/${target.kind}/${target.targetId}`);
      if (epoch !== generation) return;
      const { isPayer, payment } = readCheckoutPaymentResponse(raw, target);
      if (!isPayer) {
        render({ message: 'Sign in with the Taxi Ai account that made this booking, then return here.', signIn: true });
        return;
      }
      if (payment?.status === 'paid') {
        render({ message: 'This payment is already confirmed.' });
        return;
      }
      const url = payment?.status === 'pending' && safeCheckoutUrl(payment.checkoutUrl);
      if (!url) {
        render({ message: 'This checkout is no longer available. Check the payment status in your original booking.' });
        return;
      }
      if (open) { navigate(url); return; }
      const test = payment.providerMode === 'test';
      render({ message: test ? 'Test checkout. Use test payment details only.' : 'Open Paystack in Safari to see the payment methods available for this checkout.',
        amount: formatPaymentNaira(payment.amountKobo), ready: true });
    } catch (error) {
      if (epoch !== generation) return;
      if ([401, 403, 404].includes(error.status)) {
        render({ message: 'Sign in with the Taxi Ai account that made this booking, then return here.', signIn: true });
      } else render({ message: 'We could not check this payment. Please try again.' });
    }
  }
  return { clear, check };
}

if (typeof document !== 'undefined') {
  const byId = id => document.getElementById(id);
  const continuation = createCheckoutContinuation({
    client: createApiClient(), hash: () => location.hash, navigate: url => location.assign(url),
    render({ message, amount, ready, signIn, busy }) {
      byId('status').textContent = message;
      byId('amount').textContent = amount ?? '';
      byId('open').hidden = !ready;
      byId('sign-in').hidden = !signIn;
      byId('check').disabled = Boolean(busy);
    },
  });
  byId('open').addEventListener('click', () => continuation.check(true));
  byId('check').addEventListener('click', () => continuation.check());
  window.addEventListener('hashchange', () => continuation.check());
  window.addEventListener('pagehide', continuation.clear);
  window.addEventListener('pageshow', event => { if (event.persisted) void continuation.check(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) continuation.clear(); else void continuation.check(); });
  void continuation.check();
}
