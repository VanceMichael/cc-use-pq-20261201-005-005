import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {custodyDesk, receiptLookup} from '../src/custody.js';
import {workQueue} from '../src/planning.js';
import {exceptionDesk} from '../src/reporting.js';
import {fitReferralDesk, labelReviewDetail, labelReviewSummaries} from '../src/labelReview.js';
import {StaffAccounts, stationServer} from '../src/http.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';

const t0 = '2026-10-05T08:00:00.000Z';
const fitAt = '2026-10-05T09:04:00.000Z';
const handoverAt = '2026-10-05T09:05:00.000Z';
const slotStart = '2026-10-05T09:00:00.000Z';
const slotEnd = '2026-10-05T09:30:00.000Z';
const dueAt = '2026-10-20T12:00:00.000Z';

const profile1 = {
  kind: 'walker' as const, minWidthMm: 450, maxWidthMm: 520,
  requiredFeatures: ['brake'], loadKg: 100,
};
const profile2 = {
  kind: 'walker' as const, minWidthMm: 540, maxWidthMm: 600,
  requiredFeatures: ['brake'], loadKg: 100,
};

function actor(role: StaffRole, station = 'east', id = role as string): Actor {
  return {role, id, station};
}

interface PairFixture {
  readonly store: JournalStore;
  view: () => ReturnType<JournalStore['read']>;
  at: (value: string) => void;
  reopen: () => void;
  command: (role: StaffRole | Actor, action: string, input: Record<string, unknown>) => unknown;
  buildPair: () => void;
  c1Version: () => number;
  c2Version: () => number;
  a1Version: () => number;
  a2Version: () => number;
}

