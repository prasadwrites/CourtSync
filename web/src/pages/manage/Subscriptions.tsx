import { Minus, Plus, Trophy, Users } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { AUTO_CHARGE_CAP_INR, LICENCE_PRICE_INR, orderTotalInr, splitLicenceOrder, type LicencePlan } from '@courtsync/shared';
import { Alert, Badge, Button, Card, KeyValue, PageHeader, type BadgeTone } from '@/components/ui';
import { call, errorMessage } from '@/lib/api';
import { fmtTs } from '@/lib/format';
import { useToast } from '@/lib/toast';
import { useCompany } from './context';

/** CourtSync platform plans. Prices are per court per month, in rupees, billed by Stripe. */
export const PLANS: { id: LicencePlan; name: string; description: string; icon: ReactNode }[] = [
  { id: 'racket', name: 'Racket court', description: 'For badminton, pickleball, tennis, squash and other racket courts.', icon: <Trophy className="h-5 w-5" /> },
  { id: 'team', name: 'Team sports', description: 'For football, cricket and other team sport courts and pitches.', icon: <Users className="h-5 w-5" /> },
];

const MAX_QTY = 100;
const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

type PlanStatus = 'trial' | 'active' | 'pastDue' | 'cancelled';
const STATUS: Record<PlanStatus, { label: string; tone: BadgeTone }> = {
  trial: { label: 'Trial', tone: 'brand' },
  active: { label: 'Active', tone: 'green' },
  pastDue: { label: 'Payment overdue', tone: 'amber' },
  cancelled: { label: 'Cancelled', tone: 'red' },
};

