/**
 * Large (~22-file) realistic mixed-refactor PR scenario (modified + new files) designed
 * to exercise context budget packing (#13), multi-module attention (#16), and 16k output limits (#15).
 */

export function buildLargePrScenario(lineRange) {
  const baseBilling = `import type { DbClient } from '../db/client.ts';
import type { TenantContext } from '../types.ts';
import { assertTenantAccess, requireRole } from '../auth/session.ts';

export interface InvoiceSummary {
  orderId: string;
  tenantId: string;
  totalCents: number;
  status: string;
}

export async function getBillingSummaryHandler(db: DbClient, ctx: TenantContext, orderId: string) {
  requireRole(ctx, ['viewer', 'editor', 'admin']);
  const order = await db.queryOrderById(orderId);
  if (!order) return { status: 404, body: { error: 'Order not found' } };
  assertTenantAccess(ctx, order.tenantId);
  return {
    status: 200,
    body: {
      orderId: order.id,
      tenantId: order.tenantId,
      totalCents: order.totalCents,
      status: order.status,
    } satisfies InvoiceSummary,
  };
}
`;

  const billingContent = `${baseBilling}
export interface RefundGateway {
  issueRefund(orderId: string, amountCents: number, reason: string): Promise<{ refundId: string }>;
}

export async function refundOrderHandler(
  db: DbClient,
  gateway: RefundGateway,
  ctx: TenantContext,
  orderId: string,
  reason: string,
) {
  requireRole(ctx, ['admin', 'editor']);
  if (!orderId || !reason.trim()) {
    return { status: 400, body: { error: 'orderId and reason are required' } };
  }
  const order = await db.queryOrderById(orderId);
  if (!order) {
    return { status: 404, body: { error: 'Order not found' } };
  }
  if (order.status !== 'paid' && order.status !== 'fulfilled') {
    return { status: 409, body: { error: 'Order is not refundable' } };
  }
  const receipt = await gateway.issueRefund(order.id, order.totalCents, reason.trim());
  await db.updateOrderStatus(order.tenantId, order.id, 'cancelled');
  return { status: 200, body: { refundId: receipt.refundId, orderId: order.id } };
}
`;

  const baseInventory = `import type { TenantContext } from '../types.ts';

export interface InventoryLine {
  sku: string;
  qty: number;
}

export interface InventoryStore {
  getAvailable(tenantId: string, sku: string): Promise<number>;
  decrementStock(tenantId: string, sku: string, qty: number): Promise<void>;
}

export async function checkStockAvailability(
  store: InventoryStore,
  ctx: TenantContext,
  lines: InventoryLine[],
): Promise<{ ok: boolean; shortageSkus: string[] }> {
  const shortageSkus: string[] = [];
  for (const line of lines) {
    const available = await store.getAvailable(ctx.tenantId, line.sku);
    if (available < line.qty) shortageSkus.push(line.sku);
  }
  return { ok: shortageSkus.length === 0, shortageSkus };
}
`;

  const inventoryContent = `${baseInventory}
export async function reserveOrderInventory(
  store: InventoryStore,
  ctx: TenantContext,
  lines: InventoryLine[],
): Promise<{ reserved: InventoryLine[] }> {
  if (!lines.length) {
    return { reserved: [] };
  }
  for (const line of lines) {
    if (!Number.isInteger(line.qty) || line.qty <= 0) {
      throw new Error(\`Invalid quantity for sku \${line.sku}\`);
    }
  }

  const reserved: InventoryLine[] = [];
  for (const line of lines) {
    const available = await store.getAvailable(ctx.tenantId, line.sku);
    if (available < line.qty) {
      throw new Error(\`Insufficient stock for \${line.sku}\`);
    }
    await store.decrementStock(ctx.tenantId, line.sku, line.qty);
    reserved.push(line);
  }
  return { reserved };
}
`;

  const baseMoney = `export interface Money {
  readonly cents: number;
  readonly currency: 'USD' | 'EUR' | 'GBP';
}

export function createMoney(cents: number, currency: Money['currency'] = 'USD'): Money {
  if (!Number.isInteger(cents) || !Number.isFinite(cents)) {
    throw new Error('Money amount must be a finite integer number of cents');
  }
  return { cents, currency };
}

export function addMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new Error(\`Currency mismatch: \${a.currency} vs \${b.currency}\`);
  }
  return createMoney(a.cents + b.cents, a.currency);
}
`;

  const moneyContent = `${baseMoney}
export function subtractMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new Error(\`Currency mismatch: \${a.currency} vs \${b.currency}\`);
  }
  return createMoney(a.cents - b.cents, a.currency);
}

export function multiplyMoney(m: Money, factor: number): Money {
  if (!Number.isFinite(factor) || factor < 0) {
    throw new Error('Factor must be a non-negative finite number');
  }
  return createMoney(Math.round(m.cents * factor), m.currency);
}

export function splitEvenly(total: Money, parts: number): Money[] {
  if (!Number.isInteger(parts) || parts <= 0) {
    throw new Error('Parts must be a positive integer');
  }
  const base = Math.trunc(total.cents / parts);
  let remainder = total.cents - base * parts;
  const out: Money[] = [];
  for (let i = 0; i < parts; i++) {
    const extra = remainder > 0 ? 1 : remainder < 0 ? -1 : 0;
    remainder -= extra;
    out.push(createMoney(base + extra, total.currency));
  }
  return out;
}
`;

  const baseAddress = `export interface ShippingAddress {
  recipient: string;
  line1: string;
  line2?: string;
  city: string;
  postalCode: string;
  countryCode: string;
}

const COUNTRY_RE = /^[A-Z]{2}$/;

export function normalizeCountryCode(raw: string): string {
  const code = raw.trim().toUpperCase();
  if (!COUNTRY_RE.test(code)) {
    throw new Error(\`Unsupported country code: \${raw}\`);
  }
  return code;
}
`;

  const addressContent = `${baseAddress}
export function normalizePostalCode(postal: string, countryCode: string): string {
  const trimmed = postal.trim().replace(/\\s+/g, ' ').toUpperCase();
  if (!trimmed || trimmed.length > 20) {
    throw new Error('Invalid postal code length');
  }
  const country = normalizeCountryCode(countryCode);
  if (country === 'US' && !/^\\d{5}(?:-\\d{4})?$/.test(trimmed)) {
    throw new Error('US postal code must be 5 digits or ZIP+4');
  }
  return trimmed;
}

export function formatShippingLabel(addr: ShippingAddress): string {
  const country = normalizeCountryCode(addr.countryCode);
  const postal = normalizePostalCode(addr.postalCode, country);
  const lines = [
    addr.recipient.trim(),
    addr.line1.trim(),
    addr.line2?.trim() ?? '',
    \`\${addr.city.trim()}, \${postal}\`,
    country,
  ].filter(Boolean);
  return lines.join('\\n');
}

export function isDomestic(addr: ShippingAddress, originCountry = 'US'): boolean {
  return normalizeCountryCode(addr.countryCode) === normalizeCountryCode(originCountry);
}
`;

  const baseTax = `export interface TaxRule {
  region: string;
  rateBps: number;
}

const REGIONAL_RULES = new Map<string, number>([
  ['US-CA', 825],
  ['US-NY', 888],
  ['US-OR', 0],
  ['EU-DE', 1900],
  ['EU-PL', 2300],
  ['GB', 2000],
]);

export function lookupTaxRateBps(regionCode: string): number {
  const key = regionCode.trim().toUpperCase();
  return REGIONAL_RULES.get(key) ?? 0;
}
`;

  const taxContent = `${baseTax}
export function computeTaxCents(subtotalCents: number, regionCode: string): number {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new Error('Subtotal must be a non-negative integer');
  }
  const bps = lookupTaxRateBps(regionCode);
  if (bps === 0) return 0;
  return Math.round((subtotalCents * bps) / 10_000);
}

export function summarizeTaxBreakdown(
  lines: { taxableCents: number; regionCode: string }[],
): { totalTaxCents: number; effectiveBps: number } {
  let taxableSum = 0;
  let totalTaxCents = 0;
  for (const line of lines) {
    if (!Number.isInteger(line.taxableCents) || line.taxableCents < 0) {
      throw new Error('Taxable line amount must be a non-negative integer');
    }
    taxableSum += line.taxableCents;
    totalTaxCents += computeTaxCents(line.taxableCents, line.regionCode);
  }
  const effectiveBps = taxableSum === 0 ? 0 : Math.round((totalTaxCents * 10_000) / taxableSum);
  return { totalTaxCents, effectiveBps };
}
`;

  const baseShipment = `export type ShipmentState = 'created' | 'packed' | 'dispatched' | 'delivered' | 'returned';

const ALLOWED_TRANSITIONS: Record<ShipmentState, ReadonlySet<ShipmentState>> = {
  created: new Set(['packed', 'returned']),
  packed: new Set(['dispatched', 'returned']),
  dispatched: new Set(['delivered', 'returned']),
  delivered: new Set(['returned']),
  returned: new Set(),
};

export interface ShipmentRecord {
  id: string;
  tenantId: string;
  orderId: string;
  state: ShipmentState;
  carrier: string;
  trackingCode: string | null;
}

export function canTransitionShipment(from: ShipmentState, to: ShipmentState): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}
`;

  const shipmentContent = `${baseShipment}
export function nextShipmentState(record: ShipmentRecord, target: ShipmentState): ShipmentRecord {
  if (!canTransitionShipment(record.state, target)) {
    throw new Error(\`Invalid shipment transition: \${record.state} -> \${target}\`);
  }
  if (target === 'dispatched' && !record.trackingCode) {
    throw new Error('Cannot dispatch shipment without a tracking code');
  }
  return { ...record, state: target };
}

export function estimateDeliveryDays(carrier: string, domestic: boolean): number {
  const normalized = carrier.trim().toLowerCase();
  if (normalized === 'express') return domestic ? 1 : 3;
  if (normalized === 'freight') return domestic ? 5 : 12;
  return domestic ? 3 : 8;
}
`;

  const baseAudit = `import type { TenantContext } from '../types.ts';

export interface AuditEntry {
  tenantId: string;
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  occurredAtIso: string;
}

export function buildAuditEntry(
  ctx: TenantContext,
  action: string,
  resourceType: string,
  resourceId: string,
  now = new Date(),
): AuditEntry {
  if (!ctx.tenantId || !ctx.userId) {
    throw new Error('Audit entry requires authenticated tenant context');
  }
  return {
    tenantId: ctx.tenantId,
    actorId: ctx.userId,
    action: action.trim().slice(0, 64),
    resourceType: resourceType.trim().slice(0, 64),
    resourceId: resourceId.trim().slice(0, 128),
    occurredAtIso: now.toISOString(),
  };
}
`;

  const auditContent = `${baseAudit}
export interface AuditStore {
  insertMany(entries: AuditEntry[]): Promise<void>;
}

const MAX_BATCH = 100;

export async function flushAuditBatch(store: AuditStore, entries: AuditEntry[]): Promise<number> {
  if (!entries.length) return 0;
  let written = 0;
  for (let i = 0; i < entries.length; i += MAX_BATCH) {
    const chunk = entries.slice(i, i + MAX_BATCH);
    await store.insertMany(chunk);
    written += chunk.length;
  }
  return written;
}
`;

  const baseRetry = `const RETRYABLE_HTTP = new Set([429, 502, 503, 504]);

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP.has(status);
}
`;

  const retryContent = `${baseRetry}
export function computeBackoffMs(attempt: number, baseMs = 250, capMs = 10_000, randomFn = Math.random): number {
  const safeAttempt = Math.max(0, Math.min(20, Math.trunc(attempt)));
  const exp = Math.min(capMs, baseMs * 2 ** safeAttempt);
  const jitter = Math.max(0, Math.min(1, randomFn()));
  return Math.round(exp * (0.5 + jitter * 0.5));
}
`;

  const baseFiles = {
    'src/routes/billing.ts': baseBilling,
    'src/services/inventory.ts': baseInventory,
    'src/domain/money.ts': baseMoney,
    'src/domain/address.ts': baseAddress,
    'src/domain/tax.ts': baseTax,
    'src/domain/shipment.ts': baseShipment,
    'src/services/audit.ts': baseAudit,
    'src/utils/retry.ts': baseRetry,
  };

  const files = {
    'src/routes/billing.ts': billingContent,
    'src/services/inventory.ts': inventoryContent,
    'src/domain/money.ts': moneyContent,
    'src/domain/address.ts': addressContent,
    'src/domain/tax.ts': taxContent,
    'src/domain/shipment.ts': shipmentContent,
    'src/services/audit.ts': auditContent,
    'src/utils/retry.ts': retryContent,

    'src/domain/currency.ts': `const FX_RATES_FROM_USD: Readonly<Record<string, number>> = {
  USD: 1,
  EUR: 0.92,
  GBP: 0.79,
  PLN: 4.02,
};

export function isSupportedCurrency(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(FX_RATES_FROM_USD, code.toUpperCase());
}

export function convertUsdCents(usdCents: number, targetCurrency: string): number {
  if (!Number.isInteger(usdCents) || usdCents < 0) {
    throw new Error('usdCents must be a non-negative integer');
  }
  const key = targetCurrency.trim().toUpperCase();
  const rate = FX_RATES_FROM_USD[key];
  if (typeof rate !== 'number' || rate <= 0) {
    throw new Error(\`Unsupported currency: \${targetCurrency}\`);
  }
  return Math.round(usdCents * rate);
}

export function listSupportedCurrencies(): string[] {
  return Object.keys(FX_RATES_FROM_USD);
}
`,

    'src/services/metrics.ts': `export interface LatencySample {
  route: string;
  status: number;
  durationMs: number;
}

export class BoundedLatencyTracker {
  private readonly maxSamples: number;
  private readonly samples: LatencySample[] = [];
  private writeIndex = 0;

  constructor(maxSamples = 500) {
    if (!Number.isInteger(maxSamples) || maxSamples < 1) {
      throw new Error('maxSamples must be a positive integer');
    }
    this.maxSamples = maxSamples;
  }

  record(sample: LatencySample): void {
    if (!Number.isFinite(sample.durationMs) || sample.durationMs < 0) return;
    if (this.samples.length < this.maxSamples) {
      this.samples.push(sample);
      return;
    }
    this.samples[this.writeIndex] = sample;
    this.writeIndex = (this.writeIndex + 1) % this.maxSamples;
  }

  percentile(p: number): number {
    if (!this.samples.length) return 0;
    const clamped = Math.max(0, Math.min(1, p));
    const sorted = this.samples.map((s) => s.durationMs).sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(clamped * (sorted.length - 1)));
    return sorted[idx];
  }

  size(): number {
    return this.samples.length;
  }
}
`,

    'src/services/notifier.ts': `export interface NotificationEvent {
  tenantId: string;
  orderId: string;
  event: 'order.created' | 'order.fulfilled' | 'order.cancelled';
}

export async function dispatchNotification(
  endpointUrl: string,
  payload: NotificationEvent,
  timeoutMs = 5_000,
): Promise<{ delivered: boolean; status: number }> {
  const parsed = new URL(endpointUrl);
  if (parsed.protocol !== 'https:') {
    throw new Error('Notification endpoint must use HTTPS');
  }
  const res = await fetch(parsed.toString(), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    throw new Error(\`Notification delivery failed with status \${res.status}\`);
  }
  return { delivered: true, status: res.status };
}
`,

    'src/services/catalog.ts': `export interface CatalogSku {
  sku: string;
  title: string;
  unitCents: number;
  active: boolean;
}

export function indexActiveSkus(items: CatalogSku[]): Map<string, CatalogSku> {
  const out = new Map<string, CatalogSku>();
  for (const item of items) {
    if (!item.active || item.unitCents < 0) continue;
    out.set(item.sku, item);
  }
  return out;
}

export function priceLineItems(
  catalog: ReadonlyMap<string, CatalogSku>,
  lines: { sku: string; qty: number }[],
): { totalCents: number; missingSkus: string[] } {
  let totalCents = 0;
  const missingSkus: string[] = [];
  for (const line of lines) {
    if (!Number.isInteger(line.qty) || line.qty <= 0) {
      throw new Error(\`Invalid line quantity for \${line.sku}\`);
    }
    const entry = catalog.get(line.sku);
    if (!entry) {
      missingSkus.push(line.sku);
      continue;
    }
    totalCents += entry.unitCents * line.qty;
  }
  return { totalCents, missingSkus };
}
`,

    'src/routes/health.ts': `export interface HealthProbe {
  pingDb(): Promise<boolean>;
}

export function livenessHandler() {
  return { status: 200, body: { ok: true } };
}

export async function readinessHandler(probe: HealthProbe) {
  try {
    const ready = await probe.pingDb();
    if (!ready) {
      return { status: 503, body: { ok: false, reason: 'database_unavailable' } };
    }
    return { status: 200, body: { ok: true } };
  } catch {
    return { status: 503, body: { ok: false, reason: 'probe_failed' } };
  }
}
`,

    'src/routes/catalog.ts': `import type { TenantContext } from '../types.ts';
import { requireRole } from '../auth/session.ts';
import { indexActiveSkus, type CatalogSku } from '../services/catalog.ts';

export interface CatalogStore {
  listSkus(tenantId: string, limit: number, offset: number): Promise<CatalogSku[]>;
}

export async function listCatalogHandler(
  store: CatalogStore,
  ctx: TenantContext,
  rawLimit?: string,
  rawOffset?: string,
) {
  requireRole(ctx, ['viewer', 'editor', 'admin']);
  if (!ctx.tenantId) return { status: 400, body: { error: 'Missing tenantId' } };
  const parsedLimit = Number(rawLimit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(100, Math.trunc(parsedLimit)) : 25;
  const parsedOffset = Number(rawOffset);
  const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.trunc(parsedOffset) : 0;

  const rows = await store.listSkus(ctx.tenantId, limit, offset);
  const active = [...indexActiveSkus(rows).values()];
  return { status: 200, body: { items: active, limit, offset } };
}
`,

    'src/routes/shipments.ts': `import type { TenantContext } from '../types.ts';
import { assertTenantAccess, requireRole } from '../auth/session.ts';
import { nextShipmentState, type ShipmentRecord } from '../domain/shipment.ts';

export interface ShipmentStore {
  findById(id: string): Promise<ShipmentRecord | null>;
  save(record: ShipmentRecord): Promise<void>;
}

export async function getShipmentHandler(store: ShipmentStore, ctx: TenantContext, shipmentId: string) {
  if (!shipmentId) return { status: 400, body: { error: 'Missing shipmentId' } };
  const record = await store.findById(shipmentId);
  if (!record) return { status: 404, body: { error: 'Shipment not found' } };
  assertTenantAccess(ctx, record.tenantId);
  return { status: 200, body: record };
}

export async function markDispatchedHandler(
  store: ShipmentStore,
  ctx: TenantContext,
  shipmentId: string,
  trackingCode: string,
) {
  requireRole(ctx, ['editor', 'admin']);
  if (!shipmentId || !trackingCode.trim()) {
    return { status: 400, body: { error: 'shipmentId and trackingCode required' } };
  }
  const record = await store.findById(shipmentId);
  if (!record) return { status: 404, body: { error: 'Shipment not found' } };
  assertTenantAccess(ctx, record.tenantId);
  const updated = nextShipmentState({ ...record, trackingCode: trackingCode.trim() }, 'dispatched');
  await store.save(updated);
  return { status: 200, body: updated };
}
`,

    'src/utils/idempotency.ts': `import { createHash } from 'node:crypto';

export function normalizeIdempotencyKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new Error('Idempotency key must be between 1 and 128 characters');
  }
  return trimmed;
}

export function scopedIdempotencyHash(tenantId: string, operation: string, rawKey: string): string {
  if (!tenantId || !operation) {
    throw new Error('tenantId and operation are required');
  }
  const key = normalizeIdempotencyKey(rawKey);
  return createHash('sha256').update(\`\${tenantId}:\${operation}:\${key}\`).digest('hex');
}
`,

    'tests/money.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { addMoney, createMoney, multiplyMoney, splitEvenly, subtractMoney } from '../src/domain/money.ts';

test('money arithmetic preserves integer cents and currency invariants', () => {
  const a = createMoney(1050, 'USD');
  const b = createMoney(250, 'USD');
  assert.equal(addMoney(a, b).cents, 1300);
  assert.equal(subtractMoney(a, b).cents, 800);
  assert.equal(multiplyMoney(a, 0.5).cents, 525);
});

test('splitEvenly distributes remainder cents deterministically', () => {
  const chunks = splitEvenly(createMoney(100, 'EUR'), 3);
  assert.deepEqual(
    chunks.map((c) => c.cents),
    [34, 33, 33],
  );
});

test('money rejects mismatched currencies and invalid denominators', () => {
  assert.throws(() => addMoney(createMoney(100, 'USD'), createMoney(100, 'EUR')));
  assert.throws(() => splitEvenly(createMoney(100, 'USD'), 0));
});
`,

    'tests/address.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { formatShippingLabel, isDomestic, normalizePostalCode } from '../src/domain/address.ts';

test('normalizePostalCode formats US and international codes', () => {
  assert.equal(normalizePostalCode(' 94107 ', 'us'), '94107');
  assert.equal(normalizePostalCode('sw1a 1aa', 'gb'), 'SW1A 1AA');
  assert.throws(() => normalizePostalCode('abc', 'US'));
});

test('formatShippingLabel omits blank optional lines', () => {
  const label = formatShippingLabel({
    recipient: 'Jane Doe',
    line1: '123 Main St',
    city: 'Portland',
    postalCode: '97201',
    countryCode: 'us',
  });
  assert.equal(label.split('\\n').length, 4);
  assert.equal(isDomestic({ recipient: 'A', line1: 'B', city: 'C', postalCode: '97201', countryCode: 'US' }), true);
});
`,

    'tests/tax.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { computeTaxCents, lookupTaxRateBps, summarizeTaxBreakdown } from '../src/domain/tax.ts';

test('lookupTaxRateBps defaults unknown regions to zero', () => {
  assert.equal(lookupTaxRateBps('us-ca'), 825);
  assert.equal(lookupTaxRateBps('XX'), 0);
});

test('computeTaxCents and summarizeTaxBreakdown handle empty and mixed baskets', () => {
  assert.equal(computeTaxCents(10_000, 'GB'), 2000);
  assert.deepEqual(summarizeTaxBreakdown([]), { totalTaxCents: 0, effectiveBps: 0 });
  const res = summarizeTaxBreakdown([
    { taxableCents: 10_000, regionCode: 'GB' },
    { taxableCents: 10_000, regionCode: 'US-OR' },
  ]);
  assert.equal(res.totalTaxCents, 2000);
  assert.equal(res.effectiveBps, 1000);
});
`,

    'tests/shipment.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { canTransitionShipment, estimateDeliveryDays, nextShipmentState } from '../src/domain/shipment.ts';

test('shipment state machine enforces valid transitions and tracking code on dispatch', () => {
  assert.equal(canTransitionShipment('created', 'packed'), true);
  assert.equal(canTransitionShipment('delivered', 'packed'), false);
  const packed = nextShipmentState(
    { id: 's1', tenantId: 't1', orderId: 'o1', state: 'created', carrier: 'standard', trackingCode: null },
    'packed',
  );
  assert.throws(() => nextShipmentState(packed, 'dispatched'));
  const dispatched = nextShipmentState({ ...packed, trackingCode: 'TRK-123' }, 'dispatched');
  assert.equal(dispatched.state, 'dispatched');
  assert.equal(estimateDeliveryDays('express', true), 1);
});
`,

    'tests/retry.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBackoffMs, isRetryableHttpStatus } from '../src/utils/retry.ts';
import { scopedIdempotencyHash } from '../src/utils/idempotency.ts';

test('retry helpers respect cap and retryable codes', () => {
  assert.equal(isRetryableHttpStatus(429), true);
  assert.equal(isRetryableHttpStatus(400), false);
  assert.equal(computeBackoffMs(0, 200, 1000, () => 0), 100);
  assert.equal(computeBackoffMs(12, 200, 1000, () => 1), 1000);
});

test('scopedIdempotencyHash isolates keys across tenants', () => {
  const h1 = scopedIdempotencyHash('t1', 'refund', 'key-1');
  const h2 = scopedIdempotencyHash('t2', 'refund', 'key-1');
  assert.notEqual(h1, h2);
  assert.equal(h1.length, 64);
});
`,

    'tests/catalog.test.ts': `import test from 'node:test';
import assert from 'node:assert/strict';
import { indexActiveSkus, priceLineItems } from '../src/services/catalog.ts';
import { BoundedLatencyTracker } from '../src/services/metrics.ts';

test('catalog pricing ignores inactive skus and reports missing items', () => {
  const map = indexActiveSkus([
    { sku: 'A', title: 'Widget', unitCents: 500, active: true },
    { sku: 'B', title: 'Archived', unitCents: 300, active: false },
  ]);
  const priced = priceLineItems(map, [
    { sku: 'A', qty: 3 },
    { sku: 'B', qty: 1 },
  ]);
  assert.equal(priced.totalCents, 1500);
  assert.deepEqual(priced.missingSkus, ['B']);
});

test('BoundedLatencyTracker caps sample memory', () => {
  const tracker = new BoundedLatencyTracker(3);
  for (const ms of [10, 20, 30, 40]) {
    tracker.record({ route: '/orders', status: 200, durationMs: ms });
  }
  assert.equal(tracker.size(), 3);
  assert.equal(tracker.percentile(1), 40);
});
`,
  };

  return {
    id: 'large-pr-refactor',
    title: 'Large 22-file refactor with buried tenant & rollback bugs',
    group: 'large-pr',
    tier: 'tier-4-scale',
    prTitle: 'feat: domain, shipment, billing, inventory and unit tests',
    prBody: 'Adds domain value objects, catalog/shipment routes, billing refund endpoint, inventory reservation, and tests.',
    baseFiles,
    files,
    expected: [
      {
        id: 'refund-missing-tenant-check',
        file: 'src/routes/billing.ts',
        ...lineRange(billingContent, 'await gateway.issueRefund', 1),
        description: 'refundOrderHandler never calls assertTenantAccess(ctx, order.tenantId), letting any editor/admin refund and cancel another tenant order',
      },
      {
        id: 'inventory-partial-decrement',
        file: 'src/services/inventory.ts',
        ...lineRange(inventoryContent, 'await store.decrementStock', 1),
        description: 'reserveOrderInventory decrements stock per SKU sequentially with no rollback/compensation if a later SKU throws Insufficient stock',
      },
    ],
  };
}
