import type {
  Actor, Audit, Asset, CaseRecord, Change, CommandContext, FitReferral,
  JsonObject, LabelCorrection, LabelMapping, LabelReview, LabelReviewSide,
  PendingReturnReceipt, Slot, Withdrawal,
} from './contracts.js';
import {
  assertRole, assertVersion, choice, fail, key, marks, object,
  stringList, text,
} from './contracts.js';
import {assetAt, caseAt} from './state.js';
import type {Pending, View} from './state.js';
import {mismatch} from './fit.js';
import {custodyTime} from './custody.js';

/* ------------------------------------------------------------------ */
/* Parsing helpers                                                     */
/* ------------------------------------------------------------------ */

function auditEntry(cx: CommandContext, action: string, metadata: Audit['metadata']): Audit {
  return {action, actor: cx.actor.id, station: cx.actor.station, at: cx.now, metadata};
}

function pick(row: JsonObject, ...fields: string[]): unknown {
  for (const field of fields) {
    if (row[field] !== undefined) {
      return row[field];
    }
  }
  return undefined;
}

function idPick(row: JsonObject, ...fields: string[]): string {
  for (const field of fields) {
    const value = row[field];
    if (typeof value === 'string') {
      return key({[field]: value}, field);
    }
  }
  return fail('invalid_field', 'Missing identifier: ' + fields.join(' / '), 400);
}

function textPick(row: JsonObject, fields: readonly string[], max = 200): string {
  for (const field of fields) {
    if (row[field] !== undefined) {
      return text(row, field, max);
    }
  }
  return fail('invalid_field', 'Missing text: ' + fields.join(' / '), 400);
}

function optionalText(row: JsonObject, field: string, max = 500): string | undefined {
  if (row[field] === undefined) {
    return undefined;
  }
  return text(row, field, max);
}

function versionOf(row: JsonObject, ...fields: string[]): number {
  const field = fields.find(candidate => typeof row[candidate] === 'number') ?? fields[0]!;
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > Number.MAX_SAFE_INTEGER) {
    return fail('invalid_field', 'Invalid version in ' + field, 400);
  }
  return value;
}

function evidenceList(row: JsonObject): string[] {
  const value = pick(row, 'evidence', 'evidenceText', 'proof');
  if (Array.isArray(value)) {
    return stringList({evidence: value}, 'evidence', 20);
  }
  if (typeof value === 'string') {
    const entry = value.trim();
    if (entry && entry.length <= 500 && !/\p{Cc}/u.test(entry)) {
      return [entry];
    }
  }
  return [];
}

function markField(row: JsonObject): string {
  return ['marks', 'physicalMarks', 'identifiers', 'distinguishingMarks']
    .find(field => Array.isArray(row[field])) ?? 'marks';
}

/* ------------------------------------------------------------------ */
/* Shared lookups                                                      */
/* ------------------------------------------------------------------ */

export function findHandoverReceipt(
  view: View,
  station: string,
  receipt: string,
): {item: CaseRecord; handover: NonNullable<CaseRecord['handover']>} | undefined {
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    if (item.handover?.receipt === receipt) {
      return {item, handover: item.handover};
    }
  }
  return undefined;
}

function receiptIdUsed(view: View, station: string, id: string): boolean {
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    if (item.handover?.receipt === id || item.returnReceipt?.receipt === id) {
      return true;
    }
  }
  for (const voucher of view.pendingReceipts.values()) {
    if (voucher.station === station && voucher.id === id) {
      return true;
    }
  }
  return false;
}

function reviewAt(view: View, cx: CommandContext, row: JsonObject): LabelReview {
  const id = idPick(row, 'reviewId', 'labelReviewId', 'id');
  const review = view.reviews.get(id);
  if (!review || review.station !== cx.actor.station) {
    return fail('not_found', 'Label review was not found at this station', 404);
  }
  assertVersion(review, versionOf(row, 'reviewVersion', 'labelReviewVersion', 'version'));
  return review;
}