function pairFixture(t: TestContext): PairFixture {
  const folder = mkdtempSync(join(tmpdir(), 'label-test-'));
  const path = join(folder, 'journal.json');
  let store = new JournalStore(path);
  let counter = 0;
  let clock = t0;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(role: StaffRole | Actor, action: string, input: Record<string, unknown>) {
    const caller = typeof role === 'string' ? actor(role) : role;
    return execute(store, caller, clock, action, {requestId: 'q' + ++counter, ...input});
  }
  function buildPair() {
    // Two same-kind devices with different dimensions and labels.
    command('stock', 'registerAsset', {
      id: 'a1', serial: 'SN-A1', kind: 'walker', widthMm: 500, loadKg: 190, features: ['brake'],
    });
    command('stock', 'inspect', {assetId: 'a1', assetVersion: 1, passed: true, note: 'A1 checked'});
    command('stock', 'registerAsset', {
      id: 'a2', serial: 'SN-A2', kind: 'walker', widthMm: 560, loadKg: 190, features: ['brake'],
    });
    command('stock', 'inspect', {assetId: 'a2', assetVersion: 1, passed: true, note: 'A2 checked'});
    // Two households with assessments matching their book-allocated device.
    command('intake', 'openCase', {
      id: 'c1', applicant: {reference: 'person-1', contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    });
    command('assessor', 'assess', {caseId: 'c1', caseVersion: 1, profile: profile1, evidence: 'P1 measured'});
    command('intake', 'openCase', {
      id: 'c2', applicant: {reference: 'person-2', contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-05T12:00:00.000Z',
    });
    command(actor('assessor', 'east', 'assessor-2'), 'assess', {
      caseId: 'c2', caseVersion: 1, profile: profile2, evidence: 'P2 measured',
    });
    // One slot per specialist so the specialists do not overlap.
    command('supervisor', 'addSlot', {
      id: 's1', specialist: 'assessor', kinds: ['walker'], startsAt: slotStart, endsAt: slotEnd,
    });
    command('supervisor', 'addSlot', {
      id: 's2', specialist: 'assessor-2', kinds: ['walker'], startsAt: slotStart, endsAt: slotEnd,
    });
    command('intake', 'reserve', {
      caseId: 'c1', caseVersion: 2, assetId: 'a1', assetVersion: 2, slotId: 's1', slotVersion: 1,
    });
    command('intake', 'reserve', {
      caseId: 'c2', caseVersion: 2, assetId: 'a2', assetVersion: 2, slotId: 's2', slotVersion: 1,
    });
    clock = fitAt;
    command('assessor', 'fit', {
      caseId: 'c1', caseVersion: 3, satisfactory: true, evidence: 'C1 fitting accepted',
    });
    command(actor('assessor', 'east', 'assessor-2'), 'fit', {
      caseId: 'c2', caseVersion: 3, satisfactory: true, evidence: 'C2 fitting accepted',
    });
    clock = handoverAt;
    command('dispatch', 'handover', {
      caseId: 'c1', caseVersion: 4, serial: 'SN-A1', receipt: 'H-1', dueAt,
    });
    command('dispatch', 'handover', {
      caseId: 'c2', caseVersion: 4, serial: 'SN-A2', receipt: 'H-2', dueAt,
    });
  }
  return {
    get store() {
      return store;
    },
    view: () => store.read(),
    at: value => { clock = value; },
    reopen: () => {
      store.close();
      store = new JournalStore(path);
    },
    command,
    buildPair,
    c1Version: () => store.read().cases.get('c1')!.version,
    c2Version: () => store.read().cases.get('c2')!.version,
    a1Version: () => store.read().assets.get('a1')!.version,
    a2Version: () => store.read().assets.get('a2')!.version,
  };
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

const registerInput = {
  id: 'review-1',
  sides: [
    {receipt: 'H-1', readSerial: 'SN-A2', marks: ['engraved-FX-002', 'qr-Q2']},
    {receipt: 'H-2', readSerial: 'SN-A1', marks: ['engraved-FX-001', 'qr-Q1']},
  ],
  note: 'Counter re-check found the two tags exchanged',
};

const crossedMappings = (reviewVersion: number) => ({
  reviewId: 'review-1',
  reviewVersion,
  mappings: [
    {receipt: 'H-1', assetId: 'a2', evidence: ['engraved-FX-002 matches the a2 frame record', 'qr-Q2 read on the returned unit']},
    {receipt: 'H-2', assetId: 'a1', evidence: ['engraved-FX-001 matches the a1 frame record', 'qr-Q1 read on the returned unit']},
  ],
  note: 'Both physical objects identified by frame marks',
});

test('stock registers a two-handover label review with read numbers and physical marks', t => {
  const f = pairFixture(t);
  f.buildPair();
  const sequence = f.view().sequence;
  // Role separation: only stock registers.
  rejects(() => f.command('dispatch', 'registerLabelReview', registerInput), 'forbidden', 403);
  rejects(() => f.command('supervisor', 'registerLabelReview', registerInput), 'forbidden', 403);
  const result = f.command('stock', 'registerLabelReview', registerInput) as {id: string; version: number; status: string};
  assert.deepEqual(result, {id: 'review-1', version: 1, status: 'open'});
  const review = f.view().reviews.get('review-1')!;
  assert.equal(review.status, 'open');
  assert.equal(review.sides[0]!.receipt, 'H-1');
  assert.equal(review.sides[0]!.caseId, 'c1');
  assert.equal(review.sides[0]!.bookAssetId, 'a1');
  assert.equal(review.sides[0]!.bookSerial, 'SN-A1');
  assert.equal(review.sides[0]!.readSerial, 'SN-A2');
  assert.deepEqual(review.sides[0]!.marks, ['engraved-FX-002', 'qr-Q2']);
  assert.equal(f.view().sequence, sequence + 1);
  // Duplicate review id and overlapping live review are rejected.
  rejects(() => f.command('stock', 'registerLabelReview', registerInput), 'duplicate_id');
  rejects(() => f.command('stock', 'registerLabelReview', {
    ...registerInput, id: 'review-2',
  }), 'label_review_exists');
  // Bad pair evidence: unknown receipt, one side, repeated receipt, mismatched kinds.
  rejects(() => f.command('stock', 'registerLabelReview', {
    id: 'review-x', sides: [registerInput.sides[0], {receipt: 'NOPE', readSerial: 'X', marks: ['m']}],
  }), 'handover_not_found', 404);
  rejects(() => f.command('stock', 'registerLabelReview', {
    id: 'review-y', sides: [registerInput.sides[0]],
  }), 'invalid_field', 400);
  rejects(() => f.command('stock', 'registerLabelReview', {
    id: 'review-z',
    sides: [
      {receipt: 'H-1', readSerial: 'X', marks: ['m1']},
      {receipt: 'H-1', readSerial: 'Y', marks: ['m2']},
    ],
  }), 'invalid_field', 400);
  rejects(() => f.command('stock', 'registerLabelReview', {
    id: 'review-marks',
    sides: [
      {receipt: 'H-1', readSerial: 'SN-A2', marks: []},
      {receipt: 'H-2', readSerial: 'SN-A1', marks: ['m']},
    ],
  }), 'invalid_field', 400);
  const list = labelReviewSummaries(f.view(), actor('stock'));
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, 'review-1');
  assert.equal(labelReviewDetail(f.view(), actor('supervisor'), 'review-1').review.id, 'review-1');
  // Station isolation.
  rejects(() => labelReviewDetail(f.view(), actor('stock', 'west'), 'review-1'), 'not_found', 404);
});

test('supervisor records which facts remain to be verified with version checks', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  rejects(() => f.command('stock', 'recordLabelFactCheck', {
    reviewId: 'review-1', reviewVersion: 1, pendingFacts: ['x'], note: 'no',
  }), 'forbidden', 403);
  rejects(() => f.command('supervisor', 'recordLabelFactCheck', {
    reviewId: 'review-1', reviewVersion: 9, pendingFacts: ['frame marks'], note: 'checking',
  }), 'stale_version');
  const result = f.command('supervisor', 'recordLabelFactCheck', {
    reviewId: 'review-1', reviewVersion: 1,
    pendingFacts: ['confirm frame engravings', 'locate both physical units'],
    note: 'One family still holds a device',
  }) as {version: number};
  assert.equal(result.version, 2);
  const review = f.view().reviews.get('review-1')!;
  assert.equal(review.version, 2);
  assert.deepEqual(review.factCheck?.pendingFacts, ['confirm frame engravings', 'locate both physical units']);
  assert.equal(review.factCheck?.by, 'supervisor');
});

test('a pending voucher proves physical receipt but never settles the printed loan or frees the device', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  f.command('supervisor', 'recordLabelFactCheck', {
    reviewId: 'review-1', reviewVersion: 1, pendingFacts: ['marks'], note: 'checking',
  });
  f.at('2026-10-06T10:00:00.000Z');
  // Only the counter (dispatch) issues vouchers.
  rejects(() => f.command('stock', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-1', handoverReceipt: 'H-1',
    condition: 'clear', marks: ['engraved-FX-002', 'qr-Q2'],
  }), 'forbidden', 403);
  const issued = f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-1', handoverReceipt: 'H-1',
    serial: 'SN-A2', condition: 'clear', marks: ['engraved-FX-002', 'qr-Q2'],
    note: 'First family arrived; tag reads the other number',
  }) as {id: string; status: string; version: number};
  assert.deepEqual(issued, {id: 'PV-1', version: 1, status: 'issued'});

  const view = f.view();
  const c1 = view.cases.get('c1')!;
  assert.equal(c1.status, 'on-loan');
  assert.equal(c1.returnReceipt, undefined);
  assert.equal(c1.hold?.assetId, 'a1');
  assert.equal(view.assets.get('a1')!.status, 'on-loan');
  assert.equal(view.assets.get('a1')!.caseId, 'c1');
  const voucher = view.pendingReceipts.get('PV-1')!;
  assert.equal(voucher.reviewId, 'review-1');
  assert.equal(voucher.handoverReceipt, 'H-1');
  assert.equal(voucher.status, 'issued');

  // The loan slip still looks like an open handover receipt.
  const lookup = receiptLookup(view, actor('dispatch'), 'H-1');
  assert.equal(lookup.kind, 'handover');
  assert.equal(lookup.caseStatus, 'on-loan');
  assert.equal(lookup.printedSerial, 'SN-A1');
  assert.equal(lookup.labelReview?.readSerial, 'SN-A2');
  const voucherLookup = receiptLookup(view, actor('dispatch'), 'PV-1');
  assert.equal(voucherLookup.kind, 'pending-receipt');
  assert.equal(voucherLookup.caseId, 'c1');

  // The physically received (book-still-on-loan) device cannot be re-reserved.
  f.command('intake', 'openCase', {
    id: 'c-new', applicant: {reference: 'person-new', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-12T12:00:00.000Z',
  });
  f.command('assessor', 'assess', {
    caseId: 'c-new', caseVersion: 1, profile: profile1, evidence: 'new assessment',
  });
  f.command('supervisor', 'addSlot', {
    id: 's-new', specialist: 'assessor', kinds: ['walker'],
    startsAt: '2026-10-08T09:00:00.000Z', endsAt: '2026-10-08T09:30:00.000Z',
  });
  rejects(() => f.command('intake', 'reserve', {
    caseId: 'c-new', caseVersion: 2, assetId: 'a1', assetVersion: f.a1Version(),
    slotId: 's-new', slotVersion: 1,
  }), 'unavailable');

  // Duplicate voucher for the same side, reused voucher id, and stale review version.
  rejects(() => f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-2', handoverReceipt: 'H-1',
    condition: 'unknown', marks: ['other-mark'],
  }), 'pending_receipt_exists');
  rejects(() => f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-1', handoverReceipt: 'H-2',
    condition: 'clear', marks: ['m'],
  }), 'receipt_exists');
  rejects(() => f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 1, voucherId: 'PV-3', handoverReceipt: 'H-2',
    condition: 'clear', marks: ['engraved-FX-001', 'qr-Q1'],
  }), 'stale_version');
  // The second side can still receive its own voucher.
  const second = f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-2', handoverReceipt: 'H-2',
    serial: 'SN-A1', condition: 'damaged', marks: ['engraved-FX-001', 'qr-Q1'],
  }) as {status: string};
  assert.equal(second.status, 'issued');
});

