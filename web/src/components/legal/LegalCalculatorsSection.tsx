import { useState } from 'react';
import { Calculator } from 'lucide-react';
import { legalApi } from '../../lib/legalApi';
import type {
  ChildSupportResult,
  CourtInterestResult,
  EqualizationResult,
  LtbNoticeCheckResult,
  SpousalSupportSsagResult,
} from '../../lib/legal/phase6Api';

export interface LegalCalculatorsSectionProps {
  jurisdiction: string;
}

type CalcTab = 'interest' | 'support' | 'spousal' | 'equalization' | 'ltb_notice';

export function LegalCalculatorsSection({ jurisdiction }: LegalCalculatorsSectionProps) {
  const [tab, setTab] = useState<CalcTab>('interest');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Interest state
  const [principal, setPrincipal] = useState('50000');
  const [startDate, setStartDate] = useState('2025-01-15');
  const [endDate, setEndDate] = useState('2026-01-15');
  const [interestMode, setInterestMode] = useState<'prejudgment' | 'postjudgment'>('prejudgment');
  const [interestRes, setInterestRes] = useState<CourtInterestResult | null>(null);

  // Child support state
  const [payorIncome, setPayorIncome] = useState('95000');
  const [recipientIncome, setRecipientIncome] = useState('55000');
  const [numChildren, setNumChildren] = useState('2');
  const [province, setProvince] = useState<'ON' | 'BC' | 'AB' | 'QC'>('ON');
  const [shared, setShared] = useState(false);
  const [s7Annual, setS7Annual] = useState('2400');
  const [supportRes, setSupportRes] = useState<ChildSupportResult | null>(null);

  // Equalization state
  const [aAssets, setAAssets] = useState('650000');
  const [aDebts, setADebts] = useState('200000');
  const [aDom, setADom] = useState('50000');
  const [bAssets, setBAssets] = useState('320000');
  const [bDebts, setBDebts] = useState('80000');
  const [bDom, setBDom] = useState('20000');
  const [eqRes, setEqRes] = useState<EqualizationResult | null>(null);

  // SSAG Spousal Support state
  const [ssagYears, setSsagYears] = useState('10');
  const [ssagAge, setSsagAge] = useState('44');
  const [ssagChildren, setSsagChildren] = useState('0');
  const [ssagRes, setSsagRes] = useState<SpousalSupportSsagResult | null>(null);

  // Ontario LTB Notice Checker state
  const [ltbType, setLtbType] = useState<'N4' | 'N5' | 'N12' | 'N13'>('N12');
  const [ltbServed, setLtbServed] = useState(() => new Date().toISOString().slice(0, 10));
  const [ltbTerm, setLtbTerm] = useState('');
  const [ltbMail, setLtbMail] = useState(false);
  const [ltbCompPaid, setLtbCompPaid] = useState(false);
  const [ltbCorp, setLtbCorp] = useState(false);
  const [ltbClaimedArrears, setLtbClaimedArrears] = useState('');
  const [ltbVerifiedArrears, setLtbVerifiedArrears] = useState('');
  const [ltbRes, setLtbRes] = useState<LtbNoticeCheckResult | null>(null);

  const runInterest = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.calculateInterest({
        principalCad: Number(principal) || 0,
        startDate,
        endDate,
        jurisdiction,
        mode: interestMode,
      });
      setInterestRes(res.result);
    } catch (err) {
      setError((err as Error).message || 'Could not compute court interest.');
    } finally {
      setBusy(false);
    }
  };

  const runSupport = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.calculateChildSupport({
        payorAnnualIncomeCad: Number(payorIncome) || 0,
        recipientAnnualIncomeCad: Number(recipientIncome) || 0,
        numberOfChildren: Number(numChildren) || 1,
        province,
        sharedParenting: shared,
        annualSection7ExpensesCad: Number(s7Annual) || 0,
      });
      setSupportRes(res.result);
    } catch (err) {
      setError((err as Error).message || 'Could not compute child support estimate.');
    } finally {
      setBusy(false);
    }
  };

  const runEqualization = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.calculateEqualization({
        spouseA: {
          name: 'Spouse A',
          valuationDateAssetsCad: Number(aAssets) || 0,
          valuationDateDebtsCad: Number(aDebts) || 0,
          dateOfMarriageNetAssetsExclMatrimonialHomeCad: Number(aDom) || 0,
          excludedPropertyCad: 0,
        },
        spouseB: {
          name: 'Spouse B',
          valuationDateAssetsCad: Number(bAssets) || 0,
          valuationDateDebtsCad: Number(bDebts) || 0,
          dateOfMarriageNetAssetsExclMatrimonialHomeCad: Number(bDom) || 0,
          excludedPropertyCad: 0,
        },
      });
      setEqRes(res.result);
    } catch (err) {
      setError((err as Error).message || 'Could not compute equalization.');
    } finally {
      setBusy(false);
    }
  };

  const runSpousal = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.calculateSpousalSupport({
        payorAnnualIncomeCad: Number(payorIncome) || 0,
        recipientAnnualIncomeCad: Number(recipientIncome) || 0,
        yearsOfCohabitation: Number(ssagYears) || 0,
        recipientAgeAtSeparation: Number(ssagAge) || 40,
        numberOfChildren: Number(ssagChildren) || 0,
        province,
      });
      setSsagRes(res.result);
    } catch (err) {
      setError((err as Error).message || 'Could not compute SSAG spousal support.');
    } finally {
      setBusy(false);
    }
  };

  const runLtbNotice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ltbServed || !ltbTerm) return;
    setBusy(true);
    setError(null);
    try {
      const res = await legalApi.validateLtbNotice({
        noticeType: ltbType,
        servedDate: ltbServed,
        terminationDate: ltbTerm,
        servedByMail: ltbMail,
        ...(ltbType === 'N12' || ltbType === 'N13' ? { compensationPaidOrOffered: ltbCompPaid } : {}),
        ...(ltbType === 'N12' ? { landlordIsCorporation: ltbCorp } : {}),
        ...(ltbType === 'N4' && ltbClaimedArrears ? { claimedArrearsCad: Number(ltbClaimedArrears) } : {}),
        ...(ltbType === 'N4' && ltbVerifiedArrears ? { verifiedRentOwedCad: Number(ltbVerifiedArrears) } : {}),
      });
      setLtbRes(res.result);
    } catch (err) {
      setError((err as Error).message || 'Could not validate LTB notice.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="space-y-2 pt-2 border-t border-[var(--wb-border)]"
      data-testid="legal-calculators-section"
    >
      <div className="section-label section-label--row">
        <span className="inline-flex items-center gap-1.5">
          <Calculator size={12} />
          <span>Deterministic Legal Calculators (Zero LLM Math)</span>
        </span>
      </div>

      <div className="flex flex-wrap gap-1">
        {(
          [
            ['interest', 'CJA Interest'],
            ['support', 'Child Support'],
            ['spousal', 'SSAG Spousal'],
            ['equalization', 'Form 13.1 Equalization'],
            ['ltb_notice', 'LTB Notice Checker'],
          ] as [CalcTab, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`wb-pill cursor-pointer text-[11px] ${
              tab === k ? 'font-semibold border-[var(--wb-ink)] text-[var(--wb-ink)]' : ''
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {error && <div className="cfg-error text-[11px]">{error}</div>}

      {tab === 'interest' && (
        <form onSubmit={runInterest} className="panel-card p-2.5 space-y-2 text-[11px]">
          <div className="grid grid-cols-2 gap-1.5">
            <input
              type="number"
              className="text-input !py-1 font-mono text-[11px]"
              aria-label="Principal CAD"
              value={principal}
              onChange={(e) => setPrincipal(e.target.value)}
            />
            <select
              className="text-input !py-1 text-[11px]"
              value={interestMode}
              onChange={(e) => setInterestMode(e.target.value as 'prejudgment' | 'postjudgment')}
            >
              <option value="prejudgment">Prejudgment (s. 128)</option>
              <option value="postjudgment">Postjudgment (s. 129)</option>
            </select>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <input
              type="date"
              className="text-input !py-1 text-[11px]"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
            <input
              type="date"
              className="text-input !py-1 text-[11px]"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          <button
            type="submit"
            className="btn btn--primary btn--sm text-[11px]"
            disabled={busy}
            data-testid="calc-interest-btn"
          >
            Calculate Statutory Interest
          </button>
          {interestRes && (
            <div className="rounded bg-[var(--wb-panel-muted)] p-2 space-y-0.5" data-testid="calc-interest-result">
              <div className="font-semibold text-[var(--wb-ink)]">
                Interest: ${interestRes.interestAccruedCad.toFixed(2)} · Total: $
                {interestRes.totalPayableCad.toFixed(2)}
              </div>
              <div className="text-[10.5px] text-[var(--wb-ink-subtle)]">
                {interestRes.annualRatePct}%/yr ({interestRes.daysElapsed} days · ${interestRes.perDiemCad.toFixed(4)}/day) ·{' '}
                {interestRes.statuteRef}
              </div>
            </div>
          )}
        </form>
      )}

      {tab === 'support' && (
        <form onSubmit={runSupport} className="panel-card p-2.5 space-y-2 text-[11px]">
          <div className="grid grid-cols-2 gap-1.5">
            <input
              type="number"
              className="text-input !py-1 font-mono text-[11px]"
              placeholder="Payor income"
              value={payorIncome}
              onChange={(e) => setPayorIncome(e.target.value)}
            />
            <input
              type="number"
              className="text-input !py-1 font-mono text-[11px]"
              placeholder="Recipient income"
              value={recipientIncome}
              onChange={(e) => setRecipientIncome(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <input
              type="number"
              min={1}
              max={6}
              className="text-input !py-1 font-mono text-[11px]"
              value={numChildren}
              onChange={(e) => setNumChildren(e.target.value)}
            />
            <select
              className="text-input !py-1 text-[11px]"
              value={province}
              onChange={(e) => setProvince(e.target.value as 'ON' | 'BC' | 'AB' | 'QC')}
            >
              <option value="ON">ON</option>
              <option value="BC">BC</option>
              <option value="AB">AB</option>
              <option value="QC">QC</option>
            </select>
            <input
              type="number"
              className="text-input !py-1 font-mono text-[11px]"
              placeholder="s.7/yr"
              value={s7Annual}
              onChange={(e) => setS7Annual(e.target.value)}
            />
          </div>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
            <span>Shared parenting (≥40% time · s. 9 set-off)</span>
          </label>
          <div>
            <button type="submit" className="btn btn--primary btn--sm text-[11px]" disabled={busy}>
              Estimate Guideline Support
            </button>
          </div>
          {supportRes && (
            <div className="rounded bg-[var(--wb-panel-muted)] p-2 space-y-0.5">
              <div className="font-semibold text-[var(--wb-ink)]">
                Table: ${supportRes.netMonthlyTableSupportCad.toFixed(2)}/mo · s.7 share ($
                {supportRes.payorIncomeSharePct}%): ${supportRes.monthlySection7PayorShareCad.toFixed(2)}/mo
              </div>
              <div className="text-[10.5px] text-[var(--wb-ink-subtle)]">{supportRes.disclaimer}</div>
            </div>
          )}
        </form>
      )}

      {tab === 'equalization' && (
        <form onSubmit={runEqualization} className="panel-card p-2.5 space-y-2 text-[11px]">
          <div className="grid grid-cols-3 gap-1.5">
            <input type="number" className="text-input !py-1 font-mono text-[11px]" value={aAssets} onChange={(e) => setAAssets(e.target.value)} placeholder="A Assets" />
            <input type="number" className="text-input !py-1 font-mono text-[11px]" value={aDebts} onChange={(e) => setADebts(e.target.value)} placeholder="A Debts" />
            <input type="number" className="text-input !py-1 font-mono text-[11px]" value={aDom} onChange={(e) => setADom(e.target.value)} placeholder="A DOM" />
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <input type="number" className="text-input !py-1 font-mono text-[11px]" value={bAssets} onChange={(e) => setBAssets(e.target.value)} placeholder="B Assets" />
            <input type="number" className="text-input !py-1 font-mono text-[11px]" value={bDebts} onChange={(e) => setBDebts(e.target.value)} placeholder="B Debts" />
            <input type="number" className="text-input !py-1 font-mono text-[11px]" value={bDom} onChange={(e) => setBDom(e.target.value)} placeholder="B DOM" />
          </div>
          <button type="submit" className="btn btn--primary btn--sm text-[11px]" disabled={busy}>
            Calculate FLA s. 5 Equalization
          </button>
          {eqRes && (
            <div className="rounded bg-[var(--wb-panel-muted)] p-2 space-y-0.5">
              <div className="font-semibold text-[var(--wb-ink)]">{eqRes.summary}</div>
              <div className="text-[10.5px] text-[var(--wb-ink-subtle)]">
                Spouse A NFP: ${eqRes.spouseA.statutoryNfpCad.toFixed(2)} · Spouse B NFP: $
                {eqRes.spouseB.statutoryNfpCad.toFixed(2)}
              </div>
            </div>
          )}
        </form>
      )}

      {tab === 'spousal' && (
        <form onSubmit={runSpousal} className="panel-card p-2.5 space-y-2 text-[11px]">
          <div className="grid grid-cols-2 gap-1.5">
            <input type="number" className="text-input !py-1 font-mono text-[11px]" placeholder="Payor income" value={payorIncome} onChange={(e) => setPayorIncome(e.target.value)} />
            <input type="number" className="text-input !py-1 font-mono text-[11px]" placeholder="Recipient income" value={recipientIncome} onChange={(e) => setRecipientIncome(e.target.value)} />
          </div>
          <div className="grid grid-cols-3 gap-1.5">
            <input type="number" className="text-input !py-1 font-mono text-[11px]" placeholder="Yrs together" value={ssagYears} onChange={(e) => setSsagYears(e.target.value)} />
            <input type="number" className="text-input !py-1 font-mono text-[11px]" placeholder="Recip. age" value={ssagAge} onChange={(e) => setSsagAge(e.target.value)} />
            <input type="number" min={0} max={6} className="text-input !py-1 font-mono text-[11px]" placeholder="Children (0-6)" value={ssagChildren} onChange={(e) => setSsagChildren(e.target.value)} />
          </div>
          <button type="submit" className="btn btn--primary btn--sm text-[11px]" disabled={busy}>
            Calculate SSAG Range
          </button>
          {ssagRes && (
            <div className="rounded bg-[var(--wb-panel-muted)] p-2 space-y-0.5">
              <div className="font-semibold text-[var(--wb-ink)]">{ssagRes.summary}</div>
              {ssagRes.indefiniteReason && (
                <div className="text-[10.5px] text-[var(--wb-warn-ink)]">{ssagRes.indefiniteReason}</div>
              )}
              <div className="text-[10.5px] text-[var(--wb-ink-subtle)]">{ssagRes.disclaimer}</div>
            </div>
          )}
        </form>
      )}

      {tab === 'ltb_notice' && (
        <form onSubmit={runLtbNotice} className="panel-card p-2.5 space-y-2 text-[11px]">
          <div className="grid grid-cols-3 gap-1.5">
            <select className="text-input !py-1 text-[11px]" value={ltbType} onChange={(e) => setLtbType(e.target.value as 'N4' | 'N5' | 'N12' | 'N13')}>
              <option value="N4">N4 (Rent Arrears)</option>
              <option value="N5">N5 (Interference/Damage)</option>
              <option value="N12">N12 (Own Use)</option>
              <option value="N13">N13 (Renoviction/Demo)</option>
            </select>
            <input type="date" className="text-input !py-1 text-[11px]" aria-label="Notice served date" value={ltbServed} onChange={(e) => setLtbServed(e.target.value)} required />
            <input type="date" className="text-input !py-1 text-[11px]" aria-label="Termination date" value={ltbTerm} onChange={(e) => setLtbTerm(e.target.value)} required />
          </div>
          {ltbType === 'N4' && (
            <div className="grid grid-cols-2 gap-1.5">
              <input type="number" className="text-input !py-1 font-mono text-[11px]" placeholder="Claimed arrears $" value={ltbClaimedArrears} onChange={(e) => setLtbClaimedArrears(e.target.value)} />
              <input type="number" className="text-input !py-1 font-mono text-[11px]" placeholder="Verified rent owed $" value={ltbVerifiedArrears} onChange={(e) => setLtbVerifiedArrears(e.target.value)} />
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={ltbMail} onChange={(e) => setLtbMail(e.target.checked)} />
              <span>Served by mail (+5d)</span>
            </label>
            {(ltbType === 'N12' || ltbType === 'N13') && (
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input type="checkbox" checked={ltbCompPaid} onChange={(e) => setLtbCompPaid(e.target.checked)} />
                <span>Compensation paid/offered</span>
              </label>
            )}
            {ltbType === 'N12' && (
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input type="checkbox" checked={ltbCorp} onChange={(e) => setLtbCorp(e.target.checked)} />
                <span>Corporate landlord</span>
              </label>
            )}
          </div>
          <button type="submit" className="btn btn--primary btn--sm text-[11px]" disabled={busy}>
            Check RTA Notice Defects
          </button>
          {ltbRes && (
            <div
              className={`rounded p-2 space-y-1 ${
                ltbRes.verdict === 'defective_void'
                  ? 'bg-[var(--wb-danger-bg)] text-[var(--wb-danger-ink)]'
                  : 'bg-[var(--wb-ok-bg)] text-[var(--wb-ok-ink)]'
              }`}
              data-testid="ltb-notice-result"
            >
              <div className="font-semibold">
                {ltbRes.noticeType}: {ltbRes.verdict === 'defective_void' ? `DEFECTIVE / VOID (${ltbRes.fatalDefectCount} fatal defect)` : 'Prima Facie Valid'} · {ltbRes.daysGiven}d given (min {ltbRes.minimumDaysRequired}d)
              </div>
              <div className="text-[10.5px]">{ltbRes.plainEnglishSummary}</div>
              {ltbRes.findings.filter((f) => f.severity !== 'pass').map((f, i) => (
                <div key={i} className="text-[10.5px]">• [{f.rtaRef}] {f.message}</div>
              ))}
            </div>
          )}
        </form>
      )}
    </section>
  );
}
