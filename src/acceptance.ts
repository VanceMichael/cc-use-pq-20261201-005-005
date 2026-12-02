import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});
    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    checks.push({name: 'restart', observed: 'Closed case, recall and the original command receipt survived reopening'});

    // ---- Problem 005: mislabeled-tag review and correction over HTTP ----
    now = '2026-10-05T08:00:00.000Z';
    await command('stock', 'registerAsset', {
      id: 'swap-a', serial: 'SW-1', kind: 'walker', widthMm: 500, loadKg: 180, features: ['brake'],
    });
    await command('stock', 'inspect', {assetId: 'swap-a', assetVersion: 1, passed: true, note: 'A checked'});
    await command('stock', 'registerAsset', {
      id: 'swap-b', serial: 'SW-2', kind: 'walker', widthMm: 560, loadKg: 180, features: ['brake'],
    });
    await command('stock', 'inspect', {assetId: 'swap-b', assetVersion: 1, passed: true, note: 'B checked'});
    await command('assessor', 'addSlot', {
      id: 'swap-s1', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-05T13:00:00.000Z', endsAt: '2026-10-05T13:30:00.000Z',
    });
    await command('assessor', 'addSlot', {
      id: 'swap-s2', specialist: 'assessor', kinds: ['walker'],
      startsAt: '2026-10-05T14:00:00.000Z', endsAt: '2026-10-05T14:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'swap-c1',
      applicant: {reference: 'swap-family-1', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'walker', priority: 'urgent', targetAt: '2026-10-05T18:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'swap-c1', caseVersion: 1, evidence: 'P1 measured',
      profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 520, loadKg: 100, requiredFeatures: ['brake']},
    });
    await command('intake', 'openCase', {
      id: 'swap-c2',
      applicant: {reference: 'swap-family-2', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-05T18:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'swap-c2', caseVersion: 1, evidence: 'P2 measured',
      profile: {kind: 'walker', minWidthMm: 540, maxWidthMm: 600, loadKg: 100, requiredFeatures: ['brake']},
    });
    await command('intake', 'reserve', {
      caseId: 'swap-c1', caseVersion: 2, assetId: 'swap-a', assetVersion: 2,
      slotId: 'swap-s1', slotVersion: 1,
    });
    await command('intake', 'reserve', {
      caseId: 'swap-c2', caseVersion: 2, assetId: 'swap-b', assetVersion: 2,
      slotId: 'swap-s2', slotVersion: 1,
    });
    now = '2026-10-05T13:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'swap-c1', caseVersion: 3, satisfactory: true, evidence: 'C1 fitting accepted',
    });
    now = '2026-10-05T13:05:00.000Z';
    await command('dispatch', 'handover', {
      caseId: 'swap-c1', caseVersion: 4, serial: 'SW-1', receipt: 'SW-H1', dueAt: '2026-10-20T12:00:00.000Z',
    });
    now = '2026-10-05T14:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'swap-c2', caseVersion: 3, satisfactory: true, evidence: 'C2 fitting accepted',
    });
    now = '2026-10-05T14:05:00.000Z';
    await command('dispatch', 'handover', {
      caseId: 'swap-c2', caseVersion: 4, serial: 'SW-2', receipt: 'SW-H2', dueAt: '2026-10-20T12:00:00.000Z',
    });

    now = '2026-10-06T08:00:00.000Z';
    await command('stock', 'registerLabelReview', {
      id: 'swap-rv',
      sides: [
        {receipt: 'SW-H1', readSerial: 'SW-2', marks: ['frame-engraved-F1', 'qr-Q1']},
        {receipt: 'SW-H2', readSerial: 'SW-1', marks: ['frame-engraved-F2', 'qr-Q2']},
      ],
      note: 'Counter re-check found the two labels exchanged',
    });
    await command('dispatch', 'issuePendingReturn', {
      reviewId: 'swap-rv', reviewVersion: 1, voucherId: 'SW-PV1', handoverReceipt: 'SW-H1',
      serial: 'SW-2', condition: 'clear', marks: ['frame-engraved-F2', 'qr-Q2'],
    });
    const reviewDetail = await get<{review: {status: string}; pendingReceipts: unknown[]}>('supervisor', '/label-reviews/swap-rv');
    assert.equal(reviewDetail.review.status, 'open');
    assert.equal(reviewDetail.pendingReceipts.length, 1);

    await command('supervisor', 'confirmLabelReview', {
      reviewId: 'swap-rv', reviewVersion: 1,
      mappings: [
        {receipt: 'SW-H1', assetId: 'swap-b', evidence: ['frame mark F2 matches swap-b']},
        {receipt: 'SW-H2', assetId: 'swap-a', evidence: ['frame mark F1 matches swap-a']},
      ],
      note: 'Both physical objects confirmed against the two issuances',
    });
    const h1 = await get<{printedSerial: string; labelReview?: {confirmedAssetId?: string; confirmed: boolean}}>(
      'dispatch', '/custody/receipts/SW-H1',
    );
    assert.equal(h1.printedSerial, 'SW-1');
    assert.equal(h1.labelReview?.confirmed, true);
    assert.equal(h1.labelReview?.confirmedAssetId, 'swap-b');
    const c1After = await get<{status: string; hold?: {assetId: string}; returnReceipt?: {receipt: string}}>(
      'intake', '/cases/swap-c1',
    );
    assert.equal(c1After.status, 'returning');
    assert.equal(c1After.hold?.assetId, 'swap-b');
    assert.equal(c1After.returnReceipt?.receipt, 'SW-PV1');
    const duplicate = await command('supervisor', 'confirmLabelReview', {
      reviewId: 'swap-rv', reviewVersion: 2,
      mappings: [
        {receipt: 'SW-H1', assetId: 'swap-b', evidence: ['again']},
        {receipt: 'SW-H2', assetId: 'swap-a', evidence: ['again']},
      ],
    }, 409);
    assert.equal(duplicate.error, 'label_review_confirmed');
    checks.push({name: 'label-swap', observed: 'Registered the swapped-label pair, issued a pending voucher, confirmed the crossed correspondence once, and kept the original slip number queryable'});

    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  await accept();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