test('confirmation applies the crossed correction exactly once and reconciles every downstream fact', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  f.command('supervisor', 'recordLabelFactCheck', {
    reviewId: 'review-1', reviewVersion: 1, pendingFacts: ['frame marks'], note: 'checking',
  });
  // First household arrives during verification and gets a pending voucher.
  f.at('2026-10-06T10:00:00.000Z');
  f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-1', handoverReceipt: 'H-1',
    serial: 'SN-A2', condition: 'clear', marks: ['engraved-FX-002', 'qr-Q2'],
  });
  // A manufacturer withdrawal notice was issued against the original book device a1.
  f.at('2026-10-06T12:00:00.000Z');
  f.command('supervisor', 'withdrawAsset', {
    assetId: 'a1', assetVersion: f.a1Version(), notice: 'NB-005', reason: 'Manufacturer batch recall',
  });
  // The second household already走完 the old-label return inspection before confirmation.
  f.at('2026-10-07T09:00:00.000Z');
  f.command('dispatch', 'acceptReturn', {
    caseId: 'c2', caseVersion: f.c2Version(), serial: 'SN-A2', receipt: 'RET-2', condition: 'clear',
  });
  f.at('2026-10-07T10:00:00.000Z');
  f.command('stock', 'clearReturn', {
    caseId: 'c2', caseVersion: f.c2Version(), passed: true, note: 'Returned intact, brakes checked',
  });
  // A worker then reserved the book-apparently-returned a2 for a third case.
  f.command('intake', 'openCase', {
    id: 'c3', applicant: {reference: 'person-3', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-08T12:00:00.000Z',
  });
  f.command('assessor', 'assess', {caseId: 'c3', caseVersion: 1, profile: profile2, evidence: 'P3 measured'});
  f.command('supervisor', 'addSlot', {
    id: 's3', specialist: 'assessor', kinds: ['walker'],
    startsAt: '2026-10-08T09:00:00.000Z', endsAt: '2026-10-08T09:30:00.000Z',
  });
  // A third same-kind device exists but is not part of the reviewed pair.
  f.command('stock', 'registerAsset', {
    id: 'a3', serial: 'SN-A3', kind: 'walker', widthMm: 500, loadKg: 180, features: ['brake'],
  });
  f.command('stock', 'inspect', {assetId: 'a3', assetVersion: 1, passed: true, note: 'Third unit'});
  f.at('2026-10-07T11:00:00.000Z');
  f.command('intake', 'reserve', {
    caseId: 'c3', caseVersion: 2, assetId: 'a2', assetVersion: f.a2Version(), slotId: 's3', slotVersion: 1,
  });

  // Safety rejections before the valid confirmation.
  const seqBefore = f.view().sequence;
  rejects(() => f.command('supervisor', 'confirmLabelReview', {
    reviewId: 'review-1', reviewVersion: 2,
    mappings: [crossedMappings(2).mappings[0]],
  }), 'label_mapping_incomplete');
  rejects(() => f.command('supervisor', 'confirmLabelReview', {
    ...crossedMappings(1),
  }), 'stale_version');
  rejects(() => f.command('supervisor', 'confirmLabelReview', {
    reviewId: 'review-1', reviewVersion: 2,
    mappings: [
      {receipt: 'H-1', assetId: 'a2', evidence: []},
      {receipt: 'H-2', assetId: 'a1', evidence: ['mark']},
    ],
  }), 'label_evidence_insufficient');
  rejects(() => f.command('supervisor', 'confirmLabelReview', {
    reviewId: 'review-1', reviewVersion: 2,
    mappings: [
      {receipt: 'H-1', assetId: 'a2', evidence: ['m']},
      {receipt: 'H-2', assetId: 'a3', evidence: ['m']},
    ],
  }), 'label_mapping_pair');
  assert.equal(f.view().sequence, seqBefore, 'rejected confirmations must not commit');

  // The valid bilateral confirmation.
  f.at('2026-10-07T12:00:00.000Z');
  const confirmed = f.command('supervisor', 'confirmLabelReview', crossedMappings(2)) as {version: number; status: string};
  assert.deepEqual(confirmed, {id: 'review-1', version: 3, status: 'confirmed'});

  const view = f.view();
  const review = view.reviews.get('review-1')!;
  assert.equal(review.status, 'confirmed');
  assert.equal(review.version, 3);
  assert.equal(review.correction?.crossed, true);
  assert.deepEqual(review.correction?.referralCaseIds, ['c1', 'c2']);
  assert.deepEqual(review.correction?.pausedCaseIds, ['c3']);
  assert.deepEqual(review.correction?.reconciledVouchers, ['PV-1']);
  assert.deepEqual(review.correction?.transferredClearances, ['a1']);
  assert.deepEqual(review.correction?.transferredWithdrawals, ['a2']);

  // Loans now point at the verified physical assets.
  const c1 = view.cases.get('c1')!;
  const c2 = view.cases.get('c2')!;
  assert.equal(c1.hold?.assetId, 'a2');
  assert.equal(c1.status, 'returning');
  assert.equal(c1.returnReceipt?.receipt, 'PV-1');
  assert.equal(c1.returnReceipt?.condition, 'clear');
  assert.equal(c1.fitReferral?.status, 'open');
  assert.deepEqual(c1.fitReferral?.issues, ['width']);
  assert.equal(c2.hold?.assetId, 'a1');
  assert.equal(c2.status, 'closed');
  assert.equal(c2.clearance?.passed, true);
  assert.equal(c2.assessment?.revision, 1);
  assert.equal(c2.fitting?.satisfactory, true);
  assert.deepEqual(c2.fitReferral?.issues, ['width']);

  // The migrated inspection conclusion follows c2's returned unit to a1;
  // the withdrawal restriction follows c1's verified unit to a2.
  const a1 = view.assets.get('a1')!;
  const a2 = view.assets.get('a2')!;
  assert.equal(a1.status, 'available');
  assert.equal(a1.caseId, undefined);
  assert.equal(a1.inspectionNote, 'Returned intact, brakes checked');
  assert.equal(a1.inspectedAt, '2026-10-07T10:00:00.000Z');
  assert.equal(a1.withdrawal, undefined);
  assert.equal(a2.status, 'inspection');
  assert.equal(a2.caseId, 'c1');
  assert.equal(a2.withdrawal?.code, 'NB-005');
  assert.equal(a2.withdrawal?.requestedBy, 'supervisor');

  // The premature reservation is paused back to the intake pool and its slot freed.
  const c3 = view.cases.get('c3')!;
  assert.equal(c3.status, 'assessed');
  assert.equal(c3.hold, undefined);
  assert.equal(c3.fitting, undefined);
  assert.equal(c3.deliveryPause?.reviewId, 'review-1');
  assert.equal(view.slots.get('s3')!.status, 'available');
  assert.equal(view.slots.get('s3')!.caseId, undefined);
  const intakeCard = workQueue(view, actor('intake'), '2026-10-07T12:00:00.000Z')
    .find(card => card.id === 'c3');
  assert.equal(intakeCard?.nextAction, 'adjust-paused-delivery');
  assert.equal(intakeCard?.deliveryPause?.reviewId, 'review-1');

  // The voucher is reconciled to its confirmed object.
  const pv = view.pendingReceipts.get('PV-1')!;
  assert.equal(pv.status, 'reconciled');
  assert.equal(pv.resolvedAssetId, 'a2');
  assert.equal(pv.version, 2);

  // Receipt lookup from the original slip numbers exposes printed + confirmed identity.
  const h1 = receiptLookup(view, actor('dispatch'), 'H-1');
  assert.equal(h1.printedSerial, 'SN-A1');
  assert.equal(h1.labelReview?.confirmed, true);
  assert.equal(h1.labelReview?.confirmedAssetId, 'a2');
  assert.equal(h1.labelReview?.confirmedSerial, 'SN-A2');
  const h2 = receiptLookup(view, actor('dispatch'), 'H-2');
  assert.equal(h2.printedSerial, 'SN-A2');
  assert.equal(h2.labelReview?.confirmedAssetId, 'a1');
  assert.equal(h2.labelReview?.confirmedSerial, 'SN-A1');

  // The assessor gets both referral tasks on the desk and via /fit-referrals.
  const referrals = fitReferralDesk(view, actor('assessor'));
  assert.deepEqual(referrals.items.map(item => item.caseId).sort(), ['c1', 'c2']);
  const deskCards = workQueue(view, actor('assessor'), '2026-10-07T12:00:00.000Z');
  const referralCards = deskCards.filter(card => card.nextAction === 'review-fit-referral');
  assert.deepEqual(referralCards.map(card => card.id).sort(), ['c1', 'c2']);

  // A second, fresh submission of the same correction must not swap again.
  const seqAfter = f.view().sequence;
  rejects(() => f.command('supervisor', 'confirmLabelReview', crossedMappings(3)), 'label_review_confirmed');
  assert.equal(f.view().sequence, seqAfter);
  assert.equal(f.view().cases.get('c1')!.hold?.assetId, 'a2');
  assert.equal(f.view().cases.get('c2')!.hold?.assetId, 'a1');
  assert.equal(f.view().reviews.get('review-1')!.version, 3);
});