function sideForReceipt(review: LabelReview, row: JsonObject): LabelReviewSide {
  const receipt = typeof row.handoverReceipt === 'string'
    ? key(row, 'handoverReceipt')
    : typeof row.sourceReceipt === 'string'
      ? key(row, 'sourceReceipt')
      : typeof row.originalReceipt === 'string'
        ? key(row, 'originalReceipt')
        : typeof row.receiptId === 'string'
          ? key(row, 'receiptId')
          : typeof row.receipt === 'string'
            ? key(row, 'receipt')
            : undefined;
  const byReceipt = receipt ? review.sides.find(side => side.receipt === receipt) : undefined;
  if (byReceipt) {
    return byReceipt;
  }
  if (typeof row.caseId === 'string') {
    const caseId = key(row, 'caseId');
    const byCase = review.sides.find(side => side.caseId === caseId);
    if (byCase) {
      return byCase;
    }
  }
  return fail('label_side_not_found', 'The reference must identify one of the two reviewed handovers', 404);
}

/* ------------------------------------------------------------------ */
/* 1. Stock registers the discrepancy                                   */
/* ------------------------------------------------------------------ */

export function registerLabelReview(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'stock');
  const id = idPick(row, 'id', 'reviewId', 'labelReviewId');
  if (view.reviews.has(id)) {
    return fail('duplicate_id', 'Label review identifier already exists');
  }
  const rawSides = pick(row, 'sides', 'entries', 'items', 'handovers', 'pair', 'cases');
  if (!Array.isArray(rawSides) || rawSides.length !== 2) {
    return fail('invalid_field', 'A label review must register exactly two handovers', 400);
  }

  const sides: LabelReviewSide[] = [];
  const receipts = new Set<string>();
  const caseIds = new Set<string>();
  const bookAssets: Asset[] = [];
  for (const raw of rawSides) {
    const sideRow = object(raw);
    const receipt = idPick(sideRow, 'receipt', 'handoverReceipt', 'receiptId', 'handover');
    if (receipts.has(receipt)) {
      return fail('invalid_field', 'The two handovers must carry distinct receipt numbers', 400);
    }
    receipts.add(receipt);
    const match = findHandoverReceipt(view, cx.actor.station, receipt);
    if (!match) {
      return fail('handover_not_found', 'Handover receipt was not recorded at this station', 404);
    }
    const {item} = match;
    if (caseIds.has(item.id)) {
      return fail('label_review_pair', 'The two handovers must belong to different cases', 409);
    }
    caseIds.add(item.id);
    const hold = item.hold;
    if (!hold) {
      return fail('case_state', 'The handover case has no allocation to review', 409);
    }
    const asset = assetAt(view, hold.assetId, cx.actor);
    if (bookAssets.some(existing => existing.id === asset.id)) {
      return fail('label_review_pair', 'The two handovers must involve two distinct devices', 409);
    }
    if (asset.status === 'retired') {
      return fail('asset_state', 'A retired device cannot be part of a label review', 409);
    }
    bookAssets.push(asset);
    const readSerial = textPick(sideRow,
      ['readSerial', 'observedSerial', 'labelSerial', 'tagSerial', 'printedSerial', 'serial'], 120);
    const sideMarks = marks(sideRow, markField(sideRow));
    sides.push({
      receipt,
      caseId: item.id,
      bookAssetId: asset.id,
      bookSerial: asset.serial,
      readSerial,
      marks: sideMarks,
    });
  }

  if (bookAssets[0]?.kind !== bookAssets[1]?.kind) {
    return fail('label_review_kind', 'Only two devices of the same kind can be reviewed as a swapped pair', 422);
  }
  for (const review of view.reviews.values()) {
    if (review.station !== cx.actor.station || review.status === 'cancelled') {
      continue;
    }
    if (review.sides.some(side => receipts.has(side.receipt))) {
      return fail('label_review_exists',
        'One of these handovers is already covered by review ' + review.id + '; confirm or cancel it first', 409);
    }
  }

  const note = optionalText(row, 'note', 500);
  const review: LabelReview = {
    id,
    station: cx.actor.station,
    version: 1,
    status: 'open',
    createdAt: cx.now,
    createdBy: cx.actor.id,
    note,
    sides: sides as [LabelReviewSide, LabelReviewSide],
  };
  const audits: Audit[] = [
    auditEntry(cx, 'label-review-registered', {reviewId: id, reason: note}),
    ...sides.map(side => auditEntry(cx, 'label-review-registered', {
      reviewId: id, caseId: side.caseId, assetId: side.bookAssetId, receipt: side.receipt,
    })),
  ];
  return {
    result: {id, version: 1, status: 'open'},
    changes: [{kind: 'review', value: review}],
    audits,
  };
}

/* ------------------------------------------------------------------ */
/* 2. Supervisor records which facts still need verification           */
/* ------------------------------------------------------------------ */

