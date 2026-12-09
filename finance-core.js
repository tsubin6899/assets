(function () {
  "use strict";

  const VERSION = 7;
  const KEYS = {
    ledger: "personal-accounting-tsubin-v1",
    assets: "personal-assets-dashboard-tsubin-v2",
    unified: "tsubin-personal-finance-center-v3",
    backups: "tsubin-personal-finance-backups-v1",
    preferences: "tsubin-personal-finance-preferences-v1"
  };

  const emptyLedger = {
    entries: [], transfers: [], creditBills: [], creditInstallments: [], templates: [], recurringRules: [],
    budgets: [], reconciliations: [], creditStatementChecks: [], recycleBin: [], monthCloseouts: [],
    loans: [], loanPayments: [], goals: [], goalAllocationHistory: [], importTemplates: [], annualPlans: [], auditJournal: [],
    budgetRollovers: {}, categories: { income: [], expense: [] }, items: { income: {}, expense: {} },
    accounts: [], methods: []
  };
  const emptyAssets = {
    rates: { usd: 1, goldGram: 0, silverOz: 0, reserve: 0 },
    // Backup reference rates prevent an unsupported currency from being
    // mistakenly valued at NT$1 per unit. Live market rates override these.
    fxRates: { TWD: 1, IDR: 0.00178, MYR: 7.48, MOP: 4.03 },
    marketPrices: {}, marketDataMeta: {}, valuationCache: {}, fxHistory: {}, financialSnapshots: [],
    tw: [], us: [], cash: [], cards: [], gold: [], silver: [], funds: [], usdFunds: [], dca: [],
    dcaTargets: [], dcaSchedules: [], purchaseRecords: [], dividends: [], assetSnapshots: [], budget: [],
    pnlCalendar: [], safety: { monthlyExpense: 0, safetyMonths: 6 },
    targetAllocation: { tw: 40, us: 20, cash: 20, gold: 10, silver: 0, fund: 10 }, allocation: []
  };

  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function readJson(key, fallback) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "null");
      return value && typeof value === "object" ? value : clone(fallback);
    } catch { return clone(fallback); }
  }
  function writeJson(key, value) {
    const encoded = JSON.stringify(value);
    try { localStorage.setItem(key, encoded); }
    catch (error) {
      if (key === KEYS.unified || key === KEYS.backups) throw error;
      // The envelope duplicates ledger/assets and can always be rebuilt.
      localStorage.removeItem(KEYS.unified);
      localStorage.setItem(key, encoded);
    }
  }
  function uid(prefix = "fin") { return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }
  function nowIso() { return new Date().toISOString(); }
  function localDate(date = new Date()) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }
  function normalizeLedgerDate(value) {
    const source = String(value || "").trim();
    const match = source.match(/^(\d{2,4})[\/.\-年](\d{1,2})[\/.\-月](\d{1,2})(?:日)?(?:[T\s].*)?$/);
    if (!match) return source;
    const year = number(match[1]);
    const westernYear = year < 1911 ? year + 1911 : year;
    return `${westernYear}-${String(match[2]).padStart(2, "0")}-${String(match[3]).padStart(2, "0")}`;
  }
  function normalizeLedgerMonth(value) {
    const source = String(value || "").trim();
    const match = source.match(/^(\d{4})[\/.\-](\d{1,2})(?:[\/.\-]\d{1,2})?$/);
    return match ? `${match[1]}-${String(match[2]).padStart(2, "0")}` : source;
  }
  function monthOf(date = localDate()) { return String(date).slice(0, 7); }
  function shiftMonthValue(month = monthOf(), offset = 0) {
    const [year, monthNumber] = String(month).split("-").map(Number);
    const date = new Date(year, monthNumber - 1 + number(offset), 1);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
  }
  function statementMonthForEntry(entry, cardAccount) {
    if (entry?.statementMonthOverride) return normalizeLedgerMonth(entry.statementMonthOverride);
    if (entry?.billMonth) return normalizeLedgerMonth(entry.billMonth);
    const date = normalizeLedgerDate(entry?.postedDate || entry?.date || "");
    const month = date.slice(0, 7), day = number(date.slice(8, 10)), statementDay = Math.min(31, Math.max(1, number(cardAccount?.statementDay) || 5));
    return month && statementDay && day > statementDay ? shiftMonthValue(month, 1) : month;
  }
  function creditBillEntriesForPeriod(ledger, card, billMonth) {
    const cardAccount = (ledger.accounts || []).find(row => row.name === card), previousMonth = shiftMonthValue(billMonth, -1);
    const previousBill = (ledger.creditBills || []).find(row => row.card === card && row.billMonth === previousMonth);
    return (ledger.entries || []).filter(row => {
      if (row.account !== card) return false;
      if (row.isReconciliationAdjustment || row.manualPaymentComplete || row.statementExclusions?.[billMonth]) return false;
      // A checked transaction belongs to that statement even if the account's
      // closing day or legacy month metadata later changes.
      const checkedBills = (ledger.creditBills || []).filter(bill =>
        bill.card === card && (
          row.statementChecks?.[bill.id] ||
          ((bill.paid || bill.reconciled) && !(row.statementStatus === "deferred" && row.statementMonthOverride && row.statementMonthOverride !== bill.billMonth) && (ledger.creditStatementChecks || []).some(check =>
            check.card === card &&
            (check.creditBillId ? check.creditBillId === bill.id : check.billMonth === bill.billMonth) &&
            ((check.matchedKeys || []).includes(row.id) || (check.matchedEntries || []).some(item => item.id === row.id))))
        ));
      if (checkedBills.length) return checkedBills.some(bill => bill.billMonth === billMonth);
      const entryMonth = statementMonthForEntry(row, cardAccount);
      if (entryMonth === billMonth) return true;
      return entryMonth === previousMonth && previousBill && !previousBill.paid && !previousBill.reconciled && !row.statementChecks?.[previousBill.id];
    });
  }
  function daysInMonth(month = monthOf()) {
    const [year, monthNumber] = String(month).split("-").map(Number);
    return new Date(year, monthNumber, 0).getDate();
  }
  function recurringAnnualMonth(rule, fallback = monthOf()) {
    const month = Number(rule?.annualMonth);
    if (Number.isInteger(month) && month >= 1 && month <= 12) return month;
    return Number(String(rule?.startMonth || rule?.createdAt || fallback).slice(5, 7));
  }
  function recurringDatesForMonth(rule, month = monthOf()) {
    const cycle = ["weekly", "monthly", "yearly"].includes(rule?.cycle) ? rule.cycle : "monthly";
    const endDate = String(rule?.endDate || "");
    const startMonth = String(rule?.startMonth || rule?.createdAt || "").slice(0, 7);
    const startDate = String(rule?.startDate || rule?.createdAt || "").slice(0, 10);
    if (startMonth && month < startMonth) return [];
    const dates = [];
    if (cycle === "weekly") {
      const targetDow = number(rule?.day) >= 7 ? 0 : Math.max(1, number(rule?.day) || 1);
      for (let day = 1; day <= daysInMonth(month); day += 1) {
        const date = `${month}-${String(day).padStart(2, "0")}`;
        if (new Date(`${date}T00:00:00`).getDay() === targetDow && (!startDate || date >= startDate) && (!endDate || date <= endDate)) dates.push(date);
      }
      return dates;
    }
    if (cycle === "yearly") {
      if (Number(month.slice(5, 7)) !== recurringAnnualMonth(rule, month)) return [];
    }
    const date = `${month}-${String(Math.min(Math.max(1, number(rule?.day) || 1), daysInMonth(month))).padStart(2, "0")}`;
    return (!startDate || date >= startDate) && (!endDate || date <= endDate) ? [date] : [];
  }
  function recurringScheduledDate(entry) { return String(entry?.scheduledDate || entry?.date || ""); }
  function matchesRecurringRule(entry, rule, scheduledDate) {
    if (!entry || !rule || String(entry.date || "") !== scheduledDate) return false;
    if (entry.recurringId === rule.id) return true;
    return !entry.recurringId && String(entry.merchant || "") === String(rule.name || "") && String(entry.note || "").includes("固定收支") &&
      (entry.type === "income" ? "income" : "expense") === (rule.type === "income" ? "income" : "expense") &&
      String(entry.account || "") === String(rule.account || "") && number(entry.amount) === number(rule.amount);
  }
  function recurringOccurrences(ledger, month = monthOf(), asOf = localDate()) {
    const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
    return (ledger?.recurringRules || []).flatMap(rule => recurringDatesForMonth(rule, month).map(scheduledDate => {
      const existing = entries.find(row => matchesRecurringRule(row, rule, scheduledDate));
      if (existing?.recurringSkipped) return null;
      const date = String(existing?.date || scheduledDate);
      return {
        id: existing?.id || `projected:${rule.id}:${scheduledDate}`, sourceId: existing?.id || "", ruleId: rule.id,
        type: existing ? (existing.type === "income" ? "income" : "expense") : (rule.type === "income" ? "income" : "expense"), date, scheduledDate,
        amount: number(existing?.amount ?? rule.amount), category: existing?.category || rule.category || "未分類",
        item: existing?.item || rule.item || "", account: existing?.account || rule.account || "",
        merchant: existing?.merchant || rule.name || "固定收支", note: existing?.note || "固定收支預定項目",
        pending: Boolean(date > asOf), virtual: !existing, recurringId: rule.id
      };
    }).filter(Boolean));
  }
  function materializeDueRecurring(ledger, asOf = localDate()) {
    if (!ledger || !Array.isArray(ledger.entries)) return 0;
    const month = monthOf(asOf);
    let created = 0;
    (ledger.recurringRules || []).forEach(rule => recurringDatesForMonth(rule, month).forEach(scheduledDate => {
      if (scheduledDate > asOf) return;
      const existing = ledger.entries.find(row => matchesRecurringRule(row, rule, scheduledDate));
      if (existing) { if (!existing.recurringId) Object.assign(existing, { id: existing.id || uid("entry"), recurringId: rule.id, scheduledDate, recurringRealizedAt: existing.recurringRealizedAt || nowIso() }); return; }
      ledger.entries.push({
        id: uid("entry"), type: rule.type === "income" ? "income" : "expense", date: scheduledDate,
        amount: Math.max(0, number(rule.amount)), category: rule.category || "未分類", item: rule.item || "",
        account: rule.account || "", merchant: rule.name || "固定收支", note: "固定收支到期自動入帳",
        recurringId: rule.id, scheduledDate, recurringRealizedAt: nowIso(), createdAt: nowIso()
      });
      created += 1;
    }));
    return created;
  }

  function repairRecurringEntries() {
    const { ledger, assets } = load();
    let linked = 0, removed = 0;
    const groups = new Map();
    (ledger.entries || []).forEach(entry => {
      const rule = (ledger.recurringRules || []).find(item => matchesRecurringRule(entry, item, String(entry.date || "")));
      if (!rule) return;
      if (!entry.id) { entry.id = uid("entry"); linked += 1; }
      if (entry.recurringId !== rule.id || entry.scheduledDate !== entry.date) { Object.assign(entry, { recurringId: rule.id, scheduledDate: entry.date, recurringRealizedAt: entry.recurringRealizedAt || nowIso() }); linked += 1; }
      const key = `${rule.id}|${entry.date}`;
      const rows = groups.get(key) || []; rows.push(entry); groups.set(key, rows);
    });
    const duplicateIds = new Set(), correctedDates = [];
    groups.forEach(rows => rows.sort((a,b)=>String(a.createdAt||a.recurringRealizedAt||"").localeCompare(String(b.createdAt||b.recurringRealizedAt||"")) || String(a.id).localeCompare(String(b.id))).slice(1).forEach(row => { duplicateIds.add(row.id); correctedDates.push(row.date); recycle(ledger, "entry", row); removed += 1; }));
    if (!linked && !removed) return { linked, removed, changed: false };
    ledger.entries = ledger.entries.filter(row => !duplicateIds.has(row.id));
    amendClosedMonthSnapshots(ledger, correctedDates);
    persist(ledger, assets, "修復重複固定收支入帳");
    return { linked, removed, changed: true };
  }
  function number(value) { const result = Number(value); return Number.isFinite(result) ? result : 0; }
  // Financial amounts use integer minor units when summing to avoid binary
  // floating-point drift (for example 0.1 + 0.2). Round only at currency
  // posting boundaries; valuation and FX calculations keep their precision.
  function roundMoney(value, fractionDigits = 2) {
    const scale = 10 ** fractionDigits;
    return Math.round((number(value) + Number.EPSILON * Math.sign(number(value))) * scale) / scale;
  }
  function sumMoney(rows, amountOf = row => row) {
    return roundMoney(rows.reduce((sum, row) => sum + Math.round(number(amountOf(row)) * 100), 0) / 100);
  }
  function normalizeCurrency(value) { return String(value || "TWD").trim().toUpperCase() || "TWD"; }
  function unique(list) { return [...new Set((list || []).filter(Boolean))]; }

  function ensureLedger(input) {
    const value = input && typeof input === "object" ? input : {};
    return {
      ...clone(emptyLedger), ...value,
      entries: Array.isArray(value.entries) ? value.entries : [],
      transfers: Array.isArray(value.transfers) ? value.transfers : [],
      creditBills: Array.isArray(value.creditBills) ? value.creditBills : [],
      creditInstallments: Array.isArray(value.creditInstallments) ? value.creditInstallments : [],
      templates: Array.isArray(value.templates) ? value.templates : [],
      recurringRules: Array.isArray(value.recurringRules) ? value.recurringRules : [],
      budgets: Array.isArray(value.budgets) ? value.budgets : [],
      reconciliations: Array.isArray(value.reconciliations) ? value.reconciliations : [],
      creditStatementChecks: Array.isArray(value.creditStatementChecks) ? value.creditStatementChecks : [],
      recycleBin: Array.isArray(value.recycleBin) ? value.recycleBin : [],
      monthCloseouts: Array.isArray(value.monthCloseouts) ? value.monthCloseouts : [],
      categoryRules: Array.isArray(value.categoryRules) ? value.categoryRules : [],
      loans: Array.isArray(value.loans) ? value.loans : [],
      goals: Array.isArray(value.goals) ? value.goals : [],
      annualPlans: Array.isArray(value.annualPlans) ? value.annualPlans : [],
      auditJournal: Array.isArray(value.auditJournal) ? value.auditJournal : [],
      budgetRollovers: value.budgetRollovers && typeof value.budgetRollovers === "object" ? value.budgetRollovers : {},
      categories: value.categories && typeof value.categories === "object" ? value.categories : { income: [], expense: [] },
      items: value.items && typeof value.items === "object" ? value.items : { income: {}, expense: {} },
      accounts: Array.isArray(value.accounts) ? value.accounts : [],
      methods: Array.isArray(value.methods) ? value.methods : []
    };
  }

  function ensureAssets(input) {
    const value = input && typeof input === "object" ? input : {};
    const result = { ...clone(emptyAssets), ...value };
    ["tw", "us", "cash", "cards", "gold", "silver", "funds", "usdFunds", "dca", "dcaTargets", "dcaSchedules", "purchaseRecords", "dividends", "assetSnapshots", "budget", "pnlCalendar"].forEach(key => {
      if (!Array.isArray(result[key])) result[key] = [];
    });
    result.fxRates = { ...emptyAssets.fxRates, ...(value.fxRates || {}), TWD: 1 };
    result.rates = { ...emptyAssets.rates, ...(value.rates || {}) };
    result.marketPrices = value.marketPrices && typeof value.marketPrices === "object" ? value.marketPrices : {};
    result.marketDataMeta = value.marketDataMeta && typeof value.marketDataMeta === "object" ? value.marketDataMeta : {};
    result.valuationCache = value.valuationCache && typeof value.valuationCache === "object" ? value.valuationCache : {};
    const paper = result.purchaseRecords.filter(row => /^(AI-)?PAPER-/.test(row.brokerFillId || '') || row.externalSource === 'auto-trading-center');
    result.paperPurchaseRecords = [...new Map([...(Array.isArray(value.paperPurchaseRecords) ? value.paperPurchaseRecords : []), ...paper].map(row => [row.brokerFillId || row.id, row])).values()];
    result.purchaseRecords = result.purchaseRecords.filter(row => !paper.includes(row));
    applyLegacyStockZero(result);
    return result;
  }

  function applyLegacyStockZero(assets) {
    const directive=(assets.stockHoldingCorrections||[]).find(r=>r.id==='legacy-stock-zero'&&r.scope==='tw-us');
    const cutoff=Date.parse(directive?.updatedAt||'');if(!Number.isFinite(cutoff))return assets;
    for(const group of ['tw','us'])for(const row of assets[group]||[]){
      const time=Math.max(0,...[row.updatedAt,row.createdAt,row.reconciledAt].map(v=>Date.parse(v||'')||0));
      if(time>cutoff)continue;
      const fields=['shares','units','quantity','marketValue','value','currentValue'];
      if(fields.some(f=>number(row[f])!==0)){
        if(row.legacyBeforeZero===undefined)row.legacyBeforeZero=Object.fromEntries(fields.filter(f=>f in row).map(f=>[f,row[f]]));
        if(row.legacySharesBeforeTradeSync===undefined)row.legacySharesBeforeTradeSync=number(row.shares??row.units??row.quantity);
      }
      row.shares=0;for(const f of fields)if(f in row)row[f]=0;
      row.tradeManaged=true;row.reconciledAt=directive.updatedAt;row.updatedAt=directive.updatedAt;
    }
    return assets;
  }

  function normalizeLedgerDates(ledger) {
    let changed = false;
    const setDate = (row, key) => { const next = normalizeLedgerDate(row?.[key]); if (next && next !== row?.[key]) { row[key] = next; changed = true; } };
    const setMonth = (row, key) => { const next = normalizeLedgerMonth(row?.[key]); if (next && next !== row?.[key]) { row[key] = next; changed = true; } };
    (ledger.entries || []).forEach(row => { setDate(row, "date"); setDate(row, "postedDate"); setDate(row, "scheduledDate"); setMonth(row, "statementMonthOverride"); setMonth(row, "billMonth"); });
    (ledger.transfers || []).forEach(row => setDate(row, "date"));
    (ledger.creditBills || []).forEach(row => { setMonth(row, "billMonth"); setDate(row, "dueDate"); });
    (ledger.creditStatementChecks || []).forEach(row => setMonth(row, "billMonth"));
    return changed;
  }

  function preferences() {
    const value = readJson(KEYS.preferences, {});
    if (!value.deviceId) {
      value.deviceId = uid("device");
      value.createdAt = nowIso();
      writeJson(KEYS.preferences, value);
    }
    return value;
  }

  function fxRate(assets, currency) {
    const code = normalizeCurrency(currency);
    if (code === "TWD") return 1;
    return number(assets.fxRates?.[code] ?? (code === "USD" ? assets.rates?.usd : 1)) || 1;
  }

  function normalizeInvestmentMarket(value) {
    const market = String(value || "TW").trim().toUpperCase();
    return ["TW", "US", "FUND", "USD_FUND"].includes(market) ? market : "TW";
  }

  function marketCurrency(market) {
    return ["US", "USD_FUND"].includes(normalizeInvestmentMarket(market)) ? "USD" : "TWD";
  }

  function marketAssetClass(market) {
    return ({ TW: "tw", US: "us", FUND: "funds", USD_FUND: "usdFunds" })[normalizeInvestmentMarket(market)];
  }

  function buildEvents(ledger, assets) {
    const accountMap = new Map((ledger.accounts || []).map(row => [row.name, row]));
    // A reconciliation creates a balancing entry so account balances remain
    // correct.  It is not income or spending, however, and must never affect
    // cash-flow, budgets, or category statistics.
    const reconciliationEntryIds = new Set((ledger.reconciliations || []).map(row => row.entryId).filter(Boolean));
    const entries = (ledger.entries || []).filter(row => !row.recurringSkipped).map(row => {
      const account = accountMap.get(row.account);
      const currency = normalizeCurrency(account?.currency || row.currency || "TWD");
      const amount = number(row.amount);
      return {
        id: `entry:${row.id || uid("legacy")}`, sourceId: row.id || "", kind: row.type === "income" ? "income" : "expense",
        date: row.date || "", title: row.merchant || row.item || row.category || (row.type === "income" ? "收入" : "支出"),
        category: row.category || "未分類", account: row.account || "", currency, amount,
        twdAmount: amount * fxRate(assets, currency), direction: row.type === "income" ? 1 : -1,
        pending: Boolean(row.date && String(row.date) > localDate()), note: row.note || "",
        isReconciliationAdjustment: Boolean(row.isReconciliationAdjustment || reconciliationEntryIds.has(row.id)), raw: row
      };
    });
    const transfers = (ledger.transfers || []).map(row => ({
      id: `transfer:${row.id || uid("legacy")}`, sourceId: row.id || "", kind: "transfer", date: row.date || "",
      title: `${row.fromAccount || "來源帳戶"} → ${row.toAccount || "目的帳戶"}`, category: "帳戶移轉",
      account: row.fromAccount || "", toAccount: row.toAccount || "", currency: "TWD", amount: number(row.fromAmount),
      twdAmount: number(row.fromAmount), direction: 0, note: row.note || "", raw: row
    }));
    const investments = (assets.purchaseRecords || []).map(row => {
      const currency = normalizeCurrency(row.currency || marketCurrency(row.market));
      const gross = number(row.price) * number(row.shares);
      const total = row.type === "sell" ? gross - number(row.fee) - number(row.tax) : gross + number(row.fee) + number(row.tax);
      return {
        id: `trade:${row.id || [row.date, row.market, row.code, row.type, row.shares, row.price].join(":")}`,
        sourceId: row.id || "", kind: row.type === "sell" ? "investment_sell" : "investment_buy", date: row.date || "",
        title: `${row.type === "sell" ? "賣出" : "買入"} ${row.code || row.name || "投資標的"}`, category: "投資交易",
        account: row.cashAccount || "", currency, amount: total, twdAmount: tradeTwdAmount(row,assets),
        direction: row.type === "sell" ? 1 : -1, note: row.note || "", raw: row
      };
    });
    const dividends = (assets.dividends || []).map(row => {
      const currency = normalizeCurrency(row.currency || "TWD");
      return {
        id: `dividend:${row.id || [row.date, row.source, row.amount].join(":")}`, sourceId: row.id || "", kind: "dividend",
        date: row.date || "", title: `${row.source || "投資標的"} 股息`, category: "股息", account: row.cashAccount || "",
        currency, amount: number(row.amount), twdAmount: number(row.amount) * fxRate(assets, currency), direction: 1,
        note: row.note || "", raw: row
      };
    });
    const loanEvents = (ledger.loanPayments || []).flatMap(row => [
      { id:`loan-interest:${row.id}`,sourceId:row.id,kind:"expense",date:row.date,title:`${row.name} 利息`,category:"貸款利息",account:row.account,currency:"TWD",amount:row.interest,twdAmount:row.interest,direction:-1,pending:row.date>localDate(),raw:row },
      { id:`loan-principal:${row.id}`,sourceId:row.id,kind:"loan_principal",date:row.date,title:`${row.name} 本金償還`,category:"貸款本金",account:row.account,currency:"TWD",amount:row.principal,twdAmount:row.principal,direction:0,pending:row.date>localDate(),raw:row }
    ]);
    return [...entries, ...transfers, ...investments, ...dividends, ...loanEvents].map(row=>({...row,pending:Boolean(row.date&&row.date>localDate())})).sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id)));
  }

  function tradeNetAmount(row) {
    const gross = number(row.price) * number(row.shares), fees = number(row.fee) + number(row.tax);
    return row.type === 'sell' ? gross - fees : gross + fees;
  }
  function tradeTwdAmount(row, assets) {
    const currency = normalizeCurrency(row.currency || marketCurrency(row.market));
    if (row.actualSettlementCurrency === 'TWD' && Number(row.actualSettlementAmount) > 0) return Number(row.actualSettlementAmount);
    return tradeNetAmount(row) * (number(row.bookedFxRate) || number(assets.fxHistory?.[row.date]?.[currency]) || fxRate(assets,currency));
  }
  function tradeAccountAmount(row, account, assets) {
    if (row.actualSettlementCurrency === normalizeCurrency(account.currency) && Number(row.actualSettlementAmount) > 0) return Number(row.actualSettlementAmount);
    return tradeTwdAmount(row, assets) / (number(row.bookedAccountFxRate) || number(assets.fxHistory?.[row.date]?.[account.currency]) || fxRate(assets,account.currency || 'TWD'));
  }
  function tradeSettlementFields(values, ledger, assets, old = {}) {
    const row = {...old,...values}, result = {};
    for (const key of ['actualSettlementAmount','tradeExchangeRate']) {
      const value = row[key];
      if (value !== undefined && value !== null && value !== '' && (!Number.isFinite(Number(value)) || Number(value) <= 0)) throw new Error('交割金額與匯率須為正數，未知請留空');
      result[key] = value === undefined || value === null || value === '' ? null : Number(value);
    }
    const account = ledger.accounts.find(a=>a.name===row.cashAccount), currency = normalizeCurrency(row.currency || marketCurrency(row.market));
    if (result.actualSettlementAmount !== null && (!account || account.type === '信用卡')) throw new Error('請先選擇有效的交割帳戶');
    if (result.actualSettlementAmount !== null && old.actualSettlementAmount && old.cashAccount !== row.cashAccount && values.actualSettlementCurrency === undefined) throw new Error('變更交割帳戶時，請重新核對實際交割金額與幣別');
    result.actualSettlementCurrency = result.actualSettlementAmount === null ? '' : normalizeCurrency(account.currency);
    if (values.actualSettlementCurrency && values.actualSettlementCurrency !== result.actualSettlementCurrency && result.actualSettlementAmount !== null) throw new Error('交割金額幣別與帳戶不符，請重新輸入');
    result.settlementDate = row.settlementDate || '';
    if (result.settlementDate && (!/^\d{4}-\d{2}-\d{2}$/.test(result.settlementDate) || result.settlementDate < row.date)) throw new Error('交割日期不能早於成交日期');
    result.settlementStatus = row.settlementStatus || '';
    if (result.settlementStatus && !['pending','settled'].includes(result.settlementStatus)) throw new Error('交割狀態無效');
    if (result.settlementStatus==='settled' && old.settlementStatus!=='settled') result.settlementConfirmedAt=nowIso();
    if (result.settlementStatus==='pending') result.settlementConfirmedAt='';
    if (values.fee !== undefined) result.feeConfirmed = values.fee !== '';
    if (result.actualSettlementAmount !== null && !(tradeNetAmount(row)>0)) throw new Error('請先填寫有效成交金額與費稅');
    if (result.actualSettlementAmount !== null && currency===normalizeCurrency(account.currency) && Math.abs(result.actualSettlementAmount-tradeNetAmount(row))>0.010001) throw new Error('同幣別交割金額應等於含費稅總額，請先核對成交價與費稅');
    const accountRate = account ? (normalizeCurrency(account.currency)==='TWD'?1:number(row.bookedAccountFxRate)||number(assets.fxHistory?.[row.date]?.[account.currency])||fxRate(assets,account.currency)) : 1;
    if (result.actualSettlementAmount !== null) {
      result.bookedAccountFxRate = accountRate;
      result.bookedFxRate = currency === normalizeCurrency(account.currency) ? accountRate : result.actualSettlementAmount * accountRate / tradeNetAmount(row);
    } else if (result.tradeExchangeRate !== null) {
      result.bookedFxRate = result.tradeExchangeRate;
      result.bookedAccountFxRate = accountRate;
    } else if (old.actualSettlementAmount || old.tradeExchangeRate) {
      result.bookedFxRate = currency==='TWD'?1:number(assets.fxHistory?.[row.date]?.[currency])||fxRate(assets,currency);
    }
    return result;
  }
  function accountBalances(ledger, assets, asOf = localDate()) {
    const balances = new Map();
    const accountMap = new Map();
    (ledger.accounts || []).forEach(account => {
      accountMap.set(account.name, account);
      // Legacy screens stored credit-card debt as a negative opening balance,
      // while the unified ledger uses a positive amount for a liability.
      balances.set(account.name, account.type === "信用卡" ? Math.abs(number(account.openingBalance)) : number(account.openingBalance));
    });
    (ledger.entries || []).filter(row => !row.recurringSkipped && (!row.date || String(row.date) <= asOf)).forEach(row => {
      if (!balances.has(row.account)) return;
      const account = accountMap.get(row.account);
      const amount = number(row.amount);
      const multiplier = account?.type === "信用卡" ? (row.type === "income" ? -1 : 1) : (row.type === "income" ? 1 : -1);
      balances.set(row.account, number(balances.get(row.account)) + amount * multiplier);
    });
    (ledger.transfers || []).filter(row => !row.date || String(row.date) <= asOf).forEach(row => {
      const from = accountMap.get(row.fromAccount);
      const to = accountMap.get(row.toAccount);
      if (from) balances.set(from.name, number(balances.get(from.name)) + number(row.fromAmount) * (from.type === "信用卡" ? 1 : -1));
      if (to) balances.set(to.name, number(balances.get(to.name)) + number(row.toAmount) * (to.type === "信用卡" ? -1 : 1));
      const feeAccount = accountMap.get(row.feeAccount);
      if (feeAccount && number(row.feeAmount)) balances.set(feeAccount.name, number(balances.get(feeAccount.name)) - number(row.feeAmount));
    });
    (assets.purchaseRecords || []).filter(row => row.cashAccount && (!row.date || String(row.date) <= asOf)).forEach(row => {
      if (!balances.has(row.cashAccount)) return;
      const account = accountMap.get(row.cashAccount);
      const accountAmount = (row.type === 'sell' ? 1 : -1) * tradeAccountAmount(row,account,assets);
      balances.set(row.cashAccount, number(balances.get(row.cashAccount)) + accountAmount);
    });
    (assets.dividends || []).filter(row => row.cashAccount && (!row.date || String(row.date) <= asOf)).forEach(row => {
      if (balances.has(row.cashAccount)) {
        const account = accountMap.get(row.cashAccount);
        const accountAmount = number(row.amount) * (number(row.bookedFxRate) || number(assets.fxHistory?.[row.date]?.[row.currency]) || fxRate(assets, row.currency || "TWD")) / (number(row.bookedAccountFxRate) || number(assets.fxHistory?.[row.date]?.[account?.currency]) || fxRate(assets, account?.currency || "TWD"));
        balances.set(row.cashAccount, number(balances.get(row.cashAccount)) + accountAmount);
      }
    });
    (ledger.loanPayments || []).filter(row=>row.date<=asOf).forEach(row=>{if(balances.has(row.account))balances.set(row.account,number(balances.get(row.account))-number(row.amount));});
    return (ledger.accounts || []).map(account => {
      let pendingBuy=0,pendingSell=0;
      for(const r of assets.purchaseRecords||[]){if(r.cashAccount!==account.name||r.settlementStatus!=='pending'||r.date>asOf)continue;const amount=tradeAccountAmount(r,account,assets);if(r.type==='buy')pendingBuy+=amount;else if(r.type==='sell')pendingSell+=amount;}
      const balance=number(balances.get(account.name));return {...account,balance,twdBalance:balance*fxRate(assets,account.currency),pendingBuy:roundMoney(pendingBuy),pendingSell:roundMoney(pendingSell),settlementBalance:roundMoney(balance+pendingBuy-pendingSell),availableBalance:roundMoney(balance-pendingSell)};
    });
  }

  function holdingValue(row, assets, fallbackCurrency) {
    const currency = normalizeCurrency(row.currency || fallbackCurrency || "TWD");
    const direct = number(row.marketValue ?? row.value ?? row.currentValue);
    const units = number(row.shares ?? row.units ?? row.quantity ?? row.weight ?? row.grams ?? row.ounces);
    const price = number(row.price ?? row.currentPrice ?? row.nav ?? row.unitPrice);
    return (direct || units * price) * fxRate(assets, currency);
  }

  function stockTradeKey(row) {
    const market = normalizeInvestmentMarket(row.market);
    const code = String(row.code || "").trim().toUpperCase();
    const currency = normalizeCurrency(row.currency || marketCurrency(market));
    return code ? `${market}:${code}:${currency}` : "";
  }

  function marketQuoteKey(market, code) {
    const normalizedMarket = normalizeInvestmentMarket(market);
    const normalizedCode = String(code || "").trim().toUpperCase();
    return normalizedCode ? `${normalizedMarket}:${normalizedCode}` : "";
  }

  function marketQuote(assets, market, code) {
    return assets.marketPrices?.[marketQuoteKey(market, code)] || null;
  }

  function manualStockRows(assets) {
    return [
      ...(assets.tw || []).map(row => ({ ...row, assetClass: "tw", market: "TW", currency: normalizeCurrency(row.currency || "TWD"), manualId: row.id || "" })),
      ...(assets.us || []).map(row => ({ ...row, assetClass: "us", market: "US", currency: normalizeCurrency(row.currency || "USD"), manualId: row.id || "" })),
      ...(assets.funds || []).map(row => ({ ...row, assetClass: "funds", market: "FUND", currency: normalizeCurrency(row.currency || "TWD"), manualId: row.id || "" })),
      ...(assets.usdFunds || []).map(row => ({ ...row, assetClass: "usdFunds", market: "USD_FUND", currency: normalizeCurrency(row.currency || "USD"), manualId: row.id || "" }))
    ].map(row => ({ ...row, key: stockTradeKey(row) }));
  }

  function stockPositionSummary(assets) {
    const epsilon = 0.000001;
    const manual = manualStockRows(assets);
    const manualByKey = new Map();
    manual.forEach(row => {
      if (!row.key || row.consolidatedIntoHoldingId) return;
      const previous=manualByKey.get(row.key);
      if (!previous || (Date.parse(row.reconciledAt||'')||0)>(Date.parse(previous.reconciledAt||'')||0)) manualByKey.set(row.key,row);
    });
    const positions = new Map();
    const tradeDetails = [];
    (assets.purchaseRecords || []).map((row, index) => ({ row, index })).filter(({row})=>!row.date||row.date<=localDate()).sort((a, b) => String(a.row.date || "").localeCompare(String(b.row.date || "")) || a.index - b.index).forEach(({ row, index }) => {
      const key = stockTradeKey(row);
      const shares = Math.max(0, number(row.shares));
      if (!key || !shares) return;
      const type = row.type === "sell" ? "sell" : "buy";
      const market = normalizeInvestmentMarket(row.market);
      const position = positions.get(key) || {
        key, market, assetClass: marketAssetClass(market),
        currency: normalizeCurrency(row.currency || marketCurrency(market)),
        code: String(row.code || "").trim().toUpperCase(), name: row.name || "", bought: 0, sold: 0,
        rawShares: 0, basis: 0, twdBasis: 0, twdBasisEstimated: false, realized: 0, lastPrice: 0, lastDate: ""
      };
      const gross = shares * Math.max(0, number(row.price));
      const fees = Math.max(0, number(row.fee)) + Math.max(0, number(row.tax));
      position.name = row.name || position.name;
      if (number(row.price) > 0) position.lastPrice = number(row.price);
      position.lastDate = String(row.date || position.lastDate);
      if (type === "sell") {
        const available = Math.max(0, position.rawShares);
        const appliedShares = Math.min(shares, available);
        const averageCost = available > epsilon ? position.basis / available : 0;
        const soldBasis = averageCost * appliedShares;
        const twdSoldBasis = available > epsilon ? position.twdBasis / available * appliedShares : 0;
        const proceeds = Math.max(0, gross - fees);
        const realized = proceeds - soldBasis;
        position.sold += shares;
        position.rawShares -= shares;
        position.basis = Math.max(0, position.basis - soldBasis);
        position.twdBasis = Math.max(0, position.twdBasis - twdSoldBasis);
        position.realized += realized;
        tradeDetails.push({
          ...row, currency: position.currency, sourceId: row.id || "", originalIndex: index, key, type, shares,
          price: Math.max(0, number(row.price)), fee: Math.max(0, number(row.fee)), tax: Math.max(0, number(row.tax)),
          gross, fees, netAmount: proceeds, twdNetAmount: tradeTwdAmount(row,assets), averageCost, soldBasis, realized,
          twdSoldBasis, twdRealized: tradeTwdAmount(row,assets) - twdSoldBasis,
          realizedRate: soldBasis > epsilon ? realized / soldBasis * 100 : 0,
          remainingShares: Math.max(0, position.rawShares), oversold: shares > available + epsilon
        });
      } else {
        const totalCost = gross + fees;
        if (position.rawShares <= epsilon) position.twdBasisEstimated = false;
        position.bought += shares;
        position.rawShares += shares;
        position.basis += totalCost;
        position.twdBasis += tradeTwdAmount(row,assets);
        position.twdBasisEstimated ||= position.currency !== 'TWD' && !(number(row.bookedFxRate)>0 || number(assets.fxHistory?.[row.date]?.[position.currency])>0 || row.actualSettlementCurrency==='TWD'&&Number(row.actualSettlementAmount)>0);
        tradeDetails.push({
          ...row, currency: position.currency, sourceId: row.id || "", originalIndex: index, key, type, shares,
          price: Math.max(0, number(row.price)), fee: Math.max(0, number(row.fee)), tax: Math.max(0, number(row.tax)),
          gross, fees, netAmount: totalCost, twdNetAmount: tradeTwdAmount(row,assets),
          averageCost: position.rawShares > epsilon ? position.basis / position.rawShares : 0,
          soldBasis: 0, realized: null, realizedRate: null,
          remainingShares: Math.max(0, position.rawShares), oversold: false
        });
      }
      positions.set(key, position);
    });
    const rows = [...positions.values()].map(position => {
      const manualRow = manualByKey.get(position.key);
      const shares = Math.max(0, position.rawShares);
      const manualShares = Math.max(0, number(manualRow?.shares ?? manualRow?.units ?? manualRow?.quantity));
      const quote = marketQuote(assets, position.market, position.code);
      const currentPrice = number(quote?.price) || number(manualRow?.currentPrice ?? manualRow?.price ?? manualRow?.marketPrice ?? manualRow?.nav ?? manualRow?.unitPrice) || position.lastPrice;
      const averageCost = shares > epsilon ? position.basis / shares : 0;
      return {
        ...position, shares, manualShares, currentPrice, averageCost, quoteFetchedAt:quote?.fetchedAt||manualRow?.priceUpdatedAt||'', quoteSource:quote?.source||'',
        value: shares * currentPrice * fxRate(assets, position.currency),
        closed: position.bought > 0 && shares <= epsilon,
        oversold: position.rawShares < -epsilon,
        manualId: manualRow?.manualId || "",
        manualAssetClass: manualRow?.assetClass || position.assetClass,
        reconciledAt: manualRow?.reconciledAt || "",
        discrepancy: Boolean(manualRow && Math.abs(manualShares - shares) > epsilon),
        source: "trades"
      };
    });
    const managedKeys = new Set(rows.map(row => row.key));
    const manualOnly = manual.filter(row => !row.key || !managedKeys.has(row.key)).map(row => {
      const shares = Math.max(0, number(row.shares ?? row.units ?? row.quantity));
      const quote = marketQuote(assets, row.market, row.code);
      const currentPrice = number(quote?.price) || number(row.currentPrice ?? row.price ?? row.marketPrice ?? row.nav ?? row.unitPrice);
      const directValue = number(row.marketValue ?? row.value ?? row.currentValue);
      return { ...row, shares, currentPrice, quoteFetchedAt:quote?.fetchedAt||row.priceUpdatedAt||'', quoteSource:quote?.source||'', value: (directValue || shares * currentPrice) * fxRate(assets, row.currency), closed: shares <= epsilon && directValue <= epsilon, source: "manual" };
    });
    return {
      active: rows.filter(row => !row.closed),
      closed: rows.filter(row => row.closed),
      manualOnly: manualOnly.filter(row => !row.closed),
      discrepancies: rows.filter(row => row.discrepancy || row.oversold),
      managedKeys: [...managedKeys],
      trades: tradeDetails.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || b.originalIndex - a.originalIndex)
    };
  }

  function assetSummary(ledger, assets) {
    const accounts = accountBalances(ledger, assets);
    const regularCash = accounts.filter(row => row.type !== "信用卡").reduce((sum, row) => sum + row.twdBalance, 0);
    const knownNames = new Set(accounts.map(row => row.name));
    // The legacy cash array predates the account ledger. Once formal accounts
    // exist, adding its unmatched rows would count old balances a second time.
    const manualCash = accounts.length ? 0 : (assets.cash || []).filter(row => !knownNames.has(row.bank)).reduce((sum, row) => sum + number(row.amount) * fxRate(assets, row.currency), 0);
    const creditDebt = accounts.filter(row => row.type === "信用卡").reduce((sum, row) => sum + Math.max(0, row.twdBalance), 0);
    // `assets.cards` is the pre-unified-card store.  Its rows are historical
    // snapshots, often named differently from the new account, so mixing it
    // with any formal credit-card account double-counts debt.
    const hasFormalCreditCards = accounts.some(row => row.type === "信用卡");
    const legacyCards = hasFormalCreditCards ? 0 : (assets.cards || []).filter(row => !knownNames.has(row.card)).reduce((sum, row) => sum + Math.max(0, number(row.amount)), 0);
    const stockPositions = stockPositionSummary(assets);
    const activeStocks = [...stockPositions.active, ...stockPositions.manualOnly];
    const tw = activeStocks.filter(row => row.market === "TW").reduce((sum, row) => sum + number(row.value), 0);
    const us = activeStocks.filter(row => row.market === "US").reduce((sum, row) => sum + number(row.value), 0);
    const funds = activeStocks.filter(row => ["FUND", "USD_FUND"].includes(row.market)).reduce((sum, row) => sum + number(row.value), 0);
    const gold = (assets.gold || []).reduce((sum, row) => sum + (holdingValue(row, assets, "TWD") || number(row.grams ?? row.quantity) * number(assets.rates?.goldGram)), 0);
    const silver = (assets.silver || []).reduce((sum, row) => sum + (holdingValue(row, assets, "TWD") || number(row.ounces ?? row.quantity) * number(assets.rates?.silverOz)), 0);
    const cash = regularCash + manualCash;
    const investment = tw + us + funds + gold + silver;
    const loanDebt = (ledger.loans || []).filter(row => !row.closed).reduce((sum, row) => sum + Math.max(0, number(row.balance)), 0);
    const liabilities = creditDebt + legacyCards + loanDebt;
    const totalAssets = cash + investment;
    return { accounts, cash, investment, totalAssets, liabilities, creditDebt: creditDebt + legacyCards, loanDebt, netWorth: totalAssets - liabilities, allocation: { tw, us, funds, gold: gold + silver, cash } };
  }

  function monthSummary(ledger, assets, month = monthOf()) {
    const rows = buildEvents(ledger, assets).filter(row => String(row.date || "").startsWith(month) && !row.pending && !row.isReconciliationAdjustment);
    const income = rows.filter(row => ["income", "dividend"].includes(row.kind)).reduce((sum, row) => sum + row.twdAmount, 0);
    const expense = rows.filter(row => row.kind === "expense").reduce((sum, row) => sum + row.twdAmount, 0);
    const investmentNet = rows.filter(row => row.kind.startsWith("investment_")).reduce((sum, row) => sum + row.twdAmount * row.direction, 0);
    const categorySpend = {};
    rows.filter(row => row.kind === "expense").forEach(row => { categorySpend[row.category] = number(categorySpend[row.category]) + row.twdAmount; });
    const budget = (ledger.budgets || []).reduce((sum, row) => sum + number(row.amount), 0);
    return { month, rows, income, expense, investmentNet, balance: income - expense, budget, budgetRemaining: budget ? budget - expense : null, categorySpend };
  }

  function averageMonthlyExpense(ledger, assets, count = 3) {
    const now = new Date();
    const months = Array.from({ length: count }, (_, index) => {
      const date = new Date(now.getFullYear(), now.getMonth() - index, 1);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
    });
    const values = months.map(month => monthSummary(ledger, assets, month).expense).filter(value => value > 0);
    return values.length ? values.reduce((a, b) => a + b, 0) / values.length : number(assets.safety?.monthlyExpense);
  }

  function alerts(ledger, assets) {
    const today = localDate();
    const inSevenDays = new Date(`${today}T00:00:00`); inSevenDays.setDate(inSevenDays.getDate() + 7);
    const seven = localDate(inSevenDays);
    const result = [];
    const summary = monthSummary(ledger, assets);
    (ledger.budgets || []).forEach(budget => {
      const spent = number(summary.categorySpend[budget.category]);
      const limit = number(budget.amount);
      if (limit && spent >= limit) result.push({ level: "danger", title: `${budget.category}已超出預算`, detail: `本月已使用 ${Math.round(spent).toLocaleString("zh-TW")}／${Math.round(limit).toLocaleString("zh-TW")}` });
      else if (limit && spent / limit >= 0.8) result.push({ level: "warning", title: `${budget.category}接近預算上限`, detail: `目前已使用 ${Math.round(spent / limit * 100)}%` });
    });
    (ledger.creditBills || []).filter(row => !row.paid && row.dueDate && row.dueDate <= seven).forEach(row => {
      result.push({ level: row.dueDate < today ? "danger" : "warning", title: `${row.card}帳單${row.dueDate < today ? "已逾期" : "即將到期"}`, detail: `${row.dueDate}｜${Math.round(number(row.amount)).toLocaleString("zh-TW")} 元` });
    });
    (ledger.loans || []).filter(row => !row.closed && row.nextDueDate && row.nextDueDate <= seven).forEach(row => {
      result.push({ level: row.nextDueDate < today ? "danger" : "warning", title: `${row.name || "貸款"}${row.nextDueDate < today ? "已逾期" : "即將繳款"}`, detail: `${row.nextDueDate}｜每期 ${Math.round(number(row.monthlyPayment)).toLocaleString("zh-TW")} 元` });
    });
    (ledger.goals || []).filter(row => !row.completed && row.targetDate && row.targetDate <= seven).forEach(row => {
      const progress = number(row.targetAmount) ? number(row.currentAmount) / number(row.targetAmount) : 0;
      result.push({ level: row.targetDate < today ? "danger" : "warning", title: `${row.name || "儲蓄目標"}${row.targetDate < today ? "已到期" : "即將到期"}`, detail: `目前完成 ${Math.round(progress * 100)}%｜目標日 ${row.targetDate}` });
    });
    const summaryAssets = assetSummary(ledger, assets);
    const avgExpense = averageMonthlyExpense(ledger, assets);
    const safetyMonths = avgExpense > 0 ? summaryAssets.cash / avgExpense : null;
    if (safetyMonths !== null && safetyMonths < 3) result.push({ level: "danger", title: "現金安全水位偏低", detail: `約可支應 ${safetyMonths.toFixed(1)} 個月支出` });
    else if (safetyMonths !== null && safetyMonths < 6) result.push({ level: "warning", title: "現金安全水位需留意", detail: `約可支應 ${safetyMonths.toFixed(1)} 個月支出` });
    const allocationTotal = Object.values(summaryAssets.allocation).reduce((a, b) => a + b, 0);
    Object.entries(summaryAssets.allocation).forEach(([key, value]) => {
      if (allocationTotal && key !== "cash" && value / allocationTotal > 0.55) result.push({ level: "warning", title: "資產配置集中", detail: `${({ tw: "台股", us: "美股", funds: "基金", gold: "貴金屬" })[key] || key}占比約 ${Math.round(value / allocationTotal * 100)}%` });
    });
    accountBalances(ledger, assets).filter(row => row.type !== "信用卡" && row.twdBalance < 0).forEach(row => result.push({ level: "danger", title: `${row.name}餘額為負`, detail: `請檢查漏記轉帳或期初餘額` }));
    if (!(assets.assetSnapshots || []).length) result.push({ level: "info", title: "尚未建立資產快照", detail: "建立快照後才能追蹤淨資產變化" });
    return result.slice(0, 12);
  }

  function addDays(dateString, days) {
    const date = new Date(`${dateString}T00:00:00`);
    date.setDate(date.getDate() + number(days));
    return localDate(date);
  }

  function projectedRecurring(ledger, assets, endDate) {
    const today = localDate();
    const startMonth = monthOf(today);
    const endMonth = monthOf(endDate);
    const accountMap = new Map((ledger.accounts || []).map(row => [row.name, row]));
    const months = [];
    for (let offset = 0; offset < 18; offset += 1) {
      const month = shiftMonthValue(startMonth, offset);
      if (month > endMonth) break;
      months.push(month);
    }
    return months.flatMap(month => recurringOccurrences(ledger, month, today)).filter(row => row.scheduledDate > today && row.scheduledDate <= endDate).map(row => {
      const currency = normalizeCurrency(accountMap.get(row.account)?.currency || "TWD");
      return { ...row, currency, twdAmount: number(row.amount) * fxRate(assets, currency) };
    });
  }

  function financialForecast(ledger, assets, horizons = [30, 60, 90]) {
    const today = localDate();
    const maxHorizon = Math.max(...horizons.map(number), 90);
    const recurring = projectedRecurring(ledger, assets, addDays(today, maxHorizon));
    const averageExpense = averageMonthlyExpense(ledger, assets);
    const recurringExpense90 = recurring.filter(row => row.type !== "income" && row.scheduledDate <= addDays(today, 90)).reduce((sum, row) => sum + row.twdAmount, 0);
    const fixedMonthlyExpense = recurringExpense90 / 3;
    const variableMonthlyExpense = Math.max(0, averageExpense - fixedMonthlyExpense);
    const openingCash = assetSummary(ledger, assets).cash;
    const rows = horizons.map(days => {
      const endDate = addDays(today, days);
      const scheduled = recurring.filter(row => row.scheduledDate <= endDate);
      const recurringIncome = scheduled.filter(row => row.type === "income").reduce((sum, row) => sum + row.twdAmount, 0);
      const recurringExpense = scheduled.filter(row => row.type !== "income").reduce((sum, row) => sum + row.twdAmount, 0);
      const bills = (ledger.creditBills || []).filter(row => !row.paid && row.dueDate && row.dueDate > today && row.dueDate <= endDate).reduce((sum, row) => sum + number(row.amount), 0);
      const variableExpense = variableMonthlyExpense * days / 30;
      const projectedCash = openingCash + recurringIncome - recurringExpense - bills - variableExpense;
      return { days, endDate, openingCash, recurringIncome, recurringExpense, bills, variableExpense, projectedCash };
    });
    const safetyTarget = averageExpense * Math.max(3, number(assets.safety?.safetyMonths) || 6);
    const investableAmount = Math.max(0, number(rows.find(row => row.days === 30)?.projectedCash ?? rows[0]?.projectedCash) - safetyTarget);
    return { asOf: today, averageExpense, fixedMonthlyExpense, variableMonthlyExpense, safetyTarget, investableAmount, rows };
  }

  function investmentPerformance(assets) {
    const positions = stockPositionSummary(assets);
    const activeValue = [...positions.active, ...positions.manualOnly].reduce((sum, row) => sum + number(row.value), 0);
    const managedCost = positions.active.reduce((sum, row) => sum + number(row.twdBasis), 0);
    const manualCost = positions.manualOnly.reduce((sum, row) => sum + number(row.cost ?? row.totalCost ?? 0) * fxRate(assets, row.currency), 0);
    const cost = managedCost + manualCost;
    const realized = positions.trades.filter(row => row.type === "sell").reduce((sum, row) => sum + number(row.twdRealized), 0);
    return { value: activeValue, cost, unrealized: activeValue - cost, unrealizedRate: cost ? (activeValue - cost) / cost * 100 : 0, realized };
  }

  function financialHealth(ledger, assets) {
    const summary = assetSummary(ledger, assets);
    const month = monthSummary(ledger, assets);
    const averageExpense = averageMonthlyExpense(ledger, assets);
    const safetyMonths = averageExpense > 0 ? summary.cash / averageExpense : 0;
    const debtRatio = summary.totalAssets > 0 ? summary.liabilities / summary.totalAssets : 0;
    const allocationValues = Object.values(summary.allocation).filter(value => value > 0);
    const allocationTotal = allocationValues.reduce((sum, value) => sum + value, 0);
    const largestAllocation = allocationTotal ? Math.max(...allocationValues) / allocationTotal : 1;
    const budgetUsage = month.budget ? month.expense / month.budget : null;
    const breakdown = {
      safety: Math.round(Math.min(30, Math.max(0, safetyMonths / 6 * 30))),
      cashflow: month.balance >= 0 ? 20 : Math.round(Math.max(0, 20 + month.balance / Math.max(month.expense, 1) * 20)),
      debt: Math.round(Math.max(0, 20 * (1 - Math.min(1, debtRatio / 0.5)))),
      budget: budgetUsage === null ? 8 : Math.round(Math.max(0, 15 * (1 - Math.max(0, budgetUsage - 0.8) / 0.7))),
      diversification: Math.round(Math.max(0, 15 * (1 - Math.max(0, largestAllocation - 0.4) / 0.6)))
    };
    const score = Math.max(0, Math.min(100, Object.values(breakdown).reduce((sum, value) => sum + value, 0)));
    const grade = score >= 85 ? "穩健" : score >= 70 ? "良好" : score >= 55 ? "需留意" : "需要調整";
    return { score, grade, breakdown, safetyMonths, debtRatio, budgetUsage, largestAllocation };
  }

  function buildEnvelope() {
    const previous = readJson(KEYS.unified, {});
    const ledger = ensureLedger(readJson(KEYS.ledger, emptyLedger));
    const assets = ensureAssets(readJson(KEYS.assets, emptyAssets));
    const datesNormalized = normalizeLedgerDates(ledger);
    if (datesNormalized) (ledger.creditStatementChecks || []).forEach(check => upsertCreditStatementCheck(ledger, { card: check.card, billMonth: check.billMonth, statementAmount: check.statementAmount, note: check.note || "", creditBillId: check.creditBillId || "" }));
    const materialized = materializeDueRecurring(ledger);
    if (materialized || datesNormalized) writeJson(KEYS.ledger, ledger);
    return {
      schemaVersion: VERSION,
      updatedAt: materialized || datesNormalized ? nowIso() : (previous.updatedAt || nowIso()),
      deviceId: preferences().deviceId,
      ledger, assets,
      events: buildEvents(ledger, assets),
      ...(materialized ? { lastMutation: `固定收支到期自動入帳 ${materialized} 筆` } : datesNormalized ? { lastMutation: "修正舊版收支日期格式" } : {})
    };
  }

  function backupSafe(value) {
    return JSON.parse(JSON.stringify(value, (key, item) => /^(receiptDataUrl|imageDataUrl|photoDataUrl)$/i.test(key) ? "" : item));
  }

  function createBackup(reason = "自動還原點") {
    const current = buildEnvelope();
    const backups = readJson(KEYS.backups, []);
    const item = { id: uid("backup"), createdAt: nowIso(), reason, schemaVersion: VERSION, data: backupSafe(current) };
    if (window.FinanceStorage?.supported()) {
      window.FinanceStorage.save(item.data, reason).catch(() => {});
      return item;
    }
    backups.unshift(item);
    try { writeJson(KEYS.backups, backups.slice(0, 12)); }
    catch {
      try { writeJson(KEYS.backups, backups.slice(0, 4)); } catch {}
    }
    return item;
  }

  function persist(ledger, assets, reason = "資料更新", options = {}) {
    const normalizedLedger = ensureLedger(ledger);
    const normalizedAssets = ensureAssets(assets);
    if (window.FinanceIntelligence) window.FinanceIntelligence.freezeNewRates(normalizedLedger, normalizedAssets, readJson(KEYS.assets, emptyAssets),readJson(KEYS.ledger,emptyLedger));
    const isMonthControl = /月結|還原/.test(reason);
    if (!isMonthControl) {
      const monthKey = value => String(value || "").slice(0, 7);
      const rowSignature = row => JSON.stringify({
        id: row.id || "", date: row.date || "", type: row.type || "", amount: row.amount ?? row.fromAmount ?? 0,
        account: row.account || row.fromAccount || "", toAccount: row.toAccount || "", merchant: row.merchant || "",
        category: row.category || "", item: row.item || "", note: row.note || ""
      });
      for (const closeout of normalizedLedger.monthCloseouts || []) {
        const closedMonth = closeout.month, snapshot = closeout.ledger || {};
        const currentRows = (normalizedLedger.entries || []).filter(row => monthKey(row.date) === closedMonth).map(rowSignature).sort();
        const snapshotRows = (snapshot.entries || []).filter(row => monthKey(row.date) === closedMonth).map(rowSignature).sort();
        const currentTransfers = (normalizedLedger.transfers || []).filter(row => monthKey(row.date) === closedMonth).map(rowSignature).sort();
        const snapshotTransfers = (snapshot.transfers || []).filter(row => monthKey(row.date) === closedMonth).map(rowSignature).sort();
        if (JSON.stringify(currentRows) !== JSON.stringify(snapshotRows) || JSON.stringify(currentTransfers) !== JSON.stringify(snapshotTransfers)) {
          throw new Error(`${closedMonth} 已完成月結，請先重新開啟月份後再修改`);
        }
        const payments = list => (list || []).filter(row=>monthKey(row.date)===closedMonth);
        if (JSON.stringify(payments(normalizedLedger.loanPayments)) !== JSON.stringify(payments(snapshot.loanPayments))) throw new Error(`${closedMonth} 已完成月結，請先重新開啟月份後再修改還款`);
      }
    }
    if (options.backup !== false) createBackup(reason);
    if (window.FinanceIntelligence && !/還原|匯入完整|歷史估值/.test(reason)) window.FinanceIntelligence.storeDaily(normalizedLedger, normalizedAssets);
    normalizedLedger.auditJournal.unshift({
      id: uid("journal"), reason, createdAt: nowIso(), deviceId: preferences().deviceId,
      counts: { entries: normalizedLedger.entries.length, accounts: normalizedLedger.accounts.length, trades: normalizedAssets.purchaseRecords.length }
    });
    normalizedLedger.auditJournal = normalizedLedger.auditJournal.slice(0, 500);
    writeJson(KEYS.ledger, normalizedLedger);
    writeJson(KEYS.assets, normalizedAssets);
    const envelope = {
      schemaVersion: VERSION, updatedAt: nowIso(), deviceId: preferences().deviceId,
      ledger: normalizedLedger, assets: normalizedAssets, events: buildEvents(normalizedLedger, normalizedAssets),
      lastMutation: reason
    };
    try { writeJson(KEYS.unified, envelope); } catch {}
    window.dispatchEvent(new CustomEvent("finance-core-change", { detail: { reason, updatedAt: envelope.updatedAt } }));
    return envelope;
  }

  function touch(source = "legacy-app") {
    const current = buildEnvelope();
    current.updatedAt = nowIso();
    current.lastMutation = source;
    current.events = buildEvents(current.ledger, current.assets);
    try { writeJson(KEYS.unified, current); } catch {}
    window.dispatchEvent(new CustomEvent("finance-core-change", { detail: { reason: source, updatedAt: current.updatedAt } }));
    return current;
  }

  function load() {
    const data = buildEnvelope();
    try { writeJson(KEYS.unified, data); } catch {}
    return data;
  }

  function entryFields(values, ledger, assets, existing = {}) {
    const type = values.type === "income" ? "income" : "expense";
    const accountName = values.account || existing.account || ledger.accounts[0]?.name || "";
    const account = ledger.accounts.find(row => row.name === accountName);
    const accountCurrency = normalizeCurrency(account?.currency || existing.accountCurrency || "TWD");
    const transactionCurrency = normalizeCurrency(values.currency || values.transactionCurrency || accountCurrency);
    const transactionAmount = Math.max(0, number(values.amount ?? values.transactionAmount ?? existing.transactionAmount ?? existing.amount));
    const bookedAmount = roundMoney(transactionAmount * fxRate(assets, transactionCurrency) / fxRate(assets, accountCurrency));
    const purchaseRegion = values.purchaseRegion === "foreign" ? "foreign" : "domestic";
    return {
      type, date: values.date || existing.date || localDate(), amount: bookedAmount,
      transactionAmount, transactionCurrency, accountCurrency, exchangeRate: fxRate(assets, transactionCurrency),
      category: values.category || existing.category || "未分類", item: values.item || existing.item || "",
      account: accountName, merchant: values.merchant || existing.merchant || "", note: values.note || existing.note || "",
      purchaseRegion, postedDate: existing.postedDate || "", statementMonthOverride: existing.statementMonthOverride || "",
      statementStatus: existing.statementStatus || "estimated", isForeignTransactionFee: false,
      derivedFromEntryId: existing.derivedFromEntryId || "", feeRate: number(existing.feeRate)
    };
  }

  function syncForeignCardFee(ledger, assets, entry) {
    const previous = ledger.entries.filter(row => row.isForeignTransactionFee && row.derivedFromEntryId === entry.id);
    const account = ledger.accounts.find(row => row.name === entry.account);
    const applies=account?.type === "信用卡" && entry.type === "expense" && entry.purchaseRegion === "foreign";
    const feeRate = account?.foreignFeeRate ?? 0.015;
    const feeAmount = applies ? (entry.bankFeeAmount ?? calculateForeignCardFee(entry, feeRate)) : 0;
    previous.slice(feeAmount?1:0).forEach(row => recycle(ledger, "entry", row));
    ledger.entries = ledger.entries.filter(row => !(row.isForeignTransactionFee && row.derivedFromEntryId === entry.id));
    if (!feeAmount) return;
    ledger.entries.push({
      ...(previous[0]||{}), id: previous[0]?.id||uid("entry"), type: "expense", date: entry.date, amount: feeAmount, updatedAt:nowIso(),
      transactionAmount: feeAmount, transactionCurrency: entry.accountCurrency || account.currency || "TWD",
      accountCurrency: entry.accountCurrency || account.currency || "TWD", exchangeRate: 1,
      category: "手續費", item: "國外刷卡手續費", account: entry.account,
      merchant: `${entry.merchant || entry.item || entry.category || "國外交易"}｜國外刷卡手續費`,
      note: entry.bankFeeAmount!==undefined ? '依銀行帳單實收手續費' : `由原交易自動計算 ${feeRate * 100}%`, purchaseRegion: "foreign", createdAt: previous[0]?.createdAt||nowIso(),
      postedDate: previous[0]?.postedDate||"", statementMonthOverride: previous[0]?.statementMonthOverride||"", statementStatus: entry.bankFeeAmount!==undefined?'confirmed':'estimated',
      isForeignTransactionFee: true, derivedFromEntryId: entry.id, feeRate
    });
    ledger.categories.expense = unique([...(ledger.categories.expense || []), "手續費"]);
    ledger.items.expense = ledger.items.expense || {};
    ledger.items.expense["手續費"] = unique([...(ledger.items.expense["手續費"] || []), "國外刷卡手續費"]);
  }

  function calculateForeignCardFee(entry, feeRate = 0.015) {
    const fee = roundMoney(number(entry.amount) * feeRate, 4);
    const currency = entry.accountCurrency || "TWD";
    return currency === "TWD" ? Math.round(fee) : roundMoney(fee);
  }

  function rememberEntryTaxonomy(ledger, row) {
    ledger.categories[row.type] = unique([...(ledger.categories[row.type] || []), row.category]);
    ledger.items[row.type] = ledger.items[row.type] || {};
    ledger.items[row.type][row.category] = unique([...(ledger.items[row.type][row.category] || []), row.item].filter(Boolean));
  }

  function addEntry(values) {
    const { ledger, assets } = load();
    const row = { id: uid("entry"), ...entryFields(values, ledger, assets), createdAt: nowIso() };
    if (!row.amount || !row.account) throw new Error("請輸入金額並選擇帳戶");
    ledger.entries.push(row);
    rememberEntryTaxonomy(ledger, row);
    syncForeignCardFee(ledger, assets, row);
    return persist(ledger, assets, row.type === "income" ? "新增收入" : "新增支出");
  }

  function updateEntry(id, values) {
    const { ledger, assets } = load();
    const row = ledger.entries.find(item => item.id === id);
    if (!row) throw new Error("找不到這筆收支紀錄");
    Object.assign(row, entryFields(values, ledger, assets, row), { updatedAt: nowIso() });
    if (!row.amount || !row.account) throw new Error("請輸入金額並選擇帳戶");
    rememberEntryTaxonomy(ledger, row);
    syncForeignCardFee(ledger, assets, row);
    return persist(ledger, assets, "修改收支紀錄");
  }

  function recycle(ledger, kind, row) {
    ledger.recycleBin.unshift({ id: uid("trash"), kind, removedAt: nowIso(), row: clone(row) });
    ledger.recycleBin = ledger.recycleBin.slice(0, 100);
  }

  // A deliberate correction must also amend the locked month's comparison snapshot.
  // Otherwise the protection layer rejects the correction before it can be saved.
  function amendClosedMonthSnapshots(ledger, months = []) {
    const affected = new Set(months.map(value => String(value || "").slice(0, 7)).filter(Boolean));
    if (!affected.size) return;
    (ledger.monthCloseouts || []).forEach(closeout => {
      const month = String(closeout.month || "").slice(0, 7);
      if (!affected.has(month)) return;
      const snapshot = ensureLedger(closeout.ledger || emptyLedger);
      snapshot.entries = [
        ...snapshot.entries.filter(row => String(row.date || "").slice(0, 7) !== month),
        ...ledger.entries.filter(row => String(row.date || "").slice(0, 7) === month).map(clone)
      ];
      snapshot.transfers = [
        ...snapshot.transfers.filter(row => String(row.date || "").slice(0, 7) !== month),
        ...ledger.transfers.filter(row => String(row.date || "").slice(0, 7) === month).map(clone)
      ];
      closeout.ledger = snapshot;
      closeout.correctedAt = nowIso();
    });
  }

  function removeEntry(id) {
    const { ledger, assets } = load();
    const index = ledger.entries.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆收支紀錄");
    const target = ledger.entries[index];
    const linked = target.isForeignTransactionFee ? [] : ledger.entries.filter(row => row.isForeignTransactionFee && row.derivedFromEntryId === id);
    recycle(ledger, "entry", target);
    linked.forEach(row => recycle(ledger, "entry", row));
    const ids = new Set([id, ...linked.map(row => row.id)]);
    ledger.entries = ledger.entries.filter(row => !ids.has(row.id));
    amendClosedMonthSnapshots(ledger, [target.date, ...linked.map(row => row.date)]);
    return persist(ledger, assets, "刪除收支紀錄（同步修正月結快照）");
  }

  function repairOrphanForeignCardFees() {
    const {ledger,assets}=load();
    const parents=new Map(ledger.entries.filter(row=>!row.isForeignTransactionFee).map(row=>[row.id,row]));
    const grouped=new Map(),invalid=[];
    ledger.entries.filter(row=>row.isForeignTransactionFee&&row.derivedFromEntryId).forEach(row=>{
      if(!parents.has(row.derivedFromEntryId)){invalid.push(row);return}
      const group=grouped.get(row.derivedFromEntryId)||[];
      group.push(row);grouped.set(row.derivedFromEntryId,group);
    });
    let recalculated=0;
    grouped.forEach((group,parentId)=>{
      const parent=parents.get(parentId);
      const feeRate=group[0].feeRate??0.015;
      const expected=parent.bankFeeAmount??calculateForeignCardFee(parent,feeRate);
      if(group.length<2){
        const row=group[0];
        if(Math.abs(number(row.amount)-expected)>0.000001){
          row.amount=expected;
          row.transactionAmount=expected;
          row.updatedAt=nowIso();
          recalculated++;
        }
        return;
      }
      group.sort((a,b)=>{
        const distance=Math.abs(number(a.amount)-expected)-Math.abs(number(b.amount)-expected);
        if(Math.abs(distance)>0.000001)return distance;
        const checked=Object.keys(b.statementChecks||{}).length-Object.keys(a.statementChecks||{}).length;
        if(checked)return checked;
        return String(b.updatedAt||b.createdAt||"").localeCompare(String(a.updatedAt||a.createdAt||""));
      });
      invalid.push(...group.slice(1));
    });
    if(!invalid.length&&!recalculated)return {changed:false,removed:0,recalculated:0};
    const ids=new Set(invalid.map(row=>row.id));
    invalid.forEach(row=>recycle(ledger,"entry",row));
    ledger.entries=ledger.entries.filter(row=>!ids.has(row.id));
    amendClosedMonthSnapshots(ledger,[...invalid.map(row=>row.date),...Array.from(grouped.values()).flat().filter(row=>row.updatedAt).map(row=>row.date)]);
    persist(ledger,assets,"修復重複或失去原交易的國外刷卡手續費");
    return {changed:true,removed:invalid.length,recalculated};
  }

  function saveEntryTemplate(id) {
    const { ledger, assets } = load();
    const entry = ledger.entries.find(row => row.id === id);
    if (!entry) throw new Error("找不到這筆收支紀錄");
    const signature = [entry.type, entry.amount, entry.category, entry.item, entry.account, entry.merchant].join("|");
    const existing = ledger.templates.find(row => row.signature === signature);
    const template = {
      id: existing?.id || uid("template"), signature,
      name: entry.merchant || entry.item || entry.category || (entry.type === "income" ? "收入範本" : "支出範本"),
      type: entry.type === "income" ? "income" : "expense", amount: number(entry.transactionAmount ?? entry.amount), category: entry.category || "未分類",
      item: entry.item || "", account: entry.account || "", merchant: entry.merchant || "", note: entry.note || "",
      currency: entry.transactionCurrency || entry.accountCurrency || "TWD", purchaseRegion: entry.purchaseRegion || "domestic", updatedAt: nowIso()
    };
    if (existing) Object.assign(existing, template); else ledger.templates.unshift(template);
    ledger.templates = ledger.templates.slice(0, 20);
    return persist(ledger, assets, existing ? "更新記帳範本" : "建立記帳範本");
  }

  function removeTemplate(id) {
    const { ledger, assets } = load();
    const before = ledger.templates.length;
    ledger.templates = ledger.templates.filter(row => row.id !== id);
    if (before === ledger.templates.length) throw new Error("找不到這個記帳範本");
    return persist(ledger, assets, "刪除記帳範本");
  }

  function entrySignature(row) {
    return [String(row.date || "").slice(0, 10), row.type === "income" ? "income" : "expense", Math.round(number(row.transactionAmount ?? row.amount) * 100) / 100, row.transactionCurrency || row.accountCurrency || row.currency || "TWD", String(row.account || "").trim(), String(row.merchant || "").trim(), String(row.item || "").trim()].join("|").toLocaleLowerCase("zh-TW");
  }

  function importEntries(rows = [], matches = []) {
    const { ledger, assets } = load();
    const importBatchId = uid("import");
    const existing = new Set(ledger.entries.map(entrySignature));
    let imported = 0;
    let duplicates = 0;
    let invalid = 0;
    rows.forEach(source => {
      const row = { id: uid("entry"), ...entryFields({ ...source, date: String(source.date || "").slice(0, 10) }, ledger, assets), createdAt: nowIso(), importedAt: nowIso(), importBatchId, importSource: source.importSource || "CSV" };
      if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date) || !row.amount || !row.account) { invalid += 1; return; }
      const signature = entrySignature(row);
      if (existing.has(signature)) { duplicates += 1; return; }
      existing.add(signature);
      ledger.entries.push(row);
      rememberEntryTaxonomy(ledger, row);
      syncForeignCardFee(ledger, assets, row);
      imported += 1;
    });
    ledger.importReconciliations ||= [];
    matches.forEach(row=>ledger.importReconciliations.push({...row,id:uid("match"),importBatchId,createdAt:nowIso()}));
    if (imported || matches.length) persist(ledger, assets, `匯入 ${imported} 筆收支紀錄，配對 ${matches.length} 筆`);
    return { imported, duplicates, invalid, importBatchId: imported || matches.length ? importBatchId : "" };
  }

  function importBatches() {
    const { ledger, assets } = load(), groups = new Map();
    [...(ledger.entries || []),...(assets.purchaseRecords||[]),...(ledger.importReconciliations||[])].filter(row => row.importBatchId).forEach(row => {
      const group = groups.get(row.importBatchId) || { id:row.importBatchId, source:row.importSource || "CSV", importedAt:row.importedAt || row.createdAt || "", count:0, amount:0 };
      group.count += 1; group.amount += (row.type === "income" ? 1 : -1) * number(row.amount); groups.set(row.importBatchId, group);
    });
    return [...groups.values()].sort((a,b)=>String(b.importedAt).localeCompare(String(a.importedAt)));
  }

  function undoImportBatch(batchId) {
    const { ledger, assets } = load();
    const rows = (ledger.entries || []).filter(row => row.importBatchId === batchId);
    const trades=(assets.purchaseRecords||[]).filter(row=>row.importBatchId===batchId);
    const matches=(ledger.importReconciliations||[]).filter(row=>row.importBatchId===batchId);
    if (!rows.length && !trades.length && !matches.length) throw new Error("找不到這個匯入批次");
    matches.forEach(row=>recycle(ledger,"importReconciliation",row));
    ledger.importReconciliations=(ledger.importReconciliations||[]).filter(row=>row.importBatchId!==batchId);
    const ids = new Set(rows.map(row => row.id));
    (ledger.entries || []).filter(row => row.derivedFromEntryId && ids.has(row.derivedFromEntryId)).forEach(row => { ids.add(row.id); rows.push(row); });
    rows.forEach(row => recycle(ledger, "entry", row));
    ledger.entries = ledger.entries.filter(row => !ids.has(row.id));
    trades.forEach(row=>recycle(ledger,"purchase",row));
    assets.purchaseRecords=assets.purchaseRecords.filter(row=>row.importBatchId!==batchId);
    amendClosedMonthSnapshots(ledger, rows.map(row => row.date));
    persist(ledger, assets, `撤銷匯入批次 ${batchId}`);
    return { removed: ids.size+trades.length+matches.length };
  }

  function importTradeRows(rows, matches = []) {
    const {ledger,assets}=load(),batch=uid("import"),signature=r=>[r.date,r.type,r.code,r.market,r.currency,r.shares,r.price,r.fee||0,r.tax||0,r.cashAccount||r.account||""].join("|"),seen=new Set(assets.purchaseRecords.map(signature));
    let imported=0,duplicates=0;
    for(const source of rows){const row={...source,id:uid("trade"),cashAccount:source.account,importBatchId:batch,importedAt:nowIso(),createdAt:nowIso()};if(seen.has(signature(row))){duplicates++;continue;}seen.add(signature(row));assets.purchaseRecords.push(row);imported++;}
    ledger.importReconciliations ||= [];
    matches.forEach(row=>ledger.importReconciliations.push({...row,id:uid("match"),importBatchId:batch,createdAt:nowIso()}));
    if(imported||matches.length)persist(ledger,assets,`匯入 ${imported} 筆券商 CSV 交易，配對 ${matches.length} 筆`);
    return {imported,duplicates,invalid:0,importBatchId:imported||matches.length?batch:""};
  }

  function addTransfer(values) {
    const { ledger, assets } = load();
    const amount = Math.max(0, number(values.amount));
    ledger.transfers.push({
      id: uid("transfer"), date: values.date || localDate(), fromAccount: values.fromAccount || "",
      toAccount: values.toAccount || "", fromAmount: amount, toAmount: Math.max(0, number(values.toAmount) || amount),
      feeAmount: Math.max(0, number(values.feeAmount)), feeAccount: values.feeAccount || values.fromAccount || "",
      creditBillId: values.creditBillId || "", note: values.note || "", createdAt: nowIso()
    });
    return persist(ledger, assets, "新增帳戶轉帳");
  }

  function updateTransfer(id, values) {
    const { ledger, assets } = load();
    const row = ledger.transfers.find(item => item.id === id);
    if (!row) throw new Error("找不到這筆轉帳");
    const amount = Math.max(0, number(values.amount ?? values.fromAmount));
    Object.assign(row, {
      date: values.date || row.date || localDate(), fromAccount: values.fromAccount || "", toAccount: values.toAccount || "",
      fromAmount: amount, toAmount: Math.max(0, number(values.toAmount) || amount),
      feeAmount: Math.max(0, number(values.feeAmount)), feeAccount: values.feeAccount || values.fromAccount || "",
      note: values.note || "", updatedAt: nowIso()
    });
    return persist(ledger, assets, "修改帳戶轉帳");
  }

  function removeTransfer(id) {
    const { ledger, assets } = load();
    const index = ledger.transfers.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆轉帳");
    const row = ledger.transfers[index];
    recycle(ledger, "transfer", row);
    ledger.transfers.splice(index, 1);
    ledger.creditBills.forEach(bill => {
      if (bill.transferId === id || row.creditBillId === bill.id) Object.assign(bill, { paid: false, paidAt: "", transferId: "" });
    });
    amendClosedMonthSnapshots(ledger, [row.date]);
    return persist(ledger, assets, "刪除帳戶轉帳（同步修正月結快照）");
  }

  function addPurchase(values) {
    const { ledger, assets } = load();
    const market = normalizeInvestmentMarket(values.market);
    assets.purchaseRecords.push({
      id: uid("trade"), date: values.date || localDate(), type: values.type === "sell" ? "sell" : "buy",
      market, code: String(values.code || "").trim().toUpperCase(), name: values.name || "",
      shares: Math.max(0, number(values.shares)), price: Math.max(0, number(values.price)), fee: Math.max(0, number(values.fee)),
      tax: Math.max(0, number(values.tax)), currency: normalizeCurrency(values.currency || marketCurrency(market)),
      cashAccount: values.cashAccount || "", note: values.note || "", ...tradeSettlementFields(values,ledger,assets), createdAt: nowIso()
    });
    return persist(ledger, assets, values.type === "sell" ? "新增投資賣出" : "新增投資買入");
  }

  function importBrokerFills(payload) {
    if (payload?.mode === 'PAPER') return { imported: 0, duplicates: 0, invalid: 0, paper: true, total: 0 };
    const fills = Array.isArray(payload) ? payload : (Array.isArray(payload?.fills) ? payload.fills : []);
    const { ledger, assets } = load();
    const existing = new Set((assets.purchaseRecords || []).map(row => String(row.brokerFillId || "")).filter(Boolean));
    for (const removed of ledger.recycleBin || []) if (removed.kind==='purchase' && removed.row?.brokerFillId) existing.add(String(removed.row.brokerFillId));
    let imported = 0, duplicates = 0, invalid = 0;
    fills.forEach(fill => {
      const brokerFillId = String(fill?.brokerFillId || "").trim();
      if (fill?.mode === 'PAPER' || /^(AI-)?PAPER-/.test(brokerFillId) || fill?.source === 'auto-trading-center') { invalid += 1; return; }
      const shares = Math.max(0, number(fill?.shares));
      const price = Math.max(0, number(fill?.price));
      const code = String(fill?.code || "").trim().toUpperCase();
      if (!brokerFillId || !code || shares <= 0 || price <= 0) { invalid += 1; return; }
      if (existing.has(brokerFillId)) { duplicates += 1; return; }
      const market = normalizeInvestmentMarket(fill.market);
      if (assets.purchaseRecords.some(row=>!row.brokerFillId&&row.date===(fill.date||localDate())&&row.code===code&&row.market===market&&row.type===(fill.type==='sell'?'sell':'buy')&&number(row.shares)===shares&&number(row.price)===price&&(row.cashAccount||'')===(fill.cashAccount||''))) { duplicates += 1; return; }
      assets.purchaseRecords.push({
        id: uid("trade"), date: fill.date || localDate(), type: fill.type === "sell" ? "sell" : "buy",
        market, code, name: fill.name || "", shares, price,
        fee: Math.max(0, number(fill.fee)), tax: Math.max(0, number(fill.tax)),
        currency: normalizeCurrency(fill.currency || marketCurrency(market)), cashAccount: fill.cashAccount || "",
        note: fill.note || "券商成交自動匯入", brokerFillId,
        brokerOrderId: String(fill.brokerOrderId || ""), externalSource: fill.source || "broker",
        brokerFilledAt: fill.filledAt || "", syncedAt: nowIso(), createdAt: nowIso()
      });
      existing.add(brokerFillId); imported += 1;
    });
    if (imported) persist(ledger, assets, `匯入 ${imported} 筆券商成交`);
    return { imported, duplicates, invalid, total: fills.length };
  }

  function addDividend(values) {
    const { ledger, assets } = load();
    assets.dividends.push({
      id: uid("dividend"), date: values.date || localDate(), source: values.source || "", currency: normalizeCurrency(values.currency || "TWD"),
      amount: Math.max(0, number(values.amount)), cashAccount: values.cashAccount || "", note: values.note || "", createdAt: nowIso()
    });
    return persist(ledger, assets, "新增股息收入");
  }

  function addAccount(values) {
    const { ledger, assets } = load();
    if (!values.name || ledger.accounts.some(row => row.name === values.name)) throw new Error("帳戶名稱不可空白或重複");
    ledger.accounts.push({ id: uid("account"), name: values.name, type: values.type || "銀行帳戶", currency: normalizeCurrency(values.currency || "TWD"), openingBalance: number(values.openingBalance), statementDay: number(values.statementDay), paymentDay: number(values.paymentDay), archived: false, createdAt: nowIso() });
    return persist(ledger, assets, "新增財務帳戶");
  }

  function replaceAccountReferences(ledger, assets, from, to) {
    if (!from || from === to) return;
    ledger.entries.forEach(row => { if (row.account === from) row.account = to; });
    ledger.transfers.forEach(row => ["fromAccount", "toAccount", "feeAccount"].forEach(key => { if (row[key] === from) row[key] = to; }));
    ledger.creditBills.forEach(row => { if (row.card === from) row.card = to; if (row.payAccount === from) row.payAccount = to; });
    ledger.creditInstallments.forEach(row => { if (row.card === from) row.card = to; });
    ledger.templates.forEach(row => { if (row.account === from) row.account = to; });
    ledger.recurringRules.forEach(row => { if (row.account === from) row.account = to; });
    ledger.reconciliations.forEach(row => { if (row.account === from) row.account = to; });
    ledger.creditStatementChecks.forEach(row => { if (row.card === from) row.card = to; });
    ledger.loans.forEach(row => { if (row.account === from) row.account = to; });
    (ledger.loanPayments||[]).forEach(row=>{if(row.account===from)row.account=to;});
    (ledger.goals||[]).forEach(row=>{if(row.linkedAccount===from)row.linkedAccount=to;});
    assets.purchaseRecords.forEach(row => { if (row.cashAccount === from) row.cashAccount = to; });
    assets.dividends.forEach(row => { if (row.cashAccount === from) row.cashAccount = to; });
    assets.cash.forEach(row => { if (row.bank === from) row.bank = to; });
  }

  function updateAccount(id, values) {
    const { ledger, assets } = load();
    const row = ledger.accounts.find(item => item.id === id);
    const name = String(values.name || "").trim();
    if (!row) throw new Error("找不到這個帳戶");
    if (!name || ledger.accounts.some(item => item.id !== id && item.name === name)) throw new Error("帳戶名稱不可空白或重複");
    const oldName = row.name;
    Object.assign(row, {
      name, type: values.type || "銀行帳戶", currency: normalizeCurrency(values.currency || "TWD"),
      openingBalance: number(values.openingBalance), statementDay: number(values.statementDay),
      paymentDay: number(values.paymentDay), updatedAt: nowIso()
    });
    replaceAccountReferences(ledger, assets, oldName, name);
    return persist(ledger, assets, "修改財務帳戶");
  }

  function setCardFeeRate(id,rate){
    const {ledger,assets}=load(),card=ledger.accounts.find(r=>r.id===id&&r.type==='信用卡');
    if(!card||!Number.isFinite(rate)||rate<0||rate>0.1)throw new Error('手續費率須介於 0% 與 10%');
    Object.assign(card,{foreignFeeRate:rate,updatedAt:nowIso()});return persist(ledger,assets,'設定信用卡手續費率（下次交易適用）');
  }
  function saveBankStatement(id,rows,matches={}){
    const {ledger,assets}=load(),bill=ledger.creditBills.find(r=>r.id===id);
    if(!bill||!Array.isArray(rows)||rows.length>1000||rows.some(r=>!Number.isFinite(r.amount)))throw new Error('銀行明細格式不正確');
    const eligible=creditBillEntriesForPeriod(ledger,bill.card,bill.billMonth),used=new Set();
    for(const [index,entryId] of Object.entries(matches)){
      if(!rows[index]||used.has(entryId)||!eligible.some(r=>r.id===entryId))throw new Error('配對重複或不屬於此帳期');used.add(entryId);
      const entry=eligible.find(r=>r.id===entryId);
      if(Math.abs((entry.type==='income'?-1:1)*number(entry.amount)-rows[index].amount)>0.005)throw new Error('配對金額有差異，請先修正記帳或手續費');
      entry.statementChecks={...entry.statementChecks,[id]:{checkedAt:nowIso()}};entry.updatedAt=nowIso();
    }
    Object.assign(bill,{bankStatementRows:clone(rows),bankMatches:clone(matches),updatedAt:nowIso()});
    refreshCreditStatementCheckForBill(ledger,bill);return persist(ledger,assets,'保存銀行帳單明細配對');
  }
  function setBankFee(id,amount){
    const {ledger,assets}=load(),entry=ledger.entries.find(r=>r.id===id&&!r.isForeignTransactionFee);
    if(!entry||entry.purchaseRegion!=='foreign'||!Number.isFinite(amount)||amount<0)throw new Error('請輸入有效銀行實收手續費');
    Object.assign(entry,{bankFeeAmount:amount,updatedAt:nowIso()});syncForeignCardFee(ledger,assets,entry);
    ledger.creditBills.filter(r=>r.card===entry.account).forEach(bill=>refreshCreditStatementCheckForBill(ledger,bill));
    return persist(ledger,assets,'保存銀行實收手續費');
  }
  function addCreditBill(values) {
    const { ledger, assets } = load();
    if (!values.card || !values.payAccount || !values.billMonth || number(values.amount) <= 0) throw new Error("請完整填寫帳單資料");
    const bill = {
      id: uid("bill"), card: values.card, billMonth: String(values.billMonth).slice(0, 7), dueDate: values.dueDate || "",
      amount: Math.max(0, number(values.amount)), payAccount: values.payAccount, paid: false, paidAt: "", transferId: "", createdAt: nowIso()
    };
    ledger.creditBills.push(bill);
    upsertCreditStatementCheck(ledger, { card: bill.card, billMonth: bill.billMonth, statementAmount: bill.amount, note: values.note || "", creditBillId: bill.id });
    return persist(ledger, assets, "新增信用卡帳單");
  }

  function updateCreditBill(id, values) {
    const { ledger, assets } = load();
    const row = ledger.creditBills.find(item => item.id === id);
    if (!row) throw new Error("找不到這筆信用卡帳單");
    const next = { card: values.card, billMonth: String(values.billMonth || row.billMonth).slice(0, 7), amount: Math.max(0, number(values.amount)), payAccount: values.payAccount };
    if (row.paid && (next.card !== row.card || next.payAccount !== row.payAccount || next.amount !== number(row.amount))) throw new Error("已繳帳單不可變更卡片、繳款帳戶或金額；請先取消已繳，再修改帳單");
    Object.assign(row, { ...next, dueDate: values.dueDate || "", updatedAt: nowIso() });
    upsertCreditStatementCheck(ledger, { card: row.card, billMonth: row.billMonth, statementAmount: row.amount, note: values.note || "", creditBillId: row.id });
    return persist(ledger, assets, "修改信用卡帳單");
  }

  function removeCreditBill(id) {
    const { ledger, assets } = load();
    const index = ledger.creditBills.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆信用卡帳單");
    const bill = ledger.creditBills[index];
    ledger.transfers = ledger.transfers.filter(row => {
      if (row.creditBillId !== bill.id) return true;
      if (isGeneratedCreditBillPayment(row)) { recycle(ledger, "transfer", row); return false; }
      row.creditBillId = "";
      return true;
    });
    ledger.creditStatementChecks = ledger.creditStatementChecks.filter(row => row.creditBillId !== bill.id);
    recycle(ledger, "creditBill", bill);
    ledger.creditBills.splice(index, 1);
    return persist(ledger, assets, "刪除信用卡帳單");
  }

  function isGeneratedCreditBillPayment(row) {
    return Boolean(row?.autoGeneratedCreditBillPayment) || /信用卡帳單繳款/.test(String(row?.note || ""));
  }

  function paymentTransfersForBill(ledger, bill) {
    return (ledger.transfers || []).filter(row => {
      if (row.creditBillId === bill.id) return true;
      // Older releases did not store creditBillId. Recognize their generated
      // payment by the immutable bill signature so duplicates can be repaired.
      return !row.creditBillId && isGeneratedCreditBillPayment(row) &&
        row.fromAccount === bill.payAccount && row.toAccount === bill.card &&
        number(row.fromAmount) === number(bill.amount) &&
        String(row.note || "").includes(String(bill.billMonth || ""));
    });
  }

  function setCreditBillPaid(id, paid = true) {
    const { ledger, assets } = load();
    const bill = ledger.creditBills.find(row => row.id === id);
    if (!bill) throw new Error("找不到這筆信用卡帳單");
    if (paid) {
      if (!ledger.accounts.some(row => row.name === bill.card) || !ledger.accounts.some(row => row.name === bill.payAccount)) throw new Error("找不到信用卡或繳款帳戶");
      const linked = paymentTransfersForBill(ledger, bill);
      const preferred = linked.find(row => row.id === bill.transferId) || linked[0] || (ledger.transfers || []).find(row => row.fromAccount === bill.payAccount && row.toAccount === bill.card && number(row.fromAmount) === number(bill.amount) && !row.creditBillId);
      if (preferred) {
        preferred.creditBillId = bill.id;
        preferred.updatedAt = nowIso();
        Object.assign(bill, { paid: true, paidAt: bill.paidAt || nowIso(), transferId: preferred.id, updatedAt:nowIso() });
      } else {
        const transferId = uid("transfer");
        ledger.transfers.push({ id: transferId, date: localDate(), fromAccount: bill.payAccount, toAccount: bill.card, fromAmount: number(bill.amount), toAmount: number(bill.amount), feeAmount: 0, feeAccount: bill.payAccount, creditBillId: bill.id, autoGeneratedCreditBillPayment: true, note: `${bill.billMonth} ${bill.card} 信用卡帳單繳款`, createdAt: nowIso() });
        Object.assign(bill, { paid: true, paidAt: nowIso(), transferId, updatedAt:nowIso() });
      }
    } else if (bill.paid) {
      ledger.transfers = ledger.transfers.filter(row => {
        if (row.creditBillId !== bill.id) return true;
        if (isGeneratedCreditBillPayment(row)) { recycle(ledger, "transfer", row); return false; }
        row.creditBillId = "";
        return true;
      });
      Object.assign(bill, { paid: false, paidAt: "", transferId: "", updatedAt:nowIso() });
    }
    return persist(ledger, assets, paid ? "記錄信用卡繳款" : "取消信用卡繳款");
  }

  function repairCreditBillPayments(bundle) {
    const { ledger, assets } = bundle || load();
    ledger.recycleBin ||= [];
    let removed = 0, relinked = 0, reopened = 0;
    const correctedDates = [];
    (ledger.creditBills || []).forEach(bill => {
      const linked = paymentTransfersForBill(ledger, bill);
      const generated = linked.filter(row => row.autoGeneratedCreditBillPayment === true &&
        row.creditBillId === bill.id && bill.id && row.id && row.date &&
        row.fromAccount === bill.payAccount && row.toAccount === bill.card &&
        number(row.fromAmount) === number(bill.amount) && number(row.toAmount) === number(bill.amount) &&
        !number(row.feeAmount) && String(row.note || "").startsWith(bill.billMonth + " "));
      generated.sort((a,b) => String(a.date).localeCompare(String(b.date)) || String(a.id).localeCompare(String(b.id)));
      if (bundle && !generated.length) return;
      const preferred = linked.find(row => row.id === bill.transferId && row.creditBillId === bill.id && !isGeneratedCreditBillPayment(row) && row.fromAccount === bill.payAccount && row.toAccount === bill.card && number(row.fromAmount) === number(bill.amount) && number(row.toAmount) === number(bill.amount)) || generated[0] || linked.find(row => row.id === bill.transferId) || linked[0];
      if (preferred) {
        if (bill.transferId !== preferred.id || !bill.paid) { Object.assign(bill, { paid: true, paidAt: bill.paidAt || nowIso(), transferId: preferred.id }); relinked += 1; }
        generated.filter(row => row.id !== preferred.id).forEach(row => { correctedDates.push(row.date); recycle(ledger, "transfer", row); ledger.transfers = ledger.transfers.filter(item => item.id !== row.id); removed += 1; });
      } else if (bill.paid) {
        Object.assign(bill, { paid: false, paidAt: "", transferId: "" });
        reopened += 1;
      }
    });
    if (!removed && !relinked && !reopened) return { removed, relinked, reopened, changed: false };
    amendClosedMonthSnapshots(ledger, correctedDates);
    if (!bundle) persist(ledger, assets, "修復信用卡繳款連動");
    return { removed, relinked, reopened, changed: true };
  }

  function refreshCreditStatementCheckForBill(ledger, bill) {
    if (!bill) return;
    const existing = (ledger.creditStatementChecks || []).find(row => row.creditBillId === bill.id);
    if (existing) upsertCreditStatementCheck(ledger, { card: bill.card, billMonth: bill.billMonth, statementAmount: bill.amount, note: existing.note || "", creditBillId: bill.id });
  }

  function setCreditStatementEntryChecked(entryId, billId, checked = true) {
    const { ledger, assets } = load();
    const entry = ledger.entries.find(row => row.id === entryId), bill = ledger.creditBills.find(row => row.id === billId);
    if (!entry || !bill || entry.account !== bill.card) throw new Error("找不到要核對的信用卡帳目");
    entry.statementChecks = entry.statementChecks && typeof entry.statementChecks === "object" ? entry.statementChecks : {};
    if (checked) entry.statementChecks[bill.id] = { checkedAt: nowIso() };
    else delete entry.statementChecks[bill.id];
    entry.updatedAt = nowIso();
    refreshCreditStatementCheckForBill(ledger, bill);
    return persist(ledger, assets, checked ? "核對信用卡帳目" : "取消核對信用卡帳目");
  }

  function setCreditEntryManualPaymentComplete(id, complete = true) {
    const { ledger, assets } = load();
    const entry = ledger.entries.find(row => row.id === id);
    if (!entry || !ledger.accounts.some(account => account.name === entry.account && account.type === "信用卡")) throw new Error("找不到信用卡交易");
    entry.manualPaymentComplete = Boolean(complete);
    entry.manualPaymentCompletedAt = complete ? nowIso() : "";
    entry.updatedAt = nowIso();
    ledger.creditBills.filter(bill => bill.card === entry.account && !bill.paid && !bill.reconciled).forEach(bill => refreshCreditStatementCheckForBill(ledger, bill));
    return persist(ledger, assets, complete ? "手動確認舊交易已付款（不異動餘額）" : "撤銷舊交易已付款標記");
  }
  function setCreditBillReconciled(id, reconciled = true) {
    const { ledger, assets } = load();
    const bill = ledger.creditBills.find(row => row.id === id);
    if (!bill) throw new Error("找不到這筆信用卡帳單");
    Object.assign(bill, { reconciled: Boolean(reconciled), reconciledAt: reconciled ? nowIso() : "", updatedAt:nowIso() });
    return persist(ledger, assets, reconciled ? "完成信用卡帳單對帳" : "取消信用卡帳單對帳完成");
  }

  function excludeCreditStatementEntryFromBill(entryId, billId, excluded = true) {
    const { ledger, assets } = load();
    const entry = ledger.entries.find(row => row.id === entryId), bill = ledger.creditBills.find(row => row.id === billId);
    if (!entry || !bill || entry.account !== bill.card) throw new Error("找不到要排除的信用卡帳目");
    entry.statementExclusions = entry.statementExclusions && typeof entry.statementExclusions === "object" ? entry.statementExclusions : {};
    if (excluded) entry.statementExclusions[bill.billMonth] = { excludedAt: nowIso(), billId };
    else delete entry.statementExclusions[bill.billMonth];
    entry.updatedAt = nowIso();
    refreshCreditStatementCheckForBill(ledger, bill);
    return persist(ledger, assets, excluded ? "信用卡帳目不列入本期帳單" : "恢復列入本期信用卡帳單");
  }

  function moveCreditStatementEntryToNextPeriod(entryId, billId) {
    const { ledger, assets } = load();
    const entry = ledger.entries.find(row => row.id === entryId), bill = ledger.creditBills.find(row => row.id === billId);
    if (!entry || !bill || entry.account !== bill.card) throw new Error("找不到要移入下期的信用卡帳目");
    const nextMonth = shiftMonthValue(bill.billMonth, 1);
    entry.statementMonthOverride = nextMonth;
    entry.statementStatus = "deferred";
    entry.updatedAt = nowIso();
    if (entry.statementChecks && typeof entry.statementChecks === "object") delete entry.statementChecks[bill.id];
    refreshCreditStatementCheckForBill(ledger, bill);
    const nextBill = ledger.creditBills.find(row => row.card === bill.card && row.billMonth === nextMonth);
    refreshCreditStatementCheckForBill(ledger, nextBill);
    return persist(ledger, assets, "信用卡帳目移入下期帳單");
  }

  function addRecurring(values) {
    const { ledger, assets } = load();
    const row = {
      id: uid("recurring"), type: values.type === "income" ? "income" : "expense", name: String(values.name || "").trim(),
      amount: Math.max(0, number(values.amount)), category: values.category || "未分類", item: values.item || "",
      account: values.account || "", cycle: ["weekly", "monthly", "yearly"].includes(values.cycle) ? values.cycle : "monthly",
      day: Math.min(31, Math.max(1, number(values.day) || 1)), endDate: values.endDate || "", startMonth: monthOf(), startDate: localDate(), createdAt: nowIso()
    };
    if (!row.name || !row.amount || !row.account) throw new Error("請完整填寫固定收支");
    if (row.cycle === "yearly") row.annualMonth = recurringAnnualMonth(values);
    ledger.recurringRules.push(row);
    ledger.categories[row.type] = unique([...(ledger.categories[row.type] || []), row.category]);
    return persist(ledger, assets, "新增固定收支");
  }

  function updateRecurring(id, values) {
    const { ledger, assets } = load();
    const row = ledger.recurringRules.find(item => item.id === id);
    if (!row) throw new Error("找不到這筆固定收支");
    Object.assign(row, { type: values.type === "income" ? "income" : "expense", name: String(values.name || "").trim(), amount: Math.max(0, number(values.amount)), category: values.category || "未分類", item: values.item || "", account: values.account || "", cycle: ["weekly", "monthly", "yearly"].includes(values.cycle) ? values.cycle : "monthly", day: Math.min(31, Math.max(1, number(values.day) || 1)), endDate: values.endDate || "", updatedAt: nowIso() });
    if (row.cycle === "yearly") row.annualMonth = recurringAnnualMonth({ ...row, annualMonth: values.annualMonth || row.annualMonth });
    return persist(ledger, assets, "修改固定收支");
  }

  function removeRecurring(id) {
    const { ledger, assets } = load();
    const index = ledger.recurringRules.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆固定收支");
    recycle(ledger, "recurring", ledger.recurringRules[index]);
    ledger.recurringRules.splice(index, 1);
    return persist(ledger, assets, "刪除固定收支");
  }

  function prepareTaxonomy(ledger) {
    ledger.categories = ledger.categories && typeof ledger.categories === "object" ? ledger.categories : { income: [], expense: [] };
    ledger.categories.income = Array.isArray(ledger.categories.income) ? ledger.categories.income : [];
    ledger.categories.expense = Array.isArray(ledger.categories.expense) ? ledger.categories.expense : [];
    ledger.items = ledger.items && typeof ledger.items === "object" ? ledger.items : { income: {}, expense: {} };
    ledger.items.income = ledger.items.income && typeof ledger.items.income === "object" ? ledger.items.income : {};
    ledger.items.expense = ledger.items.expense && typeof ledger.items.expense === "object" ? ledger.items.expense : {};
  }

  function taxonomyType(value) {
    return value === "income" ? "income" : "expense";
  }

  function refreshTemplateSignature(row) {
    row.signature = [row.type, row.amount, row.category, row.item, row.account, row.merchant].join("|");
  }

  function saveCategory(values) {
    const { ledger, assets } = load();
    prepareTaxonomy(ledger);
    const type = taxonomyType(values.type);
    const typeLabel = type === "income" ? "收入" : "支出";
    const originalName = String(values.originalName || "").trim();
    const name = String(values.name || "").trim();
    if (!name) throw new Error(`請輸入${typeLabel}分類名稱`);
    if (originalName === "未分類" && name !== originalName) throw new Error("系統保留的「未分類」不能重新命名");
    const expenseOnlyCategories = type === "expense" ? [...ledger.creditInstallments.map(row => row.category), ...ledger.budgets.map(row => row.category)] : [];
    const knownCategories = unique([...(ledger.categories[type] || []), ...Object.keys(ledger.items[type] || {}), ...ledger.entries.filter(row => row.type === type).map(row => row.category), ...ledger.recurringRules.filter(row => row.type === type).map(row => row.category), ...ledger.templates.filter(row => row.type === type).map(row => row.category), ...expenseOnlyCategories]);
    if (name !== originalName && knownCategories.includes(name)) throw new Error(`已有相同的${typeLabel}分類`);
    if (!originalName) {
      ledger.categories[type] = unique([...ledger.categories[type], name]);
      ledger.items[type][name] = ledger.items[type][name] || [];
      return persist(ledger, assets, `新增${typeLabel}分類`);
    }
    if (!knownCategories.includes(originalName)) throw new Error(`找不到要修改的${typeLabel}分類`);
    if (name === originalName) return persist(ledger, assets, `更新${typeLabel}分類`);
    ledger.categories[type] = unique(ledger.categories[type].map(row => row === originalName ? name : row).concat(name));
    ledger.items[type][name] = unique([...(ledger.items[type][name] || []), ...(ledger.items[type][originalName] || [])]);
    delete ledger.items[type][originalName];
    ledger.entries.filter(row => row.type === type && row.category === originalName).forEach(row => { row.category = name; });
    ledger.recurringRules.filter(row => row.type === type && row.category === originalName).forEach(row => { row.category = name; });
    if (type === "expense") {
      ledger.creditInstallments.filter(row => row.category === originalName).forEach(row => { row.category = name; });
      ledger.budgets.filter(row => row.category === originalName).forEach(row => { row.category = name; });
    }
    ledger.templates.filter(row => row.type === type && row.category === originalName).forEach(row => { row.category = name; refreshTemplateSignature(row); });
    return persist(ledger, assets, `重新命名${typeLabel}分類`);
  }

  function saveCategoryRule(values) {
    const { ledger, assets } = load();
    const keyword = String(values.keyword || "").trim();
    const category = String(values.category || "").trim();
    const type = values.type === "income" ? "income" : "expense";
    if (!keyword || !category) throw new Error("請輸入關鍵字與分類");
    const existing = ledger.categoryRules.find(row => row.id === values.id);
    const duplicate = ledger.categoryRules.find(row => row.id !== values.id && row.type === type && String(row.keyword || "").toLowerCase() === keyword.toLowerCase());
    if (duplicate) throw new Error("此收支類型已有相同關鍵字規則");
    const rule = { id: existing?.id || uid("category-rule"), keyword, category, type, updatedAt: nowIso() };
    if (existing) Object.assign(existing, rule); else ledger.categoryRules.unshift(rule);
    ledger.categoryRules = ledger.categoryRules.slice(0, 100);
    ledger.categories[type] = unique([...(ledger.categories[type] || []), category]);
    if (type === "expense") { ledger.items.expense = ledger.items.expense || {}; ledger.items.expense[category] = ledger.items.expense[category] || []; }
    return persist(ledger, assets, existing ? "更新自動分類規則" : "新增自動分類規則");
  }

  function removeCategoryRule(id) {
    const { ledger, assets } = load();
    const before = ledger.categoryRules.length;
    ledger.categoryRules = ledger.categoryRules.filter(row => row.id !== id);
    if (before === ledger.categoryRules.length) throw new Error("找不到自動分類規則");
    return persist(ledger, assets, "刪除自動分類規則");
  }

  function removeCategory(typeValue, nameValue) {
    const { ledger, assets } = load();
    prepareTaxonomy(ledger);
    const type = taxonomyType(typeValue);
    const typeLabel = type === "income" ? "收入" : "支出";
    const name = String(nameValue || "").trim();
    if (!name || name === "未分類") throw new Error("「未分類」是系統保留分類，不能刪除");
    const items = ledger.items[type][name] || [];
    ledger.categories[type] = unique(ledger.categories[type].filter(row => row !== name).concat("未分類"));
    ledger.items[type]["未分類"] = unique([...(ledger.items[type]["未分類"] || []), ...items]);
    delete ledger.items[type][name];
    ledger.entries.filter(row => row.type === type && row.category === name).forEach(row => { row.category = "未分類"; });
    ledger.recurringRules.filter(row => row.type === type && row.category === name).forEach(row => { row.category = "未分類"; });
    ledger.templates.filter(row => row.type === type && row.category === name).forEach(row => { row.category = "未分類"; refreshTemplateSignature(row); });
    if (type === "expense") {
      ledger.creditInstallments.filter(row => row.category === name).forEach(row => { row.category = "未分類"; });
      const removedBudgets = ledger.budgets.filter(row => row.category === name);
      removedBudgets.forEach(row => recycle(ledger, "budget", row));
      ledger.budgets = ledger.budgets.filter(row => row.category !== name);
    }
    return persist(ledger, assets, `刪除${typeLabel}分類`);
  }

  function saveItem(values) {
    const { ledger, assets } = load();
    prepareTaxonomy(ledger);
    const type = taxonomyType(values.type);
    const typeLabel = type === "income" ? "收入" : "支出";
    const originalCategory = String(values.originalCategory || "").trim();
    const originalName = String(values.originalName || "").trim();
    const category = String(values.category || "未分類").trim() || "未分類";
    const name = String(values.name || "").trim();
    if (!name) throw new Error(`請輸入${typeLabel}項目名稱`);
    const expenseOnlyItems = type === "expense" ? ledger.creditInstallments.filter(row => row.category === category).map(row => row.item) : [];
    const destinationItems = unique([...(ledger.items[type][category] || []), ...ledger.entries.filter(row => row.type === type && row.category === category).map(row => row.item), ...ledger.recurringRules.filter(row => row.type === type && row.category === category).map(row => row.item), ...ledger.templates.filter(row => row.type === type && row.category === category).map(row => row.item), ...expenseOnlyItems]);
    if ((category !== originalCategory || name !== originalName) && destinationItems.includes(name)) throw new Error(`此分類已有相同的${typeLabel}項目`);
    ledger.categories[type] = unique([...ledger.categories[type], category]);
    if (originalName) {
      ledger.items[type][originalCategory] = (ledger.items[type][originalCategory] || []).filter(row => row !== originalName);
      if (!ledger.items[type][originalCategory].length) delete ledger.items[type][originalCategory];
      ledger.entries.filter(row => row.type === type && row.category === originalCategory && row.item === originalName).forEach(row => { row.category = category; row.item = name; });
      ledger.recurringRules.filter(row => row.type === type && row.category === originalCategory && row.item === originalName).forEach(row => { row.category = category; row.item = name; });
      if (type === "expense") ledger.creditInstallments.filter(row => row.category === originalCategory && row.item === originalName).forEach(row => { row.category = category; row.item = name; });
      ledger.templates.filter(row => row.type === type && row.category === originalCategory && row.item === originalName).forEach(row => { row.category = category; row.item = name; refreshTemplateSignature(row); });
    }
    ledger.items[type][category] = unique([...(ledger.items[type][category] || []), name]);
    return persist(ledger, assets, `${originalName ? "修改" : "新增"}${typeLabel}項目`);
  }

  function removeItem(typeValue, categoryValue, nameValue) {
    const { ledger, assets } = load();
    prepareTaxonomy(ledger);
    const type = taxonomyType(typeValue);
    const typeLabel = type === "income" ? "收入" : "支出";
    const category = String(categoryValue || "").trim();
    const name = String(nameValue || "").trim();
    if (!category || !name) throw new Error(`找不到要刪除的${typeLabel}項目`);
    ledger.items[type][category] = (ledger.items[type][category] || []).filter(row => row !== name);
    ledger.entries.filter(row => row.type === type && row.category === category && row.item === name).forEach(row => { row.item = ""; });
    ledger.recurringRules.filter(row => row.type === type && row.category === category && row.item === name).forEach(row => { row.item = ""; });
    if (type === "expense") ledger.creditInstallments.filter(row => row.category === category && row.item === name).forEach(row => { row.item = ""; });
    ledger.templates.filter(row => row.type === type && row.category === category && row.item === name).forEach(row => { row.item = ""; refreshTemplateSignature(row); });
    return persist(ledger, assets, `刪除${typeLabel}項目`);
  }

  function saveExpenseCategory(values) { return saveCategory({ ...values, type: "expense" }); }
  function removeExpenseCategory(name) { return removeCategory("expense", name); }
  function saveExpenseItem(values) { return saveItem({ ...values, type: "expense" }); }
  function removeExpenseItem(category, name) { return removeItem("expense", category, name); }

  function upsertBudget(values) {
    const { ledger, assets } = load();
    const category = String(values.category || "").trim();
    const amount = Math.max(0, number(values.amount));
    if (!category || !amount) throw new Error("請選擇分類並輸入預算");
    const row = ledger.budgets.find(item => item.id === values.id || item.category === category);
    if (row) Object.assign(row, { category, amount, updatedAt: nowIso() });
    else ledger.budgets.push({ id: uid("budget"), category, amount, createdAt: nowIso() });
    return persist(ledger, assets, row ? "修改分類預算" : "新增分類預算");
  }

  function removeBudget(id) {
    const { ledger, assets } = load();
    const index = ledger.budgets.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆分類預算");
    recycle(ledger, "budget", ledger.budgets[index]);
    ledger.budgets.splice(index, 1);
    return persist(ledger, assets, "刪除分類預算");
  }

  function addInstallment(values) {
    const { ledger, assets } = load();
    const row = { id: uid("installment"), card: values.card || "", purchaseDate: values.purchaseDate || localDate(), merchant: values.merchant || "", category: values.category || "其他支出", item: values.item || "", totalAmount: Math.max(0, number(values.totalAmount)), months: Math.max(2, number(values.months) || 2), startMonth: String(values.startMonth || monthOf()).slice(0, 7), note: values.note || "", createdAt: nowIso() };
    if (!row.card || !row.totalAmount) throw new Error("請完整填寫分期資料");
    ledger.creditInstallments.push(row);
    return persist(ledger, assets, "新增信用卡分期");
  }

  function updateInstallment(id, values) {
    const { ledger, assets } = load();
    const row = ledger.creditInstallments.find(item => item.id === id);
    if (!row) throw new Error("找不到這筆分期");
    Object.assign(row, { card: values.card || "", purchaseDate: values.purchaseDate || localDate(), merchant: values.merchant || "", category: values.category || "其他支出", item: values.item || "", totalAmount: Math.max(0, number(values.totalAmount)), months: Math.max(2, number(values.months) || 2), startMonth: String(values.startMonth || monthOf()).slice(0, 7), note: values.note || "", updatedAt: nowIso() });
    return persist(ledger, assets, "修改信用卡分期");
  }

  function removeInstallment(id) {
    const { ledger, assets } = load();
    const index = ledger.creditInstallments.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆分期");
    recycle(ledger, "installment", ledger.creditInstallments[index]); ledger.creditInstallments.splice(index, 1);
    return persist(ledger, assets, "刪除信用卡分期");
  }

  function addReconciliation(values) {
    const { ledger, assets } = load();
    const account = accountBalances(ledger, assets, values.date || localDate()).find(row => row.name === values.account);
    if (!account) throw new Error("找不到盤點帳戶");
    const actual = number(values.actualBalance), book = number(account.balance), diff = actual - book, date = values.date || localDate();
    const reconciliationId = uid("reconcile");
    let entryId = "";
    if (diff) {
      const credit = account.type === "信用卡";
      entryId = uid("entry"); ledger.entries.push({ id: entryId, reconciliationId, type: (credit ? diff < 0 : diff > 0) ? "income" : "expense", date, amount: Math.abs(diff), category: credit ? "信用卡負債盤點調整" : "現金盤點調整", item: credit ? (diff > 0 ? "增加負債" : "沖減負債") : (diff > 0 ? "現金多出" : "現金短少"), isReconciliationAdjustment: true, account: account.name, merchant: "帳戶盤點", note: `盤點調整：帳面 ${book}，實際 ${actual}`, createdAt: nowIso() });
    }
    ledger.reconciliations.push({ id: reconciliationId, date, account: account.name, bookBalance: book, actualBalance: actual, diff, entryId, createdAt: nowIso() });
    return persist(ledger, assets, "建立帳戶盤點");
  }

  function previewReconciliationRefresh(id) {
    const {ledger,assets}=load(),row=ledger.reconciliations.find(r=>r.id===id);
    if(!row)throw new Error('找不到盤點紀錄');
    if(ledger.reconciliations.some(r=>r.account===row.account&&r.id!==id&&r.date>=row.date))throw new Error('請使用此帳戶最新一筆、日期唯一的盤點紀錄');
    if(isMonthClosed(row.date.slice(0,7)))throw new Error('盤點月份已關帳，請先重新開帳');
    if(row.date>localDate()||!Number.isFinite(Number(row.actualBalance)))throw new Error('盤點日期或實際餘額無效');
    const entry=ledger.entries.find(e=>e.id===row.entryId),clean={...ledger,entries:ledger.entries.filter(e=>e.id!==row.entryId)},account=accountBalances(clean,assets,row.date).find(a=>a.name===row.account);
    if(!account)throw new Error('找不到盤點帳戶');
    const legacyEntry=entry&&!entry.reconciliationId&&entry.account===row.account&&entry.date===row.date&&entry.merchant==='帳戶盤點'&&['現金盤點調整','信用卡負債盤點調整'].includes(entry.category)&&Math.abs(Number(entry.amount)-Math.abs(Number(row.diff)))<0.005&&entry.type===((account.type==='信用卡'?row.diff<0:row.diff>0)?'income':'expense');
    if(row.entryId&&(!entry||!((entry.reconciliationId===id&&entry.isReconciliationAdjustment)||legacyEntry)))throw new Error('盤點調整連結異常，請先核對');
    const book=number(account.balance),diff=roundMoney(Number(row.actualBalance)-book),change=roundMoney(diff-number(row.diff)),current=accountBalances(ledger,assets).find(a=>a.name===row.account).balance;
    return {id,account:row.account,currency:account.currency,date:row.date,actual:Number(row.actualBalance),book,diff,change,current,after:roundMoney(current+change),fingerprint:JSON.stringify([ledger,assets])};
  }
  function applyReconciliationRefresh(preview) {
    const fresh=previewReconciliationRefresh(preview?.id);if(fresh.fingerprint!==preview.fingerprint)throw new Error('預覽後資料已改變，請重新預覽');if(!fresh.change)return fresh;
    const {ledger,assets}=load(),row=ledger.reconciliations.find(r=>r.id===fresh.id),account=ledger.accounts.find(a=>a.name===row.account),entry=ledger.entries.find(e=>e.id===row.entryId),{refreshHistory,...original}=row;
    createBackup('重新核算歷史盤點前');row.refreshHistory=[...(refreshHistory||[]),{record:original,entry:entry?{...entry}:null,at:nowIso()}];
    const adjusted={id:entry?.id||uid('entry'),reconciliationId:row.id,type:(account.type==='信用卡'?fresh.diff<0:fresh.diff>0)?'income':'expense',date:row.date,amount:Math.abs(fresh.diff),category:account.type==='信用卡'?'信用卡負債盤點調整':'現金盤點調整',item:'歷史盤點重新核算',isReconciliationAdjustment:true,account:row.account,merchant:'帳戶盤點',note:'依原已確認實際餘額重新核算；補登歷史交易後修復',createdAt:entry?.createdAt||nowIso(),updatedAt:nowIso()};
    if(entry)Object.assign(entry,adjusted);else ledger.entries.push(adjusted);
    Object.assign(row,{entryId:adjusted.id,bookBalance:fresh.book,diff:fresh.diff,updatedAt:nowIso()});persist(ledger,assets,'依既有盤點修復歷史交易現金影響');return fresh;
  }
  function removeReconciliation(id) {
    const { ledger, assets } = load();
    const index = ledger.reconciliations.findIndex(item => item.id === id);
    if (index < 0) throw new Error("找不到這筆盤點");
    const row = ledger.reconciliations[index];
    // New records carry a two-way link.  The entry-id condition preserves
    // compatibility with records created before that link existed.
    const adjustments = ledger.entries.filter(item => item.id === row.entryId || item.reconciliationId === row.id);
    adjustments.forEach(item => recycle(ledger, "entry", item));
    const adjustmentIds = new Set(adjustments.map(item => item.id));
    ledger.entries = ledger.entries.filter(item => !adjustmentIds.has(item.id));
    recycle(ledger, "reconciliation", row); ledger.reconciliations.splice(index, 1);
    amendClosedMonthSnapshots(ledger, adjustments.map(item => item.date));
    return persist(ledger, assets, "刪除帳戶盤點（同步撤回差額調整）");
  }

  function closeMonth(month = monthOf()) {
    const { ledger, assets } = load();
    const snapshot = clone(ledger); snapshot.monthCloseouts = [];
    ledger.monthCloseouts = ledger.monthCloseouts.filter(row => row.month !== month);
    const monthEnd = window.FinanceIntelligence?.day(window.FinanceIntelligence.monthDate(`${month}-01`,1),-1);
    if (window.FinanceIntelligence && monthEnd === localDate()) window.FinanceIntelligence.storeDaily(ledger,assets);
    const valuation = (assets.financialSnapshots || []).find(row=>row.date===monthEnd);
    ledger.monthCloseouts.unshift({ month, closedAt: nowIso(), ledger: snapshot, valuation:valuation?clone(valuation):null, valuationStatus:valuation?"available":"missing" });
    return persist(ledger, assets, `完成 ${month} 月結`);
  }

  function isMonthClosed(month) {
    return !!load().ledger.monthCloseouts?.some(row => row.month === month);
  }

  function reopenMonth(month = monthOf()) {
    const { ledger, assets } = load(); ledger.monthCloseouts = ledger.monthCloseouts.filter(row => row.month !== month);
    return persist(ledger, assets, `重新開啟 ${month} 月結`);
  }

  function upsertCreditStatementCheck(ledger, values) {
    const billMonth = String(values.billMonth || monthOf()).slice(0, 7), card = values.card || "";
    const entries = creditBillEntriesForPeriod(ledger, card, billMonth).sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")) || String(a.id || "").localeCompare(String(b.id || "")));
    const appAmount = sumMoney(entries, row => (row.type === "expense" ? 1 : -1) * number(row.amount));
    const statementAmount = number(values.statementAmount), existing = ledger.creditStatementChecks.find(row => row.creditBillId === values.creditBillId || (!values.creditBillId && row.card === card && row.billMonth === billMonth));
    const matchedEntries = entries.map(row => ({ id: row.id || "", date: row.date || "", type: row.type === "income" ? "income" : "expense", category: row.category || "未分類", item: row.item || "", merchant: row.merchant || "", amount: number(row.amount), note: row.note || "" }));
    const data = { id: existing?.id || uid("statement"), creditBillId: values.creditBillId || existing?.creditBillId || "", card, billMonth, statementAmount, appAmount, diff: statementAmount - appAmount, matchedKeys: matchedEntries.map(row => row.id).filter(Boolean), matchedEntries, rowCount: entries.length, matchedAmount: appAmount, note: values.note || "", checkedAt: nowIso(), updatedAt: nowIso() };
    if (existing) Object.assign(existing, data); else ledger.creditStatementChecks.push(data);
    return data;
  }

  function saveCreditStatementCheck(values) {
    const { ledger, assets } = load();
    upsertCreditStatementCheck(ledger, values);
    return persist(ledger, assets, "儲存信用卡對帳");
  }

  function removeCreditStatementCheck(id) {
    const { ledger, assets } = load(); ledger.creditStatementChecks = ledger.creditStatementChecks.filter(row => row.id !== id);
    return persist(ledger, assets, "刪除信用卡對帳");
  }

  function updatePurchase(id, values) {
    const { ledger, assets } = load(); const row = assets.purchaseRecords.find(item => item.id === id); if (!row) throw new Error("找不到這筆投資交易");
    const market = normalizeInvestmentMarket(values.market);
    const settlement=tradeSettlementFields(values,ledger,assets,row);
    Object.assign(row, { date: values.date || localDate(), type: values.type === "sell" ? "sell" : "buy", market, code: String(values.code || "").trim().toUpperCase(), name: values.name || "", shares: Math.max(0, number(values.shares)), price: Math.max(0, number(values.price)), fee: Math.max(0, number(values.fee)), tax: Math.max(0, number(values.tax)), currency: normalizeCurrency(values.currency || marketCurrency(market)), cashAccount: values.cashAccount || "", note: values.note || "", ...settlement, updatedAt: nowIso() });
    return persist(ledger, assets, "修改投資交易");
  }

  function removePurchase(id) { const { ledger, assets } = load(); const index=assets.purchaseRecords.findIndex(row=>row.id===id); if(index<0)throw new Error("找不到這筆投資交易"); recycle(ledger,'purchase',assets.purchaseRecords[index]);assets.purchaseRecords.splice(index,1); return persist(ledger,assets,"刪除投資交易"); }
  function updateDividend(id, values) { const { ledger, assets }=load(); const row=assets.dividends.find(item=>item.id===id); if(!row)throw new Error("找不到這筆股息"); Object.assign(row,{date:values.date||localDate(),source:values.source||"",currency:normalizeCurrency(values.currency||"TWD"),amount:Math.max(0,number(values.amount)),cashAccount:values.cashAccount||"",note:values.note||"",updatedAt:nowIso()}); return persist(ledger,assets,"修改股息收入"); }
  function removeDividend(id) { const {ledger,assets}=load(); const index=assets.dividends.findIndex(row=>row.id===id); if(index<0)throw new Error("找不到這筆股息"); assets.dividends.splice(index,1); return persist(ledger,assets,"刪除股息收入"); }

  function holdingCollection(assets, assetClass) { return ({tw:assets.tw,us:assets.us,funds:assets.funds,usdFunds:assets.usdFunds,gold:assets.gold,silver:assets.silver})[assetClass] || assets.tw; }
  function holdingCost(values) { if(values.cost===undefined)return {}; if(values.cost==='')return {cost:null}; const cost=Number(values.cost); if(!Number.isFinite(cost)||cost<0)throw new Error('平均成本必須是有效的非負數'); return {cost}; }
  function setTradeSettlement(id,status){
    if(!['pending','settled'].includes(status))throw new Error('交割狀態無效');const {ledger,assets}=load(),row=assets.purchaseRecords.find(r=>r.id===id);
    if(!row||!['buy','sell'].includes(row.type)||/^(AI-)?PAPER-/.test(row.brokerFillId||'')||row.externalSource==='auto-trading-center')throw new Error('找不到真實交易');
    if(!row.cashAccount||!ledger.accounts.some(a=>a.name===row.cashAccount&&a.type!=='信用卡'))throw new Error('請先指定有效交割帳戶');
    if(row.date>localDate())throw new Error('未來交易尚未成交');
    if(row.settlementStatus===status)return;
    row.settlementStatus=status;row.settlementConfirmedAt=status==='settled'?nowIso():'';row.updatedAt=nowIso();return persist(ledger,assets,status==='pending'?'標記投資交易待交割':'確認投資交易已交割');
  }
  function addHolding(values) { const {ledger,assets}=load(); const rows=holdingCollection(assets,values.assetClass); rows.push({...holdingCost(values),id:uid("holding"),code:String(values.code||"").trim().toUpperCase(),name:values.name||"",shares:Math.max(0,number(values.shares)),units:Math.max(0,number(values.shares)),price:Math.max(0,number(values.price)),currency:normalizeCurrency(values.currency||((values.assetClass==="us"||values.assetClass==="usdFunds")?"USD":"TWD")),createdAt:nowIso()}); return persist(ledger,assets,"新增投資持倉"); }
  function updateHolding(assetClass,id,values) { const {ledger,assets}=load(); const source=holdingCollection(assets,assetClass),index=source.findIndex(item=>item.id===id),row=source[index]; if(!row)throw new Error("找不到這筆持倉"); Object.assign(row,{...holdingCost(values),code:String(values.code||"").trim().toUpperCase(),name:values.name||"",shares:Math.max(0,number(values.shares)),units:Math.max(0,number(values.shares)),price:Math.max(0,number(values.price)),currency:normalizeCurrency(values.currency||row.currency||"TWD"),updatedAt:nowIso()}); if(values.assetClass&&values.assetClass!==assetClass){source.splice(index,1);holdingCollection(assets,values.assetClass).push(row);} return persist(ledger,assets,"修改投資持倉"); }
  function removeHolding(assetClass,id) { const {ledger,assets}=load(); const rows=holdingCollection(assets,assetClass),index=rows.findIndex(row=>row.id===id); if(index<0)throw new Error("找不到這筆持倉"); rows.splice(index,1); return persist(ledger,assets,"刪除投資持倉"); }
  function syncLegacyHolding(key) {
    const { ledger, assets } = load();
    const summary = stockPositionSummary(assets);
    const position = [...summary.active, ...summary.closed].find(row => row.key === key);
    if (!position) throw new Error("找不到可同步的交易持倉");
    const rows = holdingCollection(assets, position.manualAssetClass);
    const matches = rows.filter(item => stockTradeKey({...item,market:position.market,currency:item.currency||position.currency})===key);
    const row = position.manualId ? rows.find(item => item.id === position.manualId) : matches[0];
    if (!row) throw new Error("找不到舊持倉資料");
    if(!row.id)row.id=uid("holding");
    if (row.legacySharesBeforeTradeSync === undefined) row.legacySharesBeforeTradeSync = number(row.shares ?? row.units ?? row.quantity);
    row.shares = position.shares;
    if ("units" in row) row.units = position.shares;
    if ("quantity" in row) row.quantity = position.shares;
    row.tradeManaged = true;
    delete row.consolidatedIntoHoldingId;
    row.reconciledAt = nowIso();
    row.updatedAt = row.reconciledAt;
    for (const duplicate of matches) {
      if (duplicate === row) continue;
      if (!duplicate.id) duplicate.id=uid('holding');
      if (duplicate.legacyBeforeTradeSync===undefined) duplicate.legacyBeforeTradeSync=clone(duplicate);
      if (duplicate.legacySharesBeforeTradeSync===undefined) duplicate.legacySharesBeforeTradeSync=number(duplicate.shares??duplicate.units??duplicate.quantity);
      duplicate.shares=0;
      for(const field of ['units','quantity','marketValue','value','currentValue'])if(field in duplicate)duplicate[field]=0;
      duplicate.tradeManaged=true;duplicate.reconciledAt=row.reconciledAt;duplicate.updatedAt=row.reconciledAt;
      duplicate.consolidatedIntoHoldingId=row.id;
    }
    return persist(ledger, assets, position.closed ? "同步已出清持倉" : "同步交易持股");
  }
  function zeroLegacyStockHoldings() {
    const {ledger,assets}=load();let changed=0;
    const correctedAt=nowIso();
    for(const assetClass of ['tw','us'])for(const row of assets[assetClass]||[]){
      const fields=['shares','units','quantity','marketValue','value','currentValue'];
      if(!fields.some(field=>number(row[field])!==0))continue;
      if(row.legacyBeforeZero===undefined)row.legacyBeforeZero=Object.fromEntries(fields.filter(field=>field in row).map(field=>[field,row[field]]));
      if(row.legacySharesBeforeTradeSync===undefined)row.legacySharesBeforeTradeSync=number(row.shares??row.units??row.quantity);
      if(!row.id)row.id=uid('holding');
      row.shares=0;for(const field of fields)if(field in row)row[field]=0;
      row.tradeManaged=true;row.reconciledAt=correctedAt;row.updatedAt=row.reconciledAt;row.zeroReason='使用者確認目前沒有持有股票';changed++;
    }
    assets.stockHoldingCorrections=[...(assets.stockHoldingCorrections||[]).filter(r=>r.id!=='legacy-stock-zero'),{id:'legacy-stock-zero',scope:'tw-us',updatedAt:correctedAt,reason:'使用者確認目前沒有持有股票'}];
    persist(ledger,assets,'使用者確認全部舊股票持倉歸零');
    return {changed};
  }
  function addAssetSnapshot(values={}) { const {ledger,assets}=load(); const summary=assetSummary(ledger,assets); const date=values.date||localDate(); assets.assetSnapshots=assets.assetSnapshots.filter(row=>row.date!==date); assets.assetSnapshots.push({id:uid("snapshot"),date,total:summary.totalAssets,liabilities:summary.liabilities,net:summary.netWorth,createdAt:nowIso()}); return persist(ledger,assets,"建立資產快照"); }

  function listBackups() { return readJson(KEYS.backups, []).map(({ data, ...meta }) => meta); }
  function readBackup(id) { const row=readJson(KEYS.backups,[]).find(item=>item.id===id);if(!row?.data)throw new Error("找不到指定還原點");return clone(row.data); }
  function restoreBackup(id) {
    const backup = readJson(KEYS.backups, []).find(row => row.id === id);
    if (!backup?.data) throw new Error("找不到指定還原點");
    createBackup("還原前自動備份");
    return persist(backup.data.ledger, backup.data.assets, `還原：${backup.reason}`, { backup: false });
  }

  function marketSymbols(assetsInput) {
    const assets = ensureAssets(assetsInput || load().assets);
    const rows = [
      ...(assets.tw || []).map(row => ({ ...row, market: "TW" })),
      ...(assets.us || []).map(row => ({ ...row, market: "US" })),
      ...(assets.purchaseRecords || []),
      ...(assets.twWatchlist || []).map(row => ({ ...row, market: "TW" })),
      ...(assets.usWatchlist || []).map(row => ({ ...row, market: "US" }))
    ];
    const uniqueSymbols = new Map();
    rows.forEach(row => {
      const market = normalizeInvestmentMarket(row.market);
      const code = String(row.code || "").trim().toUpperCase();
      if (!code || !["TW", "US"].includes(market)) return;
      uniqueSymbols.set(`${market}:${code}`, { code, name: row.name || "" });
    });
    const values = [...uniqueSymbols.entries()];
    return {
      generatedAt: nowIso(),
      tw: values.filter(([key]) => key.startsWith("TW:")).map(([, row]) => row),
      us: values.filter(([key]) => key.startsWith("US:")).map(([, row]) => row)
    };
  }

  function marketDocument(payload, key) {
    const nested = payload?.[key];
    return nested && typeof nested === "object" && nested[key] && typeof nested[key] === "object" ? nested : payload || {};
  }

  function applyMarketSnapshot(payload = {}) {
    const { ledger, assets } = load();
    const priceDocument = marketDocument(payload, "prices");
    const rateDocument = marketDocument(payload, "rates");
    const valuationDocument = marketDocument(payload, "valuations");
    const prices = priceDocument.prices && typeof priceDocument.prices === "object" ? priceDocument.prices : {};
    const rates = rateDocument.rates && typeof rateDocument.rates === "object" ? rateDocument.rates : {};
    const valuations = valuationDocument.valuations && typeof valuationDocument.valuations === "object" ? valuationDocument.valuations : {};
    const stamp = [priceDocument.generatedAt || "", rateDocument.generatedAt || "", valuationDocument.generatedAt || ""].join("|");
    if (stamp && assets.marketDataMeta?.stamp === stamp) {
      return { unchanged: true, pricesUpdated: 0, ratesUpdated: 0, valuationsUpdated: 0, generatedAt: assets.marketDataMeta.generatedAt || "" };
    }

    let pricesUpdated = 0;
    let ratesUpdated = 0;
    assets.marketPrices = { ...(assets.marketPrices || {}) };
    Object.entries(prices).forEach(([rawKey, rawQuote]) => {
      const quote = rawQuote && typeof rawQuote === "object" ? rawQuote : { price: rawQuote };
      const market = String(quote.market || String(rawKey).split(":")[0] || "TW").toUpperCase() === "US" ? "US" : "TW";
      const code = String(quote.symbol || String(rawKey).split(":").pop() || "").trim().toUpperCase();
      const price = number(quote.price);
      const key = marketQuoteKey(market, code);
      if (!key || price <= 0) return;
      assets.marketPrices[key] = {
        ...quote, market, symbol: code, price,
        currency: normalizeCurrency(quote.currency || (market === "US" ? "USD" : "TWD")),
        fetchedAt: quote.fetchedAt || priceDocument.generatedAt || nowIso()
      };
      const collection = market === "US" ? assets.us : assets.tw;
      collection.filter(row => String(row.code || "").trim().toUpperCase() === code).forEach(row => {
        row.price = price;
        row.currentPrice = price;
        row.priceUpdatedAt = quote.fetchedAt || priceDocument.generatedAt || nowIso();
      });
      const watchlist = market === "US" ? assets.usWatchlist : assets.twWatchlist;
      (watchlist || []).filter(row => String(row.code || "").trim().toUpperCase() === code).forEach(row => { row.price = price; });
      pricesUpdated += 1;
    });
    Object.entries(rates).forEach(([currency, rawRate]) => {
      const code = normalizeCurrency(currency);
      const rate = number(rawRate);
      if (!code || code === "TWD" || rate <= 0) return;
      assets.fxRates[code] = rate;
      if (code === "USD") assets.rates.usd = rate;
      ratesUpdated += 1;
    });
    assets.fxRates.TWD = 1;
    if (Object.keys(valuations).length) assets.valuationCache = { ...(assets.valuationCache || {}), ...valuations };
    const generatedAt = priceDocument.generatedAt || rateDocument.generatedAt || valuationDocument.generatedAt || nowIso();
    assets.fxRateMeta = ratesUpdated ? { generatedAt: rateDocument.generatedAt || generatedAt, source: rateDocument.source || "自動匯率" } : assets.fxRateMeta;
    assets.marketDataMeta = {
      stamp, generatedAt,
      priceGeneratedAt: priceDocument.generatedAt || "",
      rateGeneratedAt: rateDocument.generatedAt || "",
      valuationGeneratedAt: valuationDocument.generatedAt || "",
      priceSource: Object.values(prices)[0]?.source || priceDocument.source || "市場行情",
      rateSource: rateDocument.source || "匯率資料",
      pricesUpdated, ratesUpdated, valuationsUpdated: Object.keys(valuations).length
    };
    if (!pricesUpdated && !ratesUpdated && !Object.keys(valuations).length) {
      return { unchanged: true, pricesUpdated: 0, ratesUpdated: 0, valuationsUpdated: 0, generatedAt };
    }
    persist(ledger, assets, "更新股價與匯率", { backup: false });
    return { unchanged: false, pricesUpdated, ratesUpdated, valuationsUpdated: Object.keys(valuations).length, generatedAt };
  }

  function previewBundle(payload) {
    const current = load();
    let ledger = current.ledger;
    let assets = current.assets;
    if (payload?.ledger || payload?.assets) {
      ledger = payload.ledger || ledger; assets = payload.assets || assets;
    } else if (payload?.accountingLedger || payload?.tw || payload?.purchaseRecords) {
      assets = payload;
      if (payload.accountingLedger) ledger = payload.accountingLedger;
    } else if (payload?.entries || payload?.accounts) ledger = payload;
    else throw new Error("無法辨識此財務存檔格式");
    return {ledger:ensureLedger(clone(ledger)),assets:ensureAssets(clone(assets))};
  }
  function importBundle(payload) { const {ledger,assets}=previewBundle(payload);repairCreditBillPayments({ledger,assets});return persist(ledger,assets,"還原／匯入完整財務存檔"); }

  function exportBundle() {
    const current = load();
    return { product: "TSUBIN Personal Finance Center", exportedAt: nowIso(), schemaVersion: VERSION, ...current };
  }

  function insights() {
    const { ledger, assets, events, updatedAt, deviceId } = load();
    return {
      ledger, assets, events, updatedAt, deviceId,
      assetsSummary: assetSummary(ledger, assets),
      stockPositions: stockPositionSummary(assets),
      month: monthSummary(ledger, assets),
      alerts: alerts(ledger, assets),
      averageMonthlyExpense: averageMonthlyExpense(ledger, assets),
      forecast: financialForecast(ledger, assets),
      investmentPerformance: investmentPerformance(assets),
      health: financialHealth(ledger, assets)
    };
  }

  window.FinanceCore = {
    creditBillEntriesForPeriod, tradeNetAmount, tradeTwdAmount, tradeAccountAmount, setTradeSettlement, previewReconciliationRefresh, applyReconciliationRefresh, VERSION, KEYS, load, touch, persist, insights, buildEvents, accountBalances, assetSummary, monthSummary, alerts, setCreditEntryManualPaymentComplete, setCardFeeRate, setBankFee, saveBankStatement,
    recurringAnnualMonth, recurringDatesForMonth, recurringOccurrences, materializeDueRecurring, repairRecurringEntries,
    addEntry, updateEntry, removeEntry, repairOrphanForeignCardFees, saveEntryTemplate, removeTemplate, importEntries, importTradeRows, importBatches, undoImportBatch, addTransfer, updateTransfer, removeTransfer, addPurchase, importBrokerFills, addDividend,
    addAccount, updateAccount, addCreditBill, updateCreditBill, removeCreditBill, setCreditBillPaid, repairCreditBillPayments, setCreditStatementEntryChecked, setCreditBillReconciled, excludeCreditStatementEntryFromBill, moveCreditStatementEntryToNextPeriod,
    addRecurring, updateRecurring, removeRecurring, saveCategory, removeCategory, saveItem, removeItem, saveExpenseCategory, removeExpenseCategory, saveExpenseItem, removeExpenseItem, saveCategoryRule, removeCategoryRule, upsertBudget, removeBudget,
    addInstallment, updateInstallment, removeInstallment, addReconciliation, removeReconciliation, closeMonth, reopenMonth, isMonthClosed,
    saveCreditStatementCheck, removeCreditStatementCheck, updatePurchase, removePurchase, updateDividend, removeDividend,
    addHolding, updateHolding, removeHolding, syncLegacyHolding, zeroLegacyStockHoldings, applyLegacyStockZero, addAssetSnapshot, stockPositionSummary,
    marketSymbols, applyMarketSnapshot,
    createBackup, listBackups, readBackup, restoreBackup, importBundle, previewBundle,
    exportBundle, localDate, monthOf, fxRate, roundMoney, sumMoney, financialForecast, investmentPerformance, financialHealth
  };
})();