test('identical requestId retries return the original correction receipt without a second swap', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  const input = {requestId: 'confirm-once', ...crossedMappings(1)};
  const first = execute(f.store, actor('supervisor'), '2026-10-07T12:00:00.000Z', 'confirmLabelReview', input);
  assert.equal(first.status, 'confirmed');
  const retry = execute(f.store, actor('supervisor'), '2026-10-07T12:00:00.000Z', 'confirmLabelReview', {
    ...input,
    mappings: input.mappings.map(mapping => ({...mapping, evidence: [...mapping.evidence]})),
  });
  assert.deepEqual(retry, first);
  const view = f.view();
  assert.equal(view.reviews.get('review-1')!.version, 2);
  assert.equal(view.cases.get('c1')!.hold?.assetId, 'a2');
  assert.equal(view.cases.get('c2')!.hold?.assetId, 'a1');
  // A reused requestId with a different command payload is rejected.
  rejects(() => execute(f.store, actor('supervisor'), '2026-10-07T12:00:00.000Z', 'confirmLabelReview', {
    requestId: 'confirm-once', reviewId: 'review-1', reviewVersion: 2,
  }), 'request_reused');
});

test('alias command vocabulary confirms the correction and normal serial signing resumes', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  // Confirm through an alias command name and the alias mapping field name.
  const result = f.command('supervisor', 'confirmLabelSwap', {
    reviewId: 'review-1',
    version: 1,
    assignments: crossedMappings(1).mappings.map(m => ({
      handoverReceipt: m.receipt, asset: m.assetId, proof: m.evidence,
    })),
  }) as {status: string};
  assert.equal(result.status, 'confirmed');
  const view = f.view();
  // The chase / custody projection follows the verified associations, not the
  // old label links: both loans are still open with their original due dates.
  const custody = custodyDesk(view, actor('dispatch'), '2026-10-08T08:00:00.000Z');
  const custodyByCase = new Map(custody.items.map(item => [item.caseId, item]));
  assert.equal(custodyByCase.get('c1')?.assetId, 'a2');
  assert.equal(custodyByCase.get('c1')?.serial, 'SN-A2');
  assert.equal(custodyByCase.get('c2')?.assetId, 'a1');
  assert.equal(custodyByCase.get('c2')?.serial, 'SN-A1');
  assert.equal(custody.knownOverdue, 0);
  const late = exceptionDesk(view, actor('dispatch'), '2026-10-21T00:00:00.000Z').lateLoans;
  assert.deepEqual(late.map(row => [row.id, row.assetId]).sort(), [['c1', 'a2'], ['c2', 'a1']]);
  // The tailored assessments mismatch the crossed devices, so the assessor gets
  // a referral; resolve c1's referral through the alias command.
  const c1Version = view.cases.get('c1')!.version;
  f.command('assessor', 'reviewFitReferral', {
    caseId: 'c1', caseVersion: c1Version, passed: false,
    conclusion: 'Width out of range after label correction',
  });
  assert.equal(f.view().cases.get('c1')!.fitReferral?.status, 'resolved');
  // No voucher was issued in this test, so c1 is still on-loan and now points at
  // the verified asset a2. The ordinary serial-based return flow works with SN-A2.
  f.at('2026-10-08T08:00:00.000Z');
  const c1Now = f.view().cases.get('c1')!;
  assert.equal(c1Now.hold?.assetId, 'a2');
  f.command('dispatch', 'acceptReturn', {
    caseId: 'c1', caseVersion: c1Now.version, serial: 'SN-A2', receipt: 'RET-C1', condition: 'clear',
  });
  const c1Returning = f.view().cases.get('c1')!;
  f.command('stock', 'clearReturn', {
    caseId: 'c1', caseVersion: c1Returning.version, passed: true, note: 'Normal flow on corrected serial',
  });
  const a2 = f.view().assets.get('a2')!;
  assert.equal(a2.status, 'available');
  assert.equal(a2.caseId, undefined);
  // The normally signed-off device can be reserved again through the standard path.
  f.command('intake', 'openCase', {
    id: 'c4', applicant: {reference: 'person-4', contactChannel: 'desk', district: 'river'},
    requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-20T12:00:00.000Z',
  });
  f.command('assessor', 'assess', {
    caseId: 'c4', caseVersion: 1,
    profile: {kind: 'walker', minWidthMm: 450, maxWidthMm: 600, requiredFeatures: ['brake'], loadKg: 100},
    evidence: 'Broad fit',
  });
  f.command('supervisor', 'addSlot', {
    id: 's4', specialist: 'assessor', kinds: ['walker'],
    startsAt: '2026-10-09T09:00:00.000Z', endsAt: '2026-10-09T09:30:00.000Z',
  });
  f.command('intake', 'reserve', {
    caseId: 'c4', caseVersion: 2, assetId: 'a2', assetVersion: f.a2Version(), slotId: 's4', slotVersion: 1,
  });
  assert.equal(f.view().assets.get('a2')!.status, 'held');
  assert.equal(f.view().assets.get('a2')!.caseId, 'c4');
});

