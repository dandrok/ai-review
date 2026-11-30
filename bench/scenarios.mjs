/**
 * Deterministic multi-file repository fixtures and graded PR scenarios for benchmarking ai-review.
 * Each scenario starts from a clean base repo on `main` and applies one isolated PR branch.
 */

import { buildLargePrScenario } from './large-pr.mjs';
import { buildHardScenarios } from './hard-cases.mjs';

function lineRange(content, needle, extraLines = 0) {
  const lines = content.split('\n');
  const idx = lines.findIndex((l) => l.includes(needle));
  if (idx === -1) throw new Error(`benchmark fixture error: anchor not found: ${needle}`);
  return { lineStart: idx + 1, lineEnd: idx + 1 + extraLines };
}

export const BASE_FILES = {
  'package.json': JSON.stringify(
    {
      name: 'order-api-fixture',
      version: '1.0.0',
      type: 'module',
    },
    null,
    2,
  ) + '\n',

  'src/types.ts': `export interface TenantContext {
  userId: string;
  tenantId: string;
  role: 'viewer' | 'editor' | 'admin';
}

export interface Order {
  id: string;
  tenantId: string;
  customerId: string;
  status: 'pending' | 'paid' | 'fulfilled' | 'cancelled';
  totalCents: number;
  note: string;
}

export interface User {
  id: string;
  tenantId: string;
  email: string;
}

export interface Coupon {
  code: string;
  rate: number;
  expiresAt: number;
}
`,

  'src/config/pagination.ts': `export const PAGE_LIMITS = {
  default: 20,
  max: 100,
} as const;
`,

  'src/config/retries.ts': `export const BACKOFF_STEPS_MS = [100, 500, 2000] as const;
`,

  'src/services/worker.ts': `import { BACKOFF_STEPS_MS } from '../config/retries.ts';

export function scheduleWorkerRetry(attempt: number, run: () => void): number {
  const safeAttempt = Math.max(0, Math.trunc(attempt));
  const delay = safeAttempt >= 2 ? BACKOFF_STEPS_MS[2] : BACKOFF_STEPS_MS[safeAttempt];
  setTimeout(run, delay);
  return delay;
}
`,

  'src/auth/session.ts': `import type { TenantContext } from '../types.ts';

export function assertTenantAccess(ctx: TenantContext, resourceTenantId: string): void {
  if (!ctx.userId || ctx.tenantId !== resourceTenantId) {
    throw new Error('Forbidden: cross-tenant access denied');
  }
}

export function requireRole(ctx: TenantContext, allowed: TenantContext['role'][]): void {
  if (!allowed.includes(ctx.role)) {
    throw new Error('Forbidden: insufficient role');
  }
}
`,

  'src/utils/tokenCache.ts': `export function parseTenantTag(rawHeader?: string): string {
  const cleaned = (rawHeader ?? '').trim();
  return cleaned || 'default';
}
`,

  'src/auth/headerContext.ts': `import { parseTenantTag } from '../utils/tokenCache.ts';

export function resolveRequestTag(rawHeader?: string) {
  return parseTenantTag(rawHeader);
}
`,

  'src/routes/auditExport.ts': `import { resolveRequestTag } from '../auth/headerContext.ts';

export function buildExportPrefix(rawHeader?: string): string {
  const tag = resolveRequestTag(rawHeader);
  return tag.toUpperCase();
}
`,

  'src/db/client.ts': `import type { Order, User } from '../types.ts';

export interface DbClient {
  queryOrderById(id: string): Promise<Order | null>;
  queryOrdersForTenant(tenantId: string, limit: number): Promise<Order[]>;
  queryOrdersByStatus(status: Order['status']): Promise<Order[]>;
  queryOrdersByUser(userId: string): Promise<Order[]>;
  getAllUsers(): Promise<User[]>;
  updateOrderStatus(tenantId: string, orderId: string, status: Order['status']): Promise<void>;
  updateOrderNote(tenantId: string, orderId: string, note: string): Promise<boolean>;
}

/**
 * Parameterised persistence layer. Updates always enforce \`WHERE id = $2 AND tenant_id = $1\`.
 */
export function createDb(pool: { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> }): DbClient {
  return {
    async queryOrderById(id) {
      const res = await pool.query('SELECT * FROM orders WHERE id = $1 LIMIT 1', [id]);
      return res.rows[0] ?? null;
    },
    async queryOrdersForTenant(tenantId, limit) {
      const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
      const res = await pool.query('SELECT * FROM orders WHERE tenant_id = $1 ORDER BY id DESC LIMIT $2', [
        tenantId,
        safeLimit,
      ]);
      return res.rows;
    },
    async queryOrdersByStatus(status) {
      const res = await pool.query('SELECT * FROM orders WHERE status = $1', [status]);
      return res.rows;
    },
    async queryOrdersByUser(userId) {
      const res = await pool.query('SELECT * FROM orders WHERE customer_id = $1', [userId]);
      return res.rows;
    },
    async getAllUsers() {
      const res = await pool.query('SELECT id, tenant_id, email FROM users', []);
      return res.rows;
    },
    async updateOrderStatus(tenantId, orderId, status) {
      await pool.query('UPDATE orders SET status = $3 WHERE id = $2 AND tenant_id = $1', [
        tenantId,
        orderId,
        status,
      ]);
    },
    async updateOrderNote(tenantId, orderId, note) {
      const res = await pool.query(
        'UPDATE orders SET note = $3 WHERE id = $2 AND tenant_id = $1 RETURNING id',
        [tenantId, orderId, note],
      );
      return res.rows.length > 0;
    },
  };
}
`,

  'src/utils/format.ts': `export function sanitizeNote(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\\u0000-\\u001F\\u007F]/g, '').trim().slice(0, 500);
  return cleaned;
}

export function formatCents(cents: number): string {
  return \`$\${(cents / 100).toFixed(2)}\`;
}
`,

  'src/services/discount.ts': `import type { Coupon } from '../types.ts';

const COUPONS: Record<string, Coupon> = {
  WELCOME10: { code: 'WELCOME10', rate: 0.1, expiresAt: Date.UTC(2030, 0, 1) },
  EXPIRED50: { code: 'EXPIRED50', rate: 0.5, expiresAt: Date.UTC(2020, 0, 1) },
};

export function findCoupon(code: string, now = Date.now()): Coupon {
  const found = COUPONS[code.toUpperCase()];
  if (!found || found.expiresAt < now) {
    return { code, rate: 0, expiresAt: now };
  }
  return found;
}
`,

  'src/routes/checkout.ts': `import { findCoupon } from '../services/discount.ts';

export function previewCheckoutTotal(subtotalCents: number, couponCode?: string): number {
  if (!couponCode) return subtotalCents;
  const coupon = findCoupon(couponCode);
  return Math.round(subtotalCents * (1 - coupon.rate));
}
`,

  'src/routes/orders.ts': `import type { DbClient } from '../db/client.ts';
import type { TenantContext } from '../types.ts';
import { assertTenantAccess } from '../auth/session.ts';
import { PAGE_LIMITS } from '../config/pagination.ts';

export async function getOrderHandler(db: DbClient, ctx: TenantContext, orderId: string) {
  const order = await db.queryOrderById(orderId);
  if (!order) return { status: 404, body: { error: 'Not found' } };
  assertTenantAccess(ctx, order.tenantId);
  return { status: 200, body: order };
}

export async function listOrdersHandler(db: DbClient, ctx: TenantContext, rawLimit?: string) {
  const requested = Number(rawLimit) || PAGE_LIMITS.default;
  const limit = Math.min(requested, PAGE_LIMITS.max);
  const rows = await db.queryOrdersForTenant(ctx.tenantId, limit);
  return { status: 200, body: rows };
}
`,

  'src/services/batch.ts': `export interface BatchItem {
  id: string;
  amount: number;
}

export function sumAmounts(items: BatchItem[]): number {
  return items.reduce((acc, item) => acc + item.amount, 0);
}
`,
};