export default function Subscriptions() {
  const { company, companyId } = useCompany();
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const returned = params.get('checkout');
  const sub = company.subscription;
  const status = sub?.status ? STATUS[sub.status as PlanStatus] : undefined;
  const lic = { racket: sub?.licences?.racket ?? 0, team: sub?.licences?.team ?? 0 };
  const totalLic = lic.racket + lic.team;
  const courts = company.stats?.courts ?? 0;

  const [qty, setQty] = useState<Record<LicencePlan, number>>({ racket: 0, team: 0 });
  const [busy, setBusy] = useState(false);
  const total = orderTotalInr(qty);
  const parts = total > 0 ? splitLicenceOrder(qty) : [];
  const first = parts[0];
  const setPlanQty = (plan: LicencePlan, n: number) => setQty((q) => ({ ...q, [plan]: Math.min(MAX_QTY, Math.max(0, n)) }));

  async function pay() {
    if (!first) return;
    setBusy(true);
    try {
      const { url } = await call<{ url: string }>('createLicenceCheckout', { companyId, racket: first.racket, team: first.team });
      window.location.assign(url);
    } catch (e) {
      toast.error(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="Subscriptions" description="Your CourtSync plan and how to pay for it." />

      {returned === 'success' && (
        <div className="mb-5">
          <Alert tone="success" title="Payment received">
            Thanks. Your licences below update within a minute once Stripe confirms the payment.{' '}
            <button type="button" className="underline" onClick={() => setParams({}, { replace: true })}>Dismiss</button>
          </Alert>
        </div>
      )}
      {returned === 'cancelled' && (
        <div className="mb-5">
          <Alert tone="warning">Checkout was cancelled and nothing was charged.</Alert>
        </div>
      )}

      <Card className="mb-5">
        <h2 className="mb-3 text-base font-semibold text-slate-900">Current plan</h2>
        <KeyValue items={[
          { label: 'Plan', value: sub?.plan ? <span className="capitalize">{sub.plan}</span> : 'None' },
          { label: 'Status', value: status ? <Badge tone={status.tone}>{status.label}</Badge> : 'Not set' },
          ...(sub?.renewsAt ? [{ label: 'Renews', value: fmtTs(sub.renewsAt, false) }] : []),
          { label: 'Racket court licences', value: lic.racket },
          { label: 'Team sports licences', value: lic.team },
          { label: 'Courts set up', value: courts },
        ]} />
        {courts > totalLic && (
          <div className="mt-4">
            <Alert tone="warning">
              You have {courts} {courts === 1 ? 'court' : 'courts'} and {totalLic} {totalLic === 1 ? 'licence' : 'licences'}. Each court needs its own licence, so buy {courts - totalLic} more below.
            </Alert>
          </div>
        )}
      </Card>

      <Card>
        <h2 className="text-base font-semibold text-slate-900">Buy licences</h2>
        <p className="mt-1 text-sm text-slate-500">One licence covers one court, billed monthly. Pay by UPI or card.</p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          {PLANS.map((p) => (
            <PlanRow key={p.id} name={p.name} description={p.description} icon={p.icon} price={LICENCE_PRICE_INR[p.id]} owned={lic[p.id]} qty={qty[p.id]} onChange={(n) => setPlanQty(p.id, n)} />
          ))}
        </div>

        <div className="mt-5 flex flex-col gap-3 border-t border-slate-200 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-slate-700">
            Total <span className="text-lg font-semibold text-slate-900 tabular-nums">{inr(total)}</span> a month
          </p>
          <Button size="lg" onClick={pay} loading={busy} disabled={!first}>
            {parts.length > 1 ? `Pay part 1 of ${parts.length}` : 'Pay with UPI or card'}
          </Button>
        </div>
        {parts.length > 1 && first && (
          <p className="mt-2 text-sm text-slate-500">
            UPI AutoPay allows up to {inr(AUTO_CHARGE_CAP_INR)} per monthly charge, so this order is split into {parts.length} checkouts. This one covers {describe(first)}. Come back here after paying for the rest.
          </p>
        )}
      </Card>

      <div className="mt-5">
        <Alert tone="info">
          Payment is taken securely by Stripe in Indian rupees. Your bank or UPI app notifies you a day before each monthly charge, and you can cancel UPI AutoPay from your UPI app at any time.
        </Alert>
      </div>
    </>
  );
}

function describe(o: { racket: number; team: number }) {
  const bits = [];
  if (o.racket) bits.push(`${o.racket} racket ${o.racket === 1 ? 'licence' : 'licences'}`);
  if (o.team) bits.push(`${o.team} team ${o.team === 1 ? 'licence' : 'licences'}`);
  return bits.join(' and ');
}

function PlanRow({ name, description, icon, price, owned, qty, onChange }: { name: string; description: string; icon: ReactNode; price: number; owned: number; qty: number; onChange: (n: number) => void }) {
  const labelId = `qty-${name.replace(/\s+/g, '-')}`;
  return (
    <div className="flex flex-col rounded-lg border border-slate-200 p-4">
      <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-lg bg-brand-50 text-brand-600">{icon}</div>
      <h3 className="text-base font-semibold text-slate-900">{name}</h3>
      <p className="mt-1 flex-1 text-sm text-slate-500">{description}</p>
      <p className="mt-3 text-sm font-medium text-slate-700">{inr(price)} per court a month · you have {owned}</p>
      <div className="mt-4 flex items-center justify-between gap-3">
        <span className="text-sm text-slate-700" id={labelId}>Licences to buy</span>
        <div className="inline-flex items-center rounded-lg border border-slate-300" role="group" aria-labelledby={labelId}>
          <button type="button" className="flex h-10 w-10 items-center justify-center text-slate-600 hover:bg-slate-50 disabled:opacity-40" aria-label="Fewer licences" disabled={qty <= 0} onClick={() => onChange(qty - 1)}><Minus className="h-4 w-4" /></button>
          <span className="w-10 text-center text-base font-semibold tabular-nums text-slate-900" aria-live="polite">{qty}</span>
          <button type="button" className="flex h-10 w-10 items-center justify-center text-slate-600 hover:bg-slate-50 disabled:opacity-40" aria-label="More licences" disabled={qty >= MAX_QTY} onClick={() => onChange(qty + 1)}><Plus className="h-4 w-4" /></button>
        </div>
      </div>
    </div>
  );
}