test('spec-identical swapped devices still support the original fittings: no referral and correct chase targets', t => {
  const folder = mkdtempSync(join(tmpdir(), 'label-compat-'));
  const path = join(folder, 'journal.json');
  const store = new JournalStore(path);
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  let clock = t0;
  let n = 0;
  const cmd = (role: StaffRole, action: string, input: Record<string, unknown>) =>
    execute(store, actor(role), clock, action, {requestId: 'c' + ++n, ...input});
  const sameProfile = {
    kind: 'walker' as const, minWidthMm: 480, maxWidthMm: 520,
    requiredFeatures: ['brake'], loadKg: 120,
  };
  cmd('stock', 'registerAsset', {id: 'x1', serial: 'SX-1', kind: 'walker', widthMm: 500, loadKg: 180, features: ['brake']});
  cmd('stock', 'inspect', {assetId: 'x1', assetVersion: 1, passed: true, note: 'ok'});
  cmd('stock', 'registerAsset', {id: 'x2', serial: 'SX-2', kind: 'walker', widthMm: 510, loadKg: 180, features: ['brake']});
  cmd('stock', 'inspect', {assetId: 'x2', assetVersion: 1, passed: true, note: 'ok'});
  for (const [cid, ref, specialist, aid, serial, slot] of [
    ['k1', 'family-A', 'assessor', 'x1', 'SX-1', 'q1'],
    ['k2', 'family-B', 'assessor-2', 'x2', 'SX-2', 'q2'],
  ] as const) {
    clock = t0;
    cmd('intake', 'openCase', {
      id: cid, applicant: {reference: ref, contactChannel: 'desk', district: 'river'},
      requestedKind: 'walker', priority: 'routine', targetAt: '2026-10-05T12:00:00.000Z',
    });
    cmd('assessor', 'assess', {
      caseId: cid, caseVersion: 1, profile: sameProfile, evidence: 'same model fit',
    });
    cmd('supervisor', 'addSlot', {
      id: slot, specialist, kinds: ['walker'], startsAt: slotStart, endsAt: slotEnd,
    });
    cmd('intake', 'reserve', {
      caseId: cid, caseVersion: 2, assetId: aid, assetVersion: 2, slotId: slot, slotVersion: 1,
    });
    clock = fitAt;
    execute(store, actor('assessor', 'east', specialist), clock, 'fit', {
      requestId: 'c' + ++n, caseId: cid, caseVersion: 3, satisfactory: true, evidence: 'ok',
    });
    clock = handoverAt;
    cmd('dispatch', 'handover', {caseId: cid, caseVersion: 4, serial, receipt: 'R-' + cid, dueAt});
  }
  clock = '2026-10-06T08:00:00.000Z';
  cmd('stock', 'registerLabelReview', {
    id: 'rv',
    sides: [
      {receipt: 'R-k1', readSerial: 'SX-2', marks: ['mark-A']},
      {receipt: 'R-k2', readSerial: 'SX-1', marks: ['mark-B']},
    ],
  });
  const out = cmd('supervisor', 'confirmLabelReview', {
    reviewId: 'rv', reviewVersion: 1,
    mappings: [
      {receipt: 'R-k1', assetId: 'x2', evidence: ['mark-A verified on x2 unit']},
      {receipt: 'R-k2', assetId: 'x1', evidence: ['mark-B verified on x1 unit']},
    ],
  }) as {status: string};
  assert.equal(out.status, 'confirmed');
  const view = store.read();
  assert.deepEqual(view.reviews.get('rv')!.correction?.referralCaseIds, []);
  assert.equal(view.cases.get('k1')!.fitReferral, undefined);
  assert.equal(view.cases.get('k2')!.fitReferral, undefined);
  assert.equal(view.cases.get('k1')!.hold?.assetId, 'x2');
  assert.equal(view.cases.get('k2')!.hold?.assetId, 'x1');
  // Both loans remain on-loan with their original due dates; the chase list now
  // follows the verified associations through the custody projection.
  const custody = receiptLookup(view, actor('dispatch'), 'R-k1');
  assert.equal(custody.labelReview?.confirmedAssetId, 'x2');
  assert.equal(custody.printedSerial, 'SX-1');
});

