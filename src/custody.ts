import type {Actor, CaseRecord} from './contracts.js';
import {assertRole, fail, present} from './contracts.js';
import type {View} from './state.js';

type CaseReceiptKind = 'handover' | 'returnReceipt';
type ReceiptKind = CaseReceiptKind | 'pending-receipt';

const receiptKinds = ['handover', 'returnReceipt'] as const;

interface CustodyItem {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly assetId: string;
  readonly serial: string;
  readonly handoverReceipt: string;
  readonly handedOverAt: string;
  readonly dueAt: string;
  readonly returnedAt?: string;
  readonly returnReceipt?: string;
  readonly recordedCondition?: string;
  readonly status: 'awaiting-return' | 'overdue' | 'awaiting-inspection';
  readonly withdrawalNotice?: string;
}

export function custodyTime(at: string, after: string, operation: string): void {
  if (at < after) {
    fail('custody_time', operation + ' predates the preceding operation', 422);
  }
}

function itemForReceipt(
  view: View,
  station: string,
  id: string,
): {item: CaseRecord; kind: CaseReceiptKind} | undefined {
  for (const item of view.cases.values()) {
    if (item.station !== station) {
      continue;
    }
    for (const kind of receiptKinds) {
      if (item[kind]?.receipt === id) {
        return {item, kind};
      }
    }
  }
  return undefined;
}

export function checkReceipt(view: View, actor: Actor, id: string, kind: CaseReceiptKind): string {
  const match = itemForReceipt(view, actor.station, id);
  if (match) {
    const role = kind === 'handover' ? 'handover' : 'return';
    return fail('receipt_exists', 'This ' + role + ' receipt identifier has already been used');
  }
  return id;
}

function reviewLinkForReceipt(view: View, station: string, receipt: string) {
  for (const review of view.reviews.values()) {
    if (review.station !== station) {
      continue;
    }
    const side = review.sides.find(candidate => candidate.receipt === receipt);
    if (!side) {
      continue;
    }
    const mapping = review.correction?.mappings.find(candidate => candidate.receipt === receipt);
    const confirmedAsset = mapping ? view.assets.get(mapping.assetId) : undefined;
    return {
      reviewId: review.id,
      reviewStatus: review.status,
      readSerial: side.readSerial,
      marks: side.marks,
      bookAssetId: side.bookAssetId,
      bookSerial: side.bookSerial,
      confirmed: review.status === 'confirmed' && Boolean(mapping),
      confirmedAssetId: mapping?.assetId,
      confirmedSerial: confirmedAsset?.serial,
      confirmedMarks: mapping?.evidence,
    };
  }
  return undefined;
}

export function receiptLookup(view: View, actor: Actor, id: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const match = itemForReceipt(view, actor.station, id);
  if (match) {
    const {item, kind} = match;
    const asset = present(view.assets.get(present(item.hold, 'Allocation').assetId), 'Asset');
    return {
      sequence: view.sequence,
      caseId: item.id,
      caseStatus: item.status,
      assetId: asset.id,
      serial: asset.serial,
      printedSerial: kind === 'handover' ? item.handover?.serial ?? asset.serial : undefined,
      kind,
      receipt: item[kind],
      labelReview: reviewLinkForReceipt(view, actor.station, id),
    };
  }
  const voucher = [...view.pendingReceipts.values()].find(candidate =>
    candidate.station === actor.station && candidate.id === id);
  if (voucher) {
    const item = view.cases.get(voucher.caseId);
    const sideReview = view.reviews.get(voucher.reviewId);
    const resolvedAsset = voucher.resolvedAssetId ? view.assets.get(voucher.resolvedAssetId) : undefined;
    return {
      sequence: view.sequence,
      caseId: voucher.caseId,
      caseStatus: item?.status ?? 'unknown',
      assetId: voucher.resolvedAssetId ?? sideReview?.sides.find(side => side.receipt === voucher.handoverReceipt)?.bookAssetId,
      serial: resolvedAsset?.serial ?? voucher.serial,
      printedSerial: voucher.serial,
      kind: 'pending-receipt' as ReceiptKind,
      receipt: {
        id: voucher.id,
        reviewId: voucher.reviewId,
        handoverReceipt: voucher.handoverReceipt,
        issuedAt: voucher.issuedAt,
        officer: voucher.officer,
        condition: voucher.condition,
        status: voucher.status,
        marks: voucher.marks,
        note: voucher.note,
      },
      labelReview: reviewLinkForReceipt(view, actor.station, voucher.handoverReceipt),
    };
  }
  return fail('not_found', 'Custody receipt was not recorded at this station', 404);
}

export function custodyDesk(view: View, actor: Actor, at: string) {
  assertRole(actor, 'dispatch', 'stock', 'supervisor');
  const items: CustodyItem[] = [];
  for (const item of view.cases.values()) {
    if (item.station !== actor.station || (item.status !== 'on-loan' && item.status !== 'returning')) {
      continue;
    }
    if (actor.role === 'stock' && item.status !== 'returning') {
      continue;
    }
    const handed = present(item.handover, 'Handover record');
    const asset = present(view.assets.get(present(item.hold, 'Allocation').assetId), 'Asset');
    const returned = item.returnReceipt;
    const status = returned ? 'awaiting-inspection' : handed.dueAt <= at ? 'overdue' : 'awaiting-return';
    items.push({
      caseId: item.id,
      caseVersion: item.version,
      assetId: asset.id,
      serial: asset.serial,
      handoverReceipt: handed.receipt,
      handedOverAt: handed.at,
      dueAt: handed.dueAt,
      returnedAt: returned?.at,
      returnReceipt: returned?.receipt,
      recordedCondition: returned?.condition,
      status,
      withdrawalNotice: asset.withdrawal?.code,
    });
  }
  items.sort((left, right) => Number(Boolean(right.withdrawalNotice)) - Number(Boolean(left.withdrawalNotice)) ||
    left.dueAt.localeCompare(right.dueAt) || left.caseId.localeCompare(right.caseId));
  const pendingReceipts = [...view.pendingReceipts.values()]
    .filter(voucher => voucher.station === actor.station)
    .sort((left, right) => left.issuedAt.localeCompare(right.issuedAt) || left.id.localeCompare(right.id))
    .map(voucher => ({
      id: voucher.id,
      reviewId: voucher.reviewId,
      handoverReceipt: voucher.handoverReceipt,
      caseId: voucher.caseId,
      issuedAt: voucher.issuedAt,
      officer: voucher.officer,
      serial: voucher.serial,
      marks: voucher.marks,
      condition: voucher.condition,
      status: voucher.status,
      resolvedAssetId: voucher.resolvedAssetId,
    }));
  return {
    evaluatedAt: at, sequence: view.sequence, station: actor.station, items,
    pendingReceipts,
    knownOverdue: items.filter(item => item.status === 'overdue').length,
    awaitingInspection: items.filter(item => item.status === 'awaiting-inspection').length,
  };
}