export function recordLabelFactCheck(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const review = reviewAt(view, cx, row);
  if (review.status !== 'open') {
    return fail('label_review_state', 'Only an open review can record a fact check', 409);
  }
  const factsValue = pick(row, 'pendingFacts', 'facts', 'openFacts', 'remainingFacts');
  const pendingFacts = Array.isArray(factsValue)
    ? stringList({pendingFacts: factsValue}, 'pendingFacts', 20)
    : [];
  const note = text(row, 'note', 500);
  const revised: LabelReview = {
    ...review,
    version: review.version + 1,
    factCheck: {at: cx.now, by: cx.actor.id, pendingFacts, note},
  };
  return {
    result: {id: review.id, version: revised.version, status: revised.status},
    changes: [{kind: 'review', value: revised}],
    audits: [auditEntry(cx, 'label-facts-recorded', {reviewId: review.id, reason: note})],
  };
}

/* ------------------------------------------------------------------ */
/* 3. Counter issues a pending-verification receipt                     */
/* ------------------------------------------------------------------ */

export function issuePendingReturn(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch');
  const review = reviewAt(view, cx, row);
  if (review.status !== 'open') {
    return fail('label_review_state', 'The review is closed; use the confirmed correction or the normal return flow', 409);
  }
  const voucherId = idPick(row, 'voucherId', 'pendingReceiptId', 'voucher', 'pendingId', 'id', 'receipt');
  if (view.pendingReceipts.has(voucherId) || receiptIdUsed(view, cx.actor.station, voucherId)) {
    return fail('receipt_exists', 'This pending receipt identifier has already been used');
  }
  const side = sideForReceipt(review, row);
  const already = [...view.pendingReceipts.values()].some(voucher =>
    voucher.reviewId === review.id && voucher.handoverReceipt === side.receipt);
  if (already) {
    return fail('pending_receipt_exists', 'A pending receipt was already issued for this handover');
  }
  const match = findHandoverReceipt(view, review.station, side.receipt);
  const caseItem = match?.item;
  if (!caseItem) {
    return fail('handover_not_found', 'The reviewed handover case is missing', 500);
  }
  if (caseItem.status !== 'on-loan') {
    return fail('case_state',
      'This loan has already moved past the open stage; the pending voucher is only for families arriving during verification', 409);
  }
  custodyTime(cx.now, caseItem.handover!.at, 'Pending receipt');
  const condition = choice(row, 'condition', ['clear', 'damaged', 'unknown']);
  const voucherMarks = marks(row, markField(row));
  const serial = optionalText(row, 'serial', 120);
  const note = optionalText(row, 'note', 500) ?? '';
  const voucher: PendingReturnReceipt = {
    id: voucherId,
    station: review.station,
    version: 1,
    reviewId: review.id,
    handoverReceipt: side.receipt,
    caseId: side.caseId,
    issuedAt: cx.now,
    officer: cx.actor.id,
    serial,
    marks: voucherMarks,
    condition,
    note,
    status: 'issued',
  };
  return {
    result: {id: voucher.id, version: 1, status: 'issued'},
    changes: [{kind: 'pending', value: voucher}],
    audits: [auditEntry(cx, 'pending-return-issued', {
      reviewId: review.id, voucherId: voucher.id, caseId: side.caseId, receipt: side.receipt,
    })],
  };
}

/* ------------------------------------------------------------------ */
/* 4. Supervisor confirms the physical correspondence and corrects      */
/* ------------------------------------------------------------------ */

function releaseSlotForCorrection(slot: Slot, at: string): Slot {
  return {
    ...slot,
    version: slot.version + 1,
    status: (at >= slot.startsAt ? 'cancelled' : 'available'),
    caseId: undefined,
  };
}

interface SidePlan {
  readonly side: LabelReviewSide;
  readonly caseItem: CaseRecord;
  readonly mapping: LabelMapping;
  readonly targetAsset: Asset;
  readonly voucher?: PendingReturnReceipt;
}