test('HTTP exposes the review routes, new commands and receipt enrichment with auth', async t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  f.command('supervisor', 'recordLabelFactCheck', {
    reviewId: 'review-1', reviewVersion: 1, pendingFacts: ['marks'], note: 'checking',
  });
  const people = (['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as StaffRole[]).map(role => ({
    id: role, station: 'east', role, token: randomBytes(24).toString('hex'),
  }));
  const server = stationServer(f.store, new StaffAccounts(people), () => '2026-10-06T10:00:00.000Z');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    server.closeIdleConnections();
    await once(server, 'close');
  });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  let counter = 0;
  async function call(role: StaffRole, method: string, path: string, body?: unknown) {
    const account = people.find(person => person.role === role)!;
    const response = await fetch(base + path, {
      method,
      headers: {
        Authorization: 'Bearer ' + account.token,
        ...(body ? {'Content-Type': 'application/json'} : {}),
      },
      body: body ? JSON.stringify({requestId: 'http-' + ++counter, ...(body as Record<string, unknown>)}) : undefined,
    });
    return {status: response.status, json: await response.json() as Record<string, unknown>};
  }
  const anon = await fetch(base + '/label-reviews');
  assert.equal(anon.status, 401);

  const list = await call('stock', 'GET', '/label-reviews');
  assert.equal(list.status, 200);
  const items = list.json.items as {id: string; status: string}[];
  assert.equal(items[0]?.id, 'review-1');
  assert.equal(items[0]?.status, 'open');
  const aliasList = await call('supervisor', 'GET', '/label-swaps');
  assert.equal(aliasList.status, 200);
  const detail = await call('dispatch', 'GET', '/label-reviews/review-1');
  assert.equal(detail.status, 200);
  assert.equal((detail.json.review as {id: string}).id, 'review-1');
  const missing = await call('supervisor', 'GET', '/label-reviews/nope');
  assert.equal(missing.status, 404);
  const desk = await call('supervisor', 'GET', '/desk');
  assert.equal(desk.status, 200);
  assert.ok(Array.isArray(desk.json.labelReviews));
  assert.ok(Array.isArray(desk.json.fitReferrals));
  const referrals = await call('assessor', 'GET', '/fit-referrals');
  assert.equal(referrals.status, 200);

  // Issue a pending voucher through the HTTP command surface (alias-free canonical name).
  const issued = await call('dispatch', 'POST', '/commands/issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 2, voucherId: 'PV-HTTP', handoverReceipt: 'H-1',
    condition: 'clear', marks: ['engraved-FX-002', 'qr-Q2'],
  });
  assert.equal(issued.status, 200, JSON.stringify(issued.json));
  assert.equal((issued.json as {status: string}).status, 'issued');
  const receipt = await call('dispatch', 'GET', '/custody/receipts/PV-HTTP');
  assert.equal(receipt.status, 200);
  assert.equal(receipt.json.kind, 'pending-receipt');
  const h1 = await call('dispatch', 'GET', '/custody/receipts/H-1');
  assert.equal(h1.status, 200);
  assert.equal(h1.json.printedSerial, 'SN-A1');
  assert.equal((h1.json.labelReview as {reviewId: string}).reviewId, 'review-1');
  // Role guard over HTTP: intake cannot register a review.
  const forbidden = await call('intake', 'POST', '/commands/registerLabelReview', {
    id: 'review-2', sides: registerInput.sides,
  });
  assert.equal(forbidden.status, 403);
});

