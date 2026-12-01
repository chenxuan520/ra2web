import { ProductionApi, QueueStatus, QueueType } from "../../../game-api";

type PublicQueueSnapshot = ReturnType<ProductionApi["getQueueData"]>;
type PaidQueueItem = PublicQueueSnapshot["items"][number] & {
    readonly creditsEach?: number;
    readonly creditsSpent?: number;
};
export type OwnQueueSnapshot = Omit<PublicQueueSnapshot, "items"> & { items: readonly PaidQueueItem[] };

const CASH_FORECAST_TICKS = 360;
const IMMINENT_CONTACT_TICKS = 180;

export function isImminentCampaignContact(eta: number | undefined): boolean {
    return eta !== undefined && eta <= IMMINENT_CONTACT_TICKS;
}

export function remainingQueueCost(snapshot: OwnQueueSnapshot): number {
    return snapshot.items.reduce((total, item, index) => {
        const price = typeof item.creditsEach === "number" && Number.isFinite(item.creditsEach) && item.creditsEach >= 0
            ? item.creditsEach : item.rules.cost;
        const paid = typeof item.creditsSpent === "number" && Number.isFinite(item.creditsSpent)
            ? Math.min(price, Math.max(0, item.creditsSpent)) : 0;
        return total + item.quantity * price - (index === 0 && snapshot.status === QueueStatus.Ready ? price : paid);
    }, 0);
}

export interface CampaignQueueSpend {
    queue: QueueType;
    snapshot: OwnQueueSnapshot;
    priority: number;
    price: number;
    tier: "emergency" | "essential" | "development" | "support";
}

const fundingOrder = { emergency: 0, essential: 1, development: 2, support: 3 };

/** Share one cash balance across all queue heads and every start or resume in this update. */
export function admitCampaignProduction(
    queues: readonly CampaignQueueSpend[], cash: number, incomePerTick: number, reserve: number,
): Set<QueueType> {
    const committed = queues.reduce((total, entry) => total + remainingQueueCost(entry.snapshot), 0);
    let unreservedCash = cash - committed;
    let projectedCash = unreservedCash + Math.max(0, incomePerTick) * CASH_FORECAST_TICKS;
    let hasEmergencyProgress = queues.some(entry => entry.tier === "emergency" && entry.snapshot.status === QueueStatus.Active);
    let hasEssentialProgress = hasEmergencyProgress || queues.some(entry => entry.tier === "essential" && entry.snapshot.status === QueueStatus.Active);
    const admitted = new Set<QueueType>();
    const pending = queues.filter(entry => entry.priority > 0 &&
        (entry.snapshot.status === QueueStatus.Idle || entry.snapshot.status === QueueStatus.OnHold))
        .sort((a, b) => fundingOrder[a.tier] - fundingOrder[b.tier] || b.priority - a.priority || a.queue - b.queue);

    for (const entry of pending) {
        const emergency = entry.tier === "emergency";
        const essential = emergency || entry.tier === "essential";
        // Held items already paid into the shared commitment. Count only new starts here.
        const cost = entry.snapshot.status === QueueStatus.Idle ? entry.price : 0;
        const floor = essential ? 0 : reserve;
        const funded = projectedCash >= cost + floor && (essential || unreservedCash >= floor);
        // Once no essential queue can progress, stream one recovery item into available cash.
        const canStream = (emergency ? !hasEmergencyProgress : essential && !hasEssentialProgress) && (cash > 0 || incomePerTick > 0);
        if (!funded && !canStream) continue;
        admitted.add(entry.queue);
        hasEmergencyProgress ||= emergency;
        hasEssentialProgress ||= essential;
        unreservedCash -= cost;
        projectedCash -= cost;
    }
    return admitted;
}