export function confirmLabelReview(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const review = reviewAt(view, cx, row);
  if (review.status === 'confirmed') {
    return fail('label_review_confirmed',
      'This correction was already applied; submitting it again would swap the loans twice', 409);
  }
  if (review.status === 'cancelled') {
    return fail('label_review_state', 'A cancelled review cannot be confirmed', 409);
  }

  const rawMappings = pick(row, 'mappings', 'assignments', 'confirmations', 'links', 'correspondence');
  if (!Array.isArray(rawMappings) || rawMappings.length !== 2) {
    return fail('label_mapping_incomplete',
      'Confirm the correspondence between both physical objects and both handovers', 409);
  }
  const sideByReceipt = new Map(review.sides.map(side => [side.receipt, side]));
  const pairAssetIds = new Set(review.sides.map(side => side.bookAssetId));
  const mappings: LabelMapping[] = [];
  const mappedReceipts = new Set<string>();
  const mappedAssets = new Set<string>();
  for (const raw of rawMappings) {
    const mappingRow = object(raw);
    const receipt = idPick(mappingRow, 'receipt', 'handoverReceipt', 'sourceReceipt', 'receiptId');
    const side = sideByReceipt.get(receipt)
      ?? (typeof mappingRow.caseId === 'string'
        ? review.sides.find(candidate => candidate.caseId === key(mappingRow, 'caseId'))
        : undefined);
    if (!side) {
      return fail('label_mapping_unknown', 'A mapping references a handover outside this review', 409);
    }
    if (mappedReceipts.has(side.receipt)) {
      return fail('label_mapping_duplicate', 'Each reviewed handover can be mapped exactly once', 409);
    }
    mappedReceipts.add(side.receipt);
    const assetId = idPick(mappingRow, 'assetId', 'asset', 'resolvedAssetId', 'deviceId', 'physicalAssetId');
    const asset = assetAt(view, assetId, cx.actor);
    if (!pairAssetIds.has(asset.id)) {
      return fail('label_mapping_pair',
        'The two physical objects are the two devices registered with this review', 409);
    }
    if (mappedAssets.has(asset.id)) {
      return fail('label_mapping_duplicate', 'The two handovers must map to two distinct physical devices', 409);
    }
    mappedAssets.add(asset.id);
    const evidence = evidenceList(mappingRow);
    if (evidence.length === 0) {
      return fail('label_evidence_insufficient',
        'Each mapping needs evidence (marks or inspection facts) for the physical object', 409);
    }
    mappings.push({receipt: side.receipt, caseId: side.caseId, assetId: asset.id, evidence});
  }
  if (mappedReceipts.size !== review.sides.length) {
    return fail('label_mapping_incomplete',
      'Both sides must be confirmed; one-sided evidence is insufficient to correct the loans', 409);
  }
  const mappingByReceipt = new Map(mappings.map(mapping => [mapping.receipt, mapping]));

  const now = cx.now;
  const note = optionalText(row, 'note', 500)
    ?? 'Supervisor confirmed the physical-to-handover correspondence';

  // Current plans for the two reviewed loans.
  const plans: SidePlan[] = review.sides.map(side => {
    const caseItem = caseAt(view, side.caseId, cx.actor);
    const mapping = mappingByReceipt.get(side.receipt)!;
    const targetAsset = assetAt(view, mapping.assetId, cx.actor);
    const voucher = [...view.pendingReceipts.values()].find(candidate =>
      candidate.reviewId === review.id && candidate.handoverReceipt === side.receipt &&
      candidate.status === 'issued');
    return {side, caseItem, mapping, targetAsset, voucher};
  });

  // Other active reservations that were opened against either book device while
  // the books still looked settled. They cannot be promised the swapped unit.
  const reviewCaseIds = new Set(review.sides.map(side => side.caseId));
  const displaced = [...view.cases.values()].filter(item =>
    item.station === cx.actor.station &&
    !reviewCaseIds.has(item.id) &&
    (item.status === 'reserved' || item.status === 'fitting') &&
    item.hold !== undefined && pairAssetIds.has(item.hold.assetId));

  const changes: Change[] = [];
  const audits: Audit[] = [];
  const reconciledVouchers: string[] = [];
  const transferredClearances: string[] = [];
  const transferredWithdrawals: string[] = [];
  const referralCaseIds: string[] = [];
  const pausedCaseIds: string[] = [];

  // Build the corrected case records first; asset projection reads their stage.
  const correctedCases = new Map<string, CaseRecord>();
  const voucherUpdates = new Map<string, PendingReturnReceipt>();
  for (const plan of plans) {
    const {side, caseItem, mapping, targetAsset, voucher} = plan;
    let revised: CaseRecord = {
      ...caseItem,
      version: caseItem.version + 1,
      hold: caseItem.hold ? {...caseItem.hold, assetId: mapping.assetId} : caseItem.hold,
    };

    // A pending voucher proves a physical intake. Convert it into the formal
    // return only when the loan has not already been returned through the normal
    // flow; a later real return always wins and is never overwritten.
    if (voucher) {
      reconciledVouchers.push(voucher.id);
      voucherUpdates.set(voucher.id, {
        ...voucher, version: voucher.version + 1, status: 'reconciled',
        reconciledAt: now, resolvedAssetId: mapping.assetId,
      });
      if (revised.status === 'on-loan' && !revised.returnReceipt) {
        revised = {
          ...revised,
          status: 'returning',
          returnReceipt: {
            at: voucher.issuedAt,
            officer: voucher.officer,
            receipt: voucher.id,
            condition: voucher.condition,
          },
        };
      }
      audits.push(auditEntry(cx, 'pending-return-reconciled', {
        reviewId: review.id, voucherId: voucher.id, caseId: caseItem.id, assetId: mapping.assetId,
      }));
    }

    // Re-check the verified physical device against the household's assessment.
    const assessment = revised.assessment;
    if (assessment) {
      const issues = mismatch(targetAsset, assessment);
      if (issues.length > 0 && revised.fitReferral?.status !== 'resolved') {
        const referral: FitReferral = {
          reviewId: review.id, at: now, by: cx.actor.id, issues, status: 'open',
        };
        revised = {...revised, fitReferral: referral};
        referralCaseIds.push(caseItem.id);
        audits.push(auditEntry(cx, 'fit-referral-created', {
          reviewId: review.id, caseId: caseItem.id, assetId: mapping.assetId, reason: issues.join(','),
        }));
      }
    }

    correctedCases.set(caseItem.id, revised);
    changes.push({kind: 'case', value: revised});
    audits.push(auditEntry(cx, 'label-correction-applied', {
      reviewId: review.id, caseId: caseItem.id, assetId: mapping.assetId, receipt: side.receipt,
    }));

    if (revised.status === 'closed') {
      transferredClearances.push(mapping.assetId);
    }
  }

  // Project the two pair assets onto the verified loans. Every pair asset is the
  // confirmed target of exactly one side, so each asset record changes once.
  const targetSideByAsset = new Map<string, SidePlan>();
  for (const plan of plans) {
    targetSideByAsset.set(plan.mapping.assetId, plan);
  }
  for (const assetId of pairAssetIds) {
    const current = view.assets.get(assetId);
    if (!current) {
      return fail('not_found', 'Reviewed device was not found', 404);
    }
    const owner = targetSideByAsset.get(assetId)!;
    const correctedCase = correctedCases.get(owner.caseItem.id)!;
    // The withdrawal restriction recorded against the original book device
    // travels with that loan's verified bundle to the confirmed physical object.
    const sourceAsset = view.assets.get(owner.side.bookAssetId);
    const notice: Withdrawal | undefined = sourceAsset?.withdrawal;
    if (notice && owner.side.bookAssetId !== assetId) {
      transferredWithdrawals.push(assetId);
      audits.push(auditEntry(cx, 'withdrawal-migrated', {
        reviewId: review.id, assetId, caseId: owner.caseItem.id, reason: notice.code,
      }));
    }
    const projected = projectAsset(current, correctedCase, notice, sourceAsset, now);
    changes.push({kind: 'asset', value: projected});
  }

  // Pause every unrelated reservation built on a pair device whose provenance
  // can no longer be promised. The case returns to the intake pool; the slot is
  // released; no other household's device is substituted.
  for (const item of displaced) {
    const hold = item.hold!;
    const slot = view.slots.get(hold.slotId);
    const paused: CaseRecord = {
      ...item,
      version: item.version + 1,
      status: 'assessed',
      hold: undefined,
      fitting: undefined,
      deliveryPause: {
        reviewId: review.id, at: now, by: cx.actor.id,
        reason: 'Label correction could not prove the reserved physical device was still qualified',
      },
    };
    pausedCaseIds.push(item.id);
    changes.push({kind: 'case', value: paused});
    audits.push(auditEntry(cx, 'reservation-paused-by-label-correction', {
      reviewId: review.id, caseId: item.id, assetId: hold.assetId, slotId: hold.slotId,
      reason: 'handed-back-to-intake',
    }));
    if (slot) {
      changes.push({kind: 'slot', value: releaseSlotForCorrection(slot, now)});
    }
  }

  for (const voucher of voucherUpdates.values()) {
    changes.push({kind: 'pending', value: voucher});
  }

  const crossed = review.sides.some(side =>
    mappingByReceipt.get(side.receipt)!.assetId !== side.bookAssetId);
  const correction: LabelCorrection = {
    at: now,
    by: cx.actor.id,
    note,
    mappings,
    crossed,
    reconciledVouchers,
    transferredClearances,
    transferredWithdrawals,
    referralCaseIds,
    pausedCaseIds,
  };
  const confirmed: LabelReview = {...review, version: review.version + 1, status: 'confirmed', correction};
  changes.push({kind: 'review', value: confirmed});
  audits.push(auditEntry(cx, 'label-review-confirmed', {reviewId: review.id, reason: note}));

  return {
    result: {id: review.id, version: confirmed.version, status: 'confirmed'},
    changes,
    audits,
  };
}