test('cancelling an open review blocks confirmation and keeps vouchers readable', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 1, voucherId: 'PV-1', handoverReceipt: 'H-1',
    condition: 'unknown', marks: ['m1'],
  });
  rejects(() => f.command('intake', 'cancelLabelReview', {
    reviewId: 'review-1', reviewVersion: 1, reason: 'Evidence withdrawn',
  }), 'forbidden', 403);
  const cancelled = f.command('supervisor', 'cancelLabelReview', {
    reviewId: 'review-1', reviewVersion: 1, reason: 'The tags were not swapped after all',
  }) as {status: string};
  assert.equal(cancelled.status, 'cancelled');
  rejects(() => f.command('supervisor', 'confirmLabelReview', crossedMappings(2)), 'label_review_state');
  const detail = labelReviewDetail(f.view(), actor('supervisor'), 'review-1');
  assert.equal(detail.review.status, 'cancelled');
  assert.equal(detail.pendingReceipts[0]!.id, 'PV-1');
});

test('label reviews, vouchers and corrections survive journal reopen with validation', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  f.at('2026-10-06T10:00:00.000Z');
  f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 1, voucherId: 'PV-1', handoverReceipt: 'H-1',
    condition: 'clear', marks: ['engraved-FX-002', 'qr-Q2'],
  });
  f.command('supervisor', 'confirmLabelReview', crossedMappings(1));
  const sequence = f.view().sequence;
  f.reopen();
  const view = f.view();
  assert.equal(view.sequence, sequence);
  const review = view.reviews.get('review-1')!;
  assert.equal(review.status, 'confirmed');
  assert.equal(review.version, 2);
  assert.equal(review.correction?.crossed, true);
  assert.equal(view.pendingReceipts.get('PV-1')?.status, 'reconciled');
  assert.equal(view.pendingReceipts.get('PV-1')?.resolvedAssetId, 'a2');
  assert.equal(view.cases.get('c1')!.hold?.assetId, 'a2');
  assert.equal(view.cases.get('c2')!.hold?.assetId, 'a1');
  assert.equal(view.assets.get('a2')!.caseId, 'c1');
  // The terminal guard still works after restart: no second swap.
  rejects(() => f.command('supervisor', 'confirmLabelReview', crossedMappings(2)), 'label_review_confirmed');
  assert.equal(f.view().cases.get('c1')!.hold?.assetId, 'a2');
  // Receipt lookup keeps working from restored data.
  const lookup = receiptLookup(f.view(), actor('dispatch'), 'H-1');
  assert.equal(lookup.labelReview?.confirmedAssetId, 'a2');
  // The reconciled voucher was adopted as c1's formal return receipt.
  const voucher = receiptLookup(f.view(), actor('dispatch'), 'PV-1');
  assert.equal(voucher.kind, 'returnReceipt');
  assert.equal(voucher.caseId, 'c1');
});

