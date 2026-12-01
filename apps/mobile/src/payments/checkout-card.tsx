import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { Linking, Platform, Share } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { randomUUID } from 'expo-crypto';
import type { CheckoutPaymentKind, CheckoutPaymentStatus } from '../../../../packages/shared/src/checkout-payments.mjs';
import { checkoutContinuationPath, safeCheckoutUrl } from '../../../../packages/shared/src/checkout-payments.mjs';
import { useSession } from '../session/provider';
import { Button, Card, Loading, Notice, Pill, fare, styles } from '../ui/components';
import { Text } from '../ui/typography';
import { CheckoutPaymentController } from './checkout-controller';

const statuses = (live: boolean): Record<CheckoutPaymentStatus, string> => ({
  initializing: 'Preparing checkout', pending: live ? 'Awaiting payment' : 'Awaiting test payment', unknown: 'Payment result needs checking',
  paid: live ? 'Payment confirmed' : 'Test payment confirmed', refund_required: 'Refund review required', failed: 'Payment was not completed',
});
export function CheckoutPaymentCard({ kind, targetId, grouped = false, fallback = null }: {
  kind: CheckoutPaymentKind; targetId: string; grouped?: boolean; fallback?: ReactNode;
}) {
  const { client, user, blocked } = useSession();
  const c = useMemo(() => new CheckoutPaymentController(client, kind, targetId, randomUUID), [client, user?.id, kind, targetId]);
  const s = useSyncExternalStore(c.subscribe, c.snapshot), detail = s.detail, payment = detail?.payment;
  const mounted = useRef<CheckoutPaymentController | null>(null);
  useEffect(() => {
    mounted.current = c;
    return () => { mounted.current = null; queueMicrotask(() => { if (mounted.current !== c) c.dispose(); }); };
  }, [c]);
  useFocusEffect(useCallback(() => {
    if (user && !blocked) c.activate();
    const changed = client.subscribeChanges(() => c.load());
    return () => { changed(); c.pause(); };
  }, [c, client, user?.id, blocked]));
  async function openCheckout() {
    const url = safeCheckoutUrl(c.checkoutUrl());
    if (!url) return;
    c.markCheckoutOpened();
    try { await Linking.openURL(url); } catch (error) { c.reportError(error); }
  }
  async function shareToIPhone() {
    const path = checkoutContinuationPath(kind, targetId);
    if (Platform.OS !== 'android' || blocked || !path || !c.snapshot().detail?.settings.applePayEnabled || !c.checkoutUrl()) return;
    try { await Share.share({ message: `${client.origin}${path}`, title: 'Continue Taxi Ai checkout on iPhone' }); }
    catch (error) { c.reportError(error); }
  }
  if (detail && !detail.settings.enabled && !payment) return <>{fallback}</>;
  const mode = payment?.providerMode ?? detail?.settings.mode ?? 'test', live = mode === 'live';
  const walletAvailable = detail?.isPayer && detail.settings.applePayEnabled;
  return <Card><Pill>{live ? 'PAYSTACK · LIVE' : 'PAYSTACK · TEST MODE'}</Pill><Text style={styles.h2}>{kind === 'food' ? 'Food checkout' : 'Journey payment'}</Text>
    <Text style={styles.small}>{live ? 'A completed checkout can move real money.' : 'Use Paystack test payment details only. No live money moves.'}</Text>
    {walletAvailable && (detail.canStart || c.checkoutUrl()) && <Text style={styles.small}>{Platform.OS === 'android'
      ? 'For Apple Pay, open the checkout link in Safari on an iPhone and sign in to the same Taxi Ai account. You can also pay here with the methods offered by Paystack.'
      : 'Open checkout in Safari and choose Apple Pay if it is available for your Wallet card.'}</Text>}
    {grouped && <Text style={styles.body}>This payment covers all kitchens in this checkout.</Text>}
    <Notice message={s.error}/>
    {s.loading && !detail && <Loading/>}
    {payment ? <>
      <Text style={styles.h2}>{fare(payment.amountKobo)}</Text><Text style={styles.body}>{statuses(live)[payment.status]}</Text>
      {!!payment.reference && <Text selectable style={styles.small}>Reference · {payment.reference}</Text>}
      {payment.refundRequired && <Text style={styles.body}>This payment needs manual refund review{payment.refundAmountKobo != null ? ` for ${fare(payment.refundAmountKobo)}` : ''}. A refund has not been confirmed.</Text>}
      {['initializing', 'unknown'].includes(payment.status) && <Text style={styles.body}>Check the payment result before trying another action. Returning from checkout does not confirm payment.</Text>}
      {payment.status === 'failed' && <Text style={styles.body}>The payment provider did not confirm success. Check this payment again to confirm its latest result.</Text>}
    </> : detail && <Text style={styles.body}>{detail.canStart ? `Prepare your secure ${live ? '' : 'test '}checkout to continue on Paystack.` : detail.isPayer ? `${live ? 'Checkout' : 'Test checkout'} is not currently available for this booking or order.` : 'The person who booked manages this payment.'}</Text>}
    {s.returned && payment?.status !== 'paid' && <Text style={styles.body}>After returning from Paystack, choose Check payment. Only a verified provider result confirms payment.</Text>}
    {detail?.canStart && !payment && <Button title={live ? 'Prepare secure Paystack checkout' : 'Prepare Paystack test checkout'} busy={s.busy} disabled={s.stale || s.uncertain || s.loading} onPress={() => void c.act('start')}/>}
    {walletAvailable && detail.canStart && !payment && <Button title={Platform.OS === 'android' ? 'Prepare checkout for an iPhone' : 'Prepare Apple Pay checkout'} secondary disabled={s.busy || s.stale || s.uncertain || s.loading} onPress={() => void c.act('start', 'apple_pay')}/>}
    {c.checkoutUrl() && <Button title={live ? 'Open Paystack checkout ↗' : 'Open Paystack test checkout ↗'} disabled={s.busy || s.loading || s.uncertain} onPress={() => void openCheckout()}/>}
    {Platform.OS === 'android' && walletAvailable && c.checkoutUrl() && <Button title="Share iPhone checkout link" secondary onPress={() => void shareToIPhone()}/>}
    {detail?.isPayer && payment && <Button title="Check payment" secondary busy={s.busy} disabled={s.stale || s.loading || s.uncertain} onPress={() => void c.act('refresh')}/>}
    {s.uncertain && <Button title="Retry the same payment action" busy={s.busy} disabled={s.loading} onPress={() => void c.retry()}/>}
    {payment?.receipt && <Card><Text style={styles.h2}>{live ? 'Paystack receipt' : 'Paystack test receipt'}</Text>
      <Text selectable style={styles.body}>{payment.receipt.reference}</Text><Text style={styles.body}>{fare(payment.receipt.amountKobo)}</Text>
      <Text style={styles.small}>Confirmed {new Date(payment.receipt.paidAt).toLocaleString()}</Text><Text style={styles.small}>{payment.receipt.notice}</Text>
      <Button title={live ? 'Share receipt' : 'Share test receipt'} secondary onPress={() => {
        const receipt = c.snapshot().detail?.payment?.receipt;
        if (!receipt || c.snapshot().stale || blocked) return;
        void Share.share({ message: `Taxi Ai Paystack ${receipt.mode === 'live' ? '' : 'test '}receipt\n${receipt.reference}\n${fare(receipt.amountKobo)}\n${receipt.notice}` }).catch(error => c.reportError(error));
      }}/>
    </Card>}
    <Button title="Reload payment details" secondary busy={s.loading} disabled={s.busy || s.uncertain} onPress={() => void c.load()}/>
  </Card>;
}