function projectAsset(
  current: Asset,
  nextCase: CaseRecord,
  notice: Withdrawal | undefined,
  sourceAsset: Asset | undefined,
  at: string,
): Asset {
  const base: Asset = {...current, version: current.version + 1, withdrawal: notice};
  if (nextCase.status === 'on-loan') {
    return {...base, status: 'on-loan', caseId: nextCase.id, availableSince: undefined};
  }
  if (nextCase.status === 'returning') {
    return {...base, status: 'inspection', caseId: nextCase.id, availableSince: undefined};
  }
  const clearance = nextCase.clearance;
  const passed = clearance?.passed ?? sourceAsset?.status === 'available';
  const inspectedAt = clearance?.at ?? sourceAsset?.inspectedAt ?? at;
  const inspectionNote = clearance?.note ?? sourceAsset?.inspectionNote ?? '';
  const available = passed === true && !notice;
  return {
    ...base,
    status: available ? 'available' : 'maintenance',
    caseId: undefined,
    inspectedAt,
    inspectionNote,
    availableSince: available ? inspectedAt : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* 5. Supervisor cancels an unresolved review                           */
/* ------------------------------------------------------------------ */

export function cancelLabelReview(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const review = reviewAt(view, cx, row);
  if (review.status !== 'open') {
    return fail('label_review_state', 'Only an open review can be cancelled', 409);
  }
  const reason = text(row, 'reason', 500);
  const revised: LabelReview = {
    ...review,
    version: review.version + 1,
    status: 'cancelled',
    cancelledAt: cx.now,
    cancelledBy: cx.actor.id,
    cancelReason: reason,
  };
  return {
    result: {id: review.id, version: revised.version, status: 'cancelled'},
    changes: [{kind: 'review', value: revised}],
    audits: [auditEntry(cx, 'label-review-cancelled', {reviewId: review.id, reason})],
  };
}

/* ------------------------------------------------------------------ */
/* 6. Assessor closes a fit referral created by the correction         */
/* ------------------------------------------------------------------ */

export function resolveFitReferral(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'assessor', 'supervisor');
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  assertVersion(item, versionOf(row, 'caseVersion', 'version'));
  const referral = item.fitReferral;
  if (!referral || referral.status !== 'open') {
    return fail('referral_state', 'This case has no open fit referral');
  }
  const conclusion = textPick(row, ['conclusion', 'note', 'finding'], 500);
  const passed = typeof row.passed === 'boolean'
    ? row.passed
    : typeof row.satisfactory === 'boolean'
      ? row.satisfactory
      : fail('invalid_field', 'Provide passed or satisfactory for the referral conclusion', 400);
  const resolved: FitReferral = {
    ...referral,
    status: 'resolved',
    resolvedAt: cx.now,
    resolvedBy: cx.actor.id,
    conclusion: (passed ? 'Verified compatible: ' : 'Confirmed mismatch: ') + conclusion,
  };
  const revised: CaseRecord = {...item, version: item.version + 1, fitReferral: resolved};
  return {
    result: {id: item.id, version: revised.version, status: item.status},
    changes: [{kind: 'case', value: revised}],
    audits: [auditEntry(cx, 'fit-referral-resolved', {
      reviewId: referral.reviewId, caseId: item.id, reason: resolved.conclusion,
    })],
  };
}

/* ------------------------------------------------------------------ */
/* Queries                                                             */
/* ------------------------------------------------------------------ */

export interface LabelReviewSummary {
  readonly id: string;
  readonly version: number;
  readonly status: LabelReview['status'];
  readonly createdAt: string;
  readonly createdBy: string;
  readonly note?: string;
  readonly pendingFactCount: number;
  readonly pendingReceiptCount: number;
  readonly sides: readonly {
    receipt: string;
    caseId: string;
    bookAssetId: string;
    bookSerial: string;
    readSerial: string;
    marks: readonly string[];
  }[];
  readonly correction?: LabelCorrection;
}

export function labelReviewSummaries(view: View, actor: Actor): LabelReviewSummary[] {
  return [...view.reviews.values()]
    .filter(review => review.station === actor.station)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
    .map(review => ({
      id: review.id,
      version: review.version,
      status: review.status,
      createdAt: review.createdAt,
      createdBy: review.createdBy,
      note: review.note,
      pendingFactCount: review.factCheck?.pendingFacts.length ?? 0,
      pendingReceiptCount: [...view.pendingReceipts.values()]
        .filter(voucher => voucher.reviewId === review.id).length,
      sides: review.sides.map(side => ({
        receipt: side.receipt,
        caseId: side.caseId,
        bookAssetId: side.bookAssetId,
        bookSerial: side.bookSerial,
        readSerial: side.readSerial,
        marks: side.marks,
      })),
      correction: review.correction,
    }));
}

export function labelReviewDetail(view: View, actor: Actor, id: string) {
  const review = view.reviews.get(id);
  if (!review || review.station !== actor.station) {
    return fail('not_found', 'Label review was not found at this station', 404);
  }
  const pendingReceipts = [...view.pendingReceipts.values()]
    .filter(voucher => voucher.reviewId === id && voucher.station === actor.station)
    .sort((left, right) => left.issuedAt.localeCompare(right.issuedAt) || left.id.localeCompare(right.id));
  return {sequence: view.sequence, review, pendingReceipts};
}

export function fitReferralDesk(view: View, actor: Actor) {
  assertRole(actor, 'assessor', 'supervisor');
  const items = [...view.cases.values()]
    .filter(item => item.station === actor.station && item.fitReferral)
    .sort((left, right) =>
      (left.fitReferral?.status === 'open' ? 0 : 1) - (right.fitReferral?.status === 'open' ? 0 : 1) ||
      right.version - left.version || left.id.localeCompare(right.id))
    .map(item => ({
      caseId: item.id,
      caseVersion: item.version,
      caseStatus: item.status,
      requestedKind: item.requestedKind,
      applicantReference: item.applicant.reference,
      referral: item.fitReferral,
    }));
  return {at: new Date().toISOString(), sequence: view.sequence, station: actor.station, items};
}

/** Open reviews for the desk badge / work queue enrichment. */
export function openLabelReviewCount(view: View, actor: Actor): number {
  return [...view.reviews.values()]
    .filter(review => review.station === actor.station && review.status === 'open').length;
}

/*
 * Vocabulary aliases for direct module imports and for deployments that call
 * the workflow under the task's Chinese-domain English names. The command map in
 * station.ts registers the same aliases over HTTP / execute().
 */
export const registerLabelSwap = registerLabelReview;
export const openLabelReview = registerLabelReview;
export const reportLabelSwap = registerLabelReview;
export const createTagReview = registerLabelReview;
export const registerTagMismatch = registerLabelReview;
export const checkLabelReview = recordLabelFactCheck;
export const recordLabelFacts = recordLabelFactCheck;
export const confirmLabelFacts = recordLabelFactCheck;
export const issuePendingReceipt = issuePendingReturn;
export const acceptPendingReturn = issuePendingReturn;
export const registerPendingReceipt = issuePendingReturn;
export const recordPendingReturn = issuePendingReturn;
export const confirmLabelSwap = confirmLabelReview;
export const applyLabelCorrection = confirmLabelReview;
export const resolveLabelReview = confirmLabelReview;
export const correctLabelSwap = confirmLabelReview;
export const resolveLabelSwap = confirmLabelReview;
export const settleLabelReview = confirmLabelReview;
export const cancelLabelSwap = cancelLabelReview;
export const reviewFitReferral = resolveFitReferral;
export const resolveAssessmentReferral = resolveFitReferral;
export const closeFitReferral = resolveFitReferral;
export const listLabelReviews = labelReviewSummaries;
export const getLabelReview = labelReviewDetail;
export const listFitReferrals = fitReferralDesk;