test('confirmation never overwrites a return recorded after the pending voucher', t => {
  const f = pairFixture(t);
  f.buildPair();
  f.command('stock', 'registerLabelReview', registerInput);
  f.at('2026-10-06T10:00:00.000Z');
  f.command('dispatch', 'issuePendingReturn', {
    reviewId: 'review-1', reviewVersion: 1, voucherId: 'PV-1', handoverReceipt: 'H-1',
    condition: 'clear', marks: ['engraved-FX-002', 'qr-Q2'],
  });
  // After the voucher, staff record a normal return for c1 through the standard flow.
  f.at('2026-10-06T15:00:00.000Z');
  f.command('dispatch', 'acceptReturn', {
    caseId: 'c1', caseVersion: f.c1Version(), serial: 'SN-A1', receipt: 'RET-LATER', condition: 'damaged',
  });
  const beforeConfirm = f.view().cases.get('c1')!;
  assert.equal(beforeConfirm.status, 'returning');
  assert.equal(beforeConfirm.returnReceipt?.receipt, 'RET-LATER');
  // Confirm the crossed correspondence.
  f.at('2026-10-07T12:00:00.000Z');
  f.command('supervisor', 'confirmLabelReview', crossedMappings(1));
  const c1 = f.view().cases.get('c1')!;
  // The later real return record is preserved, not replaced by the voucher.
  assert.equal(c1.status, 'returning');
  assert.equal(c1.returnReceipt?.receipt, 'RET-LATER');
  assert.equal(c1.returnReceipt?.condition, 'damaged');
  assert.equal(c1.hold?.assetId, 'a2');
  // The voucher is still reconciled to the confirmed object for the audit trail.
  assert.equal(f.view().pendingReceipts.get('PV-1')?.status, 'reconciled');
  assert.equal(f.view().pendingReceipts.get('PV-1')?.resolvedAssetId, 'a2');
  // Receipt lookup still resolves the later return as the case's return receipt.
  const lookup = receiptLookup(f.view(), actor('dispatch'), 'RET-LATER');
  assert.equal(lookup.kind, 'returnReceipt');
  assert.equal(lookup.caseId, 'c1');
});
