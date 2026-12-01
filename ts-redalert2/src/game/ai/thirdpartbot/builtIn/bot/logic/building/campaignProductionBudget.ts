import { Coords } from "@/game/Coords";
import { BuildStatus } from "@/game/gameobject/Building";
import { floorTo } from "@/util/math";
import { GameApi, PlayerData, ProductionApi, QueueStatus, QueueType, TechnoRules, Vector2 } from "../../../game-api";
import { isObservedLivingUnit } from "../common/observedUnit";

type PublicQueueSnapshot = ReturnType<ProductionApi["getQueueData"]>;
type PaidQueueItem = PublicQueueSnapshot["items"][number] & {
    readonly creditsEach?: number;
    readonly creditsSpent?: number;
};
export type OwnQueueSnapshot = Omit<PublicQueueSnapshot, "items"> & { items: readonly PaidQueueItem[] };

const CASH_FORECAST_TICKS = 360;
const IMMINENT_CONTACT_TICKS = 180;
const MIN_PRODUCTION_TICKS = 54;
const VEHICLE_QUEUE_COMMAND_TICKS = 4;
// Smaller timing gains are within one campaign reassessment and uncertain exit time.
const MIN_DEFENSE_ADVANCE_TICKS = 24;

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

/** Compare the two orders using own authoritative payments and the currently ready factory budget. */
export function shouldSwitchCampaignVehicle(
    game: GameApi, player: PlayerData, queue: OwnQueueSnapshot, response: TechnoRules, asset: Vector2,
    contactEta: number, competingCosts: number, incomePerTick: number, groundSurvival: boolean,
): boolean {
    const head = queue.items[0];
    // Cancelling one of several copies removes a tail item and may never free the head.
    if (!head || queue.items.length !== 1 || head.quantity !== 1 || player.power?.isLowPower) return false;
    const { creditsEach, creditsSpent } = head;
    if (typeof creditsEach !== "number" || !Number.isFinite(creditsEach) || creditsEach <= 0 ||
        typeof creditsSpent !== "number" || !Number.isFinite(creditsSpent) || creditsSpent < 0 || creditsSpent >= creditsEach) return false;

    const rules = game.getGeneralRules?.();
    const tickRate = game.getBaseTickRate?.();
    const factories = game.getVisibleUnits(player.name, "self", rule => rule.weaponsFactory)
        .map(id => game.getUnitData(id)).filter(isObservedLivingUnit)
        .filter(unit => Number(unit.buildStatus) === BuildStatus.Ready && unit.isPoweredOn !== false);
    if (!rules || !Number.isFinite(tickRate) || tickRate <= 0 || !Number.isFinite(rules.buildSpeed) || rules.buildSpeed <= 0 ||
        !Number.isFinite(rules.multipleFactory) || rules.multipleFactory <= 0 || !factories.length ||
        factories.some(factory => !factory.tile || !factory.foundation) ||
        !Number.isFinite(response.speed) || response.speed <= 0 || !Number.isFinite(response.cost) || response.cost <= 0 ||
        !Number.isFinite(response.buildTimeMultiplier) || response.buildTimeMultiplier <= 0 ||
        !Number.isFinite(head.rules.buildTimeMultiplier) || head.rules.buildTimeMultiplier <= 0) return false;

    const timePerCredit = 60 * rules.buildSpeed * tickRate / 1000 * Math.pow(rules.multipleFactory, factories.length - 1);
    const buildTicks = (cost: number, multiplier: number) => Math.max(MIN_PRODUCTION_TICKS,
        floorTo(cost * timePerCredit * multiplier, MIN_PRODUCTION_TICKS));
    const unpaid = creditsEach - creditsSpent;
    const headTicks = Math.ceil(buildTicks(creditsEach, head.rules.buildTimeMultiplier) * unpaid / creditsEach);
    const responseTicks = buildTicks(response.cost, response.buildTimeMultiplier);
    const factoryTravelTicks = Math.max(...factories.map(factory => {
        const exit = new Vector2(factory.tile.rx + factory.foundation.width,
            factory.tile.ry + Math.floor(factory.foundation.height / 2));
        return Math.ceil(exit.distanceTo(asset) * Coords.LEPTONS_PER_TILE / response.speed) +
            Math.ceil((factory.rules.deployTime ?? 0) * 60 * tickRate);
    }));
    const cash = player.credits - competingCosts;
    const fundingTicks = (cost: number, available: number) => available >= cost ? 0 :
        incomePerTick > 0 ? Math.ceil((cost - available) / incomePerTick) : Infinity;
    // This forecast waits for conservative funding before counting the build. It does not assume another queue will pause.
    const finishThenRespond = fundingTicks(unpaid + response.cost, cash) + headTicks + responseTicks + factoryTravelTicks;
    const switchThenRespond = fundingTicks(response.cost, cash + creditsSpent) + VEHICLE_QUEUE_COMMAND_TICKS + responseTicks + factoryTravelTicks;
    if (!Number.isFinite(switchThenRespond) || finishThenRespond - switchThenRespond < MIN_DEFENSE_ADVANCE_TICKS) return false;
    if (switchThenRespond <= contactEta) return finishThenRespond > contactEta;
    // A ground collapse still benefits from a materially earlier and funded response once contact is unavoidable.
    return groundSurvival && switchThenRespond <= contactEta + CASH_FORECAST_TICKS;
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