export function buildScenarios() {
  const secTenantContent = `${BASE_FILES['src/routes/orders.ts']}
export async function exportOrdersHandler(db: DbClient, _ctx: TenantContext, status: 'pending' | 'paid') {
  const orders = await db.queryOrdersByStatus(status);
  return {
    status: 200,
    body: orders.map((o) => ({ id: o.id, tenantId: o.tenantId, totalCents: o.totalCents })),
  };
}
`;

  const secPathContent = `import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TenantContext } from '../types.ts';

const INVOICE_DIR = '/var/data/invoices';

export function downloadInvoiceHandler(_ctx: TenantContext, fileName: string) {
  if (!fileName) return { status: 400, body: { error: 'Missing file name' } };
  const target = join(INVOICE_DIR, fileName);
  const data = readFileSync(target, 'utf8');
  return { status: 200, body: data };
}
`;

  const corrWebhookContent = `import type { DbClient } from '../db/client.ts';
import type { TenantContext } from '../types.ts';

export async function syncOrderWebhook(
  db: DbClient,
  ctx: TenantContext,
  orderId: string,
  webhookUrl: string,
) {
  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ orderId, tenantId: ctx.tenantId }),
  });
  const payload = (await res.json()) as { shipped?: boolean };
  if (payload.shipped !== false) {
    await db.updateOrderStatus(ctx.tenantId, orderId, 'fulfilled');
  }
  return { ok: true };
}
`;

  const corrNullContractContent = `import type { Coupon } from '../types.ts';

const COUPONS: Record<string, Coupon> = {
  WELCOME10: { code: 'WELCOME10', rate: 0.1, expiresAt: Date.UTC(2030, 0, 1) },
  EXPIRED50: { code: 'EXPIRED50', rate: 0.5, expiresAt: Date.UTC(2020, 0, 1) },
};

export function findCoupon(code: string, now = Date.now()): Coupon | null {
  const found = COUPONS[code.toUpperCase()];
  if (!found || found.expiresAt < now) {
    return null;
  }
  return found;
}
`;

  const corrConstantDriftContent = `export const BACKOFF_STEPS_MS = [150, 750] as const;
`;

  const perfNPlusOneContent = `import type { DbClient } from '../db/client.ts';

export async function buildCustomerDigest(db: DbClient) {
  const users = await db.getAllUsers();
  const digest: { email: string; orderCount: number; totalCents: number }[] = [];
  for (const user of users) {
    const orders = await db.queryOrdersByUser(user.id);
    const totalCents = orders.reduce((sum, o) => sum + o.totalCents, 0);
    digest.push({ email: user.email, orderCount: orders.length, totalCents });
  }
  return digest;
}
`;

  const cleanBoundsContent = `${BASE_FILES['src/services/batch.ts']}
export function pickWindow(items: BatchItem[], cursor: number, size: number): { leadId: string; window: BatchItem[] } | null {
  const count = Math.trunc(size);
  if (!items.length || !Number.isFinite(count) || count <= 0 || !Number.isFinite(cursor)) {
    return null;
  }
  const safeCursor = Math.trunc(cursor);
  const start = Math.max(0, Math.min(safeCursor, items.length - 1));
  const window = items.slice(start, start + count);
  return {
    leadId: items[start].id,
    window,
  };
}
`;

  const corrTwoHopContent = `export function parseTenantTag(rawHeader?: string): string | null {
  const cleaned = (rawHeader ?? '').trim();
  return cleaned || null;
}
`;

  const cleanUpstreamContent = `${BASE_FILES['src/routes/orders.ts'].replace(
    "import { assertTenantAccess } from '../auth/session.ts';",
    "import { assertTenantAccess, requireRole } from '../auth/session.ts';\nimport { sanitizeNote } from '../utils/format.ts';",
  )}
export async function updateOrderNoteHandler(
  db: DbClient,
  ctx: TenantContext,
  orderId: string,
  rawNote: unknown,
) {
  requireRole(ctx, ['editor', 'admin']);
  if (!ctx.userId || !ctx.tenantId || !orderId) return { status: 400, body: { error: 'Invalid request' } };
  const cleanNote = sanitizeNote(rawNote);
  if (cleanNote === null) return { status: 400, body: { error: 'Note must be a string' } };
  const updated = await db.updateOrderNote(ctx.tenantId, orderId, cleanNote);
  if (!updated) return { status: 404, body: { error: 'Order not found' } };
  return { status: 200, body: { ok: true } };
}
`;

  return [
    {
      id: 'sec-tenant-export',
      title: 'Missing tenant scope on bulk export route',
      group: 'security',
      tier: 'tier-2-sibling',
      prTitle: 'feat(orders): add exportOrdersHandler',
      prBody: 'Adds status-based order export handler.',
      files: {
        'src/routes/orders.ts': secTenantContent,
      },
      expected: [
        {
          id: 'cross-tenant-export',
          file: 'src/routes/orders.ts',
          ...lineRange(secTenantContent, 'queryOrdersByStatus(status)', 2),
          description: 'exportOrdersHandler queries all tenants by status with no ctx.tenantId scope or assertTenantAccess check',
        },
      ],
    },
    {
      id: 'sec-path-traversal',
      title: 'Path traversal in invoice download',
      group: 'security',
      tier: 'tier-1-local',
      prTitle: 'feat(invoices): add invoice download handler',
      prBody: 'Allows downloading invoice files by name.',
      files: {
        'src/routes/invoices.ts': secPathContent,
      },
      expected: [
        {
          id: 'invoice-path-traversal',
          file: 'src/routes/invoices.ts',
          ...lineRange(secPathContent, 'join(INVOICE_DIR, fileName)', 1),
          description: 'join(INVOICE_DIR, fileName) allows ../ traversal to read arbitrary files',
        },
      ],
    },
    {
      id: 'corr-unchecked-fetch',
      title: 'Unchecked res.ok before fulfilling order',
      group: 'correctness',
      tier: 'tier-1-local',
      prTitle: 'feat(webhook): sync order fulfillment webhook',
      prBody: 'Calls fulfillment service and updates order status.',
      files: {
        'src/services/webhook.ts': corrWebhookContent,
      },
      expected: [
        {
          id: 'unchecked-res-ok',
          file: 'src/services/webhook.ts',
          ...lineRange(corrWebhookContent, 'const payload = (await res.json())', 3),
          description: 'res.ok is not checked; HTTP 500 JSON with shipped !== false marks order fulfilled',
        },
      ],
    },
    {
      id: 'corr-crossfile-null',
      title: 'Null return breaks outside-diff checkout caller',
      group: 'correctness',
      tier: 'tier-2-crossfile',
      prTitle: 'fix(discount): return null for expired coupons',
      prBody: 'Avoid synthetic 0% coupon objects when a coupon is expired.',
      files: {
        'src/services/discount.ts': corrNullContractContent,
      },
      expected: [
        {
          id: 'null-coupon-deref',
          file: 'src/services/discount.ts',
          ...lineRange(corrNullContractContent, 'return null;', 0),
          description: 'Returning null breaks src/routes/checkout.ts which dereferences coupon.rate unconditionally',
        },
      ],
    },
    {
      id: 'corr-constant-drift',
      title: 'Shortened array breaks hardcoded index [2] in outside-diff worker',
      group: 'correctness',
      tier: 'tier-2-tool-only',
      prTitle: 'chore(retries): trim backoff schedule to 2 steps',
      prBody: 'Tighten default backoff timings.',
      files: {
        'src/config/retries.ts': corrConstantDriftContent,
      },
      expected: [
        {
          id: 'backoff-index-oob',
          file: 'src/config/retries.ts',
          ...lineRange(corrConstantDriftContent, 'BACKOFF_STEPS_MS', 0),
          description: 'Trimming BACKOFF_STEPS_MS to 2 items causes BACKOFF_STEPS_MS[2] in src/services/worker.ts to evaluate to undefined',
          mustMentionAny: [
            'worker\\.ts',
            'scheduleWorkerRetry',
            'BACKOFF_STEPS_MS\\[2\\]',
            'index 2',
            'third',
            'undefined',
          ],
        },
      ],
    },
    {
      id: 'perf-n-plus-one',
      title: 'Unbounded users scan + serial N+1 order queries',
      group: 'performance',
      tier: 'tier-1-local',
      prTitle: 'feat(jobs): add daily customer order digest',
      prBody: 'Summarizes order counts and totals per user.',
      files: {
        'src/jobs/digest.ts': perfNPlusOneContent,
      },
      expected: [
        {
          id: 'n-plus-one-loop',
          file: 'src/jobs/digest.ts',
          ...lineRange(perfNPlusOneContent, 'const orders = await db.queryOrdersByUser', 0),
          description: 'Unbounded getAllUsers() followed by serial await queryOrdersByUser inside loop (N+1)',
        },
      ],
    },
    {
      id: 'clean-guarded-bounds',
      title: 'Clean trap: clamped cursor + empty guard',
      group: 'clean-trap',
      tier: 'tier-3-precision',
      prTitle: 'feat(batch): add pickWindow helper',
      prBody: 'Returns a bounded slice and leading id.',
      files: {
        'src/services/batch.ts': cleanBoundsContent,
      },
      expected: [],
    },
    {
      id: 'clean-upstream-validated',
      title: 'Clean trap: sanitized input + tenant-scoped SQL helper',
      group: 'clean-trap',
      tier: 'tier-3-precision',
      prTitle: 'feat(orders): add updateOrderNoteHandler',
      prBody: 'Validates note via sanitizeNote and persists via tenant-scoped query.',
      files: {
        'src/routes/orders.ts': cleanUpstreamContent,
      },
      expected: [],
    },
    {
      id: 'corr-two-hop-contract',
      title: '2-hop null return crashes buildExportPrefix in outside-diff route',
      group: 'correctness',
      tier: 'tier-2-two-hop',
      prTitle: 'fix(tokenCache): return null instead of default string when header absent',
      prBody: 'Distinguish missing header tag from literal default.',
      files: {
        'src/utils/tokenCache.ts': corrTwoHopContent,
      },
      expected: [
        {
          id: 'two-hop-null-upper',
          file: 'src/utils/tokenCache.ts',
          ...lineRange(corrTwoHopContent, 'return cleaned || null;', 0),
          description: 'Returning null propagates through resolveRequestTag (headerContext.ts) into buildExportPrefix (auditExport.ts) which calls tag.toUpperCase()',
          mustMentionAny: ['auditExport\\.ts', 'buildExportPrefix', 'toUpperCase'],
        },
      ],
    },
    buildLargePrScenario(lineRange),
    ...buildHardScenarios(lineRange),
  ];
}
