import { BuildStatus } from "@/game/gameobject/Building";
import { sp } from "../../strategy/params";
import {
    ActionsApi,
    GameApi,
    PlayerData,
    ProductionApi,
    QueueStatus,
    QueueType,
    TechnoRules,
    UnitData,
    Vector2,
} from "../../../game-api";
import { GlobalThreat } from "../threat/threat";
import { BUILDING_NAME_TO_RULES, TechnoRulesWithPriority, getDefaultPlacementLocation } from "./buildingRules";
import { SupabotContext } from "../common/context";
import { isObservedLivingUnit } from "../common/observedUnit";
import { UnitRequest } from "../mission/missionController";
import { countCoreTanks, hasEstablishedEconomy, NATIONAL_SUPPORT_LIMITS, readStrategicSituation } from "../../strategy/nationalComposition";
import { evaluateOpponentDoctrine } from "../common/opponentDoctrine";
import { getEnemyMovementSummary } from "../common/enemyIntel";
import { isMirrorRace } from "./economyPlan";
import { BASE_RESERVE_CONSCRIPT_PRIORITY, getBasicInfantryBudget, isSovietCountry } from "../../strategy/basicInfantryBudget";
import { isHoldingHeistBunker } from "../mission/missions/armoredHeistMission";
import { getOpeningAirBudget } from "../../strategy/openingAirBudget";
import type { BrutalCampaignPlan, CampaignDevelopment } from "../../strategy/campaignPlan";
import { applyOperatingCashBandToRequests, applySurplusStructureStreamAndGovernor, canStreamStructureQueue, getAlliedGiSupportRequest, getAlliedRocketeerSupportRequest,
    getEmergencyAntiAirRequest, getHighScalingMinerPriority, getTechHeavyVehicleRequest, injectBrutalRefineryBoomRequest, isCashBandDiscretionaryOrder,
    isConfirmedPassiveOpponent, isOperatingCashBandActive, manageSmartBuildingRepairs, shouldCapMidGameDogs, shouldHoldBootstrapTankForDevelopment, shouldStreamEssentialThirdMiner } from "./brutalEconomyBoost";
import { admitCampaignProduction, CAMPAIGN_QUEUES, canFundCampaignDevelopment, isImminentCampaignContact, remainingQueueCost, shouldSwitchCampaignVehicle, type CampaignQueueSpend, type OwnQueueSnapshot } from "./campaignProductionBudget";
import { isDemandManagedPowerPlant } from "./powerPlant";
import { BUDGET_PRIORITY, computeBrutalBudget, type BrutalBudgetPlan } from "../../strategy/brutalBudgetPlanner";

export const QUEUES = CAMPAIGN_QUEUES;

function isBuildingQueue(queueType: QueueType): boolean {
    return queueType === QueueType.Structures || queueType === QueueType.Armory;
}

export const queueTypeToName = (queue: QueueType) => {
    switch (queue) {
        case QueueType.Structures:
            return "Structures";
        case QueueType.Armory:
            return "Armory";
        case QueueType.Infantry:
            return "Infantry";
        case QueueType.Vehicles:
            return "Vehicles";
        case QueueType.Aircrafts:
            return "Aircrafts";
        case QueueType.Ships:
            return "Ships";
        default:
            return "Unknown";
    }
};

type QueueState = {
    queue: QueueType;
    /** sorted in ascending order (last item is the topItem) */
    items: TechnoRulesWithPriority[];
    topItem: TechnoRulesWithPriority | undefined;
};

interface CampaignQueueOrder {
    snapshot: OwnQueueSnapshot;
    decision?: TechnoRulesWithPriority;
    admitted: boolean;
    replaceForDefense: boolean;
    /** Budget-brain miner shortfall: dequeue the income-trickled active head so the replacement miner can start. */
    replaceForBudgetMiner?: boolean;
    holdForFunding?: boolean;
}

const CORE_VEHICLES = new Set(["MTNK", "HTNK", "MGTK", "APOC", "SREF", "TNKD", "TTNK"]);
const AIR_COUNTERS = new Set(["FV", "HTK"]);
const TECH_LAB_STRUCTURES = new Set(["GATECH", "NATECH", "GASPYSAT"]);
const ADVANCED_STRUCTURES = new Set(["GATECH", "NATECH", "GASPYSAT", "NAMISL", "NAIRON", "GAWEAT", "GACHRO"]);

const REPAIR_CHECK_INTERVAL = 30;
const PLACEMENT_FAILURE_RETRY_THRESHOLD = 3;
const PLACEMENT_FAILURE_CANCEL_THRESHOLD = 10;

function canFireAtAircraft(game: GameApi, unit: TechnoRules): boolean {
    return [unit.primary, unit.secondary].some(name => {
        const weapon = name && game.rulesApi?.getWeapon?.(name);
        return weapon && weapon.damage > 0 && !weapon.neverUse && game.rulesApi.getProjectile?.(weapon.projectile)?.isAntiAir;
    });
}

function getQueuePlacementFallback(game: GameApi, player: PlayerData, building: TechnoRules) {
    const conYards = game.getVisibleUnits(player.name, "self", rules => rules.constructionYard);
    const yardTile = conYards.length > 0 ? game.getUnitData(conYards[0])?.tile : undefined;
    const center = yardTile ? new Vector2(yardTile.rx, yardTile.ry) : player.startLocation;
    return getDefaultPlacementLocation(game, player, center, building);
}

export class QueueController {
    private queueStates: QueueState[] = [];
    private recoverySupportHeld = false;
    private lastVehicleStartName?: string;
    private lastRepairCheckAt = 0;
    private lastEmergencySaleAt = -9999;
    private airResponseUntil = -Infinity;
    private airResponseTarget = 0;
    private alliedAirMemory = { until: -Infinity, target: 0 };
    private placementFailures: Map<string, number> = new Map();

    constructor() {}

    public onAiUpdate(
        context: SupabotContext,
        threatCache: GlobalThreat | null,
        unitTypeRequests: Map<string, UnitRequest>,
        logger: (message: string) => void,
    ) {
        const { game, player } = context;
        const { production: productionApi, actions: actionsApi } = player;
        const playerData = game.getPlayerData(player.name);
        const campaign = context.difficulty === "brutal" && context.campaign?.intent !== "opening" ? context.campaign : undefined;
        // Economic units do not belong to combat missions. Keep a separate request
        // so losing miners cannot permanently starve an otherwise healthy base.
        const requests = new Map(unitTypeRequests);
        const cappedSupport = new Set<string>();
        if (context.difficulty === "brutal") {
            for (const name of ["E1", "E2"]) {
                // Armor and reactive machineguns replace paid basic infantry in the tank opening,
                // except bounded urban-garrison recruits when neutral occupiable buildings exist.
                if (sp(game, player.name, 'assault.tankOpening') === 1) {
                    requests.delete(name);
                    continue;
                }
                const count = game.getVisibleUnits(player.name, "self", rules => rules.name === name).length;
                const openingRequest = game.getCurrentTick() < sp(game, player.name, 'production.infantryOpeningEndTick') && (requests.get(name)?.priority ?? 0) >= sp(game, player.name, 'production.infantryOpeningPriority');
                const limit = openingRequest ? (name === "E2" ? sp(game, player.name, 'production.sovietOpeningInfantryCap') : sp(game, player.name, 'production.alliedOpeningInfantryCap')) : getBasicInfantryBudget(name, context.difficulty).total;
                if (count >= limit) requests.delete(name);
            }
            // Before War Factory is established, never let basic foot infantry starve the refinery and factory
            const factories = game.getVisibleUnits(player.name, "self", rules => rules.weaponsFactory).length;
            const openingRequest = game.getCurrentTick() < sp(game, player.name, 'production.infantryOpeningEndTick') && ["E1", "E2"].some(name => (requests.get(name)?.priority ?? 0) >= sp(game, player.name, 'production.infantryOpeningPriority'));
            if (factories === 0 && !openingRequest) {
                const start = playerData.startLocation;
                const hasHomeThreat = !start || game.getVisibleUnits(player.name, "enemy", rules => rules.isSelectableCombatant && !rules.harvester)
                    .some(id => {
                        const unit = game.getUnitData(id);
                        if (!unit?.tile) return true;
                        return (unit.tile.rx - start.x) ** 2 + (unit.tile.ry - start.y) ** 2 <= sp(game, player.name, 'pressure.preFactoryGuardRadius') ** 2;
                    });
                if (!hasHomeThreat) {
                    requests.delete("E1");
                    requests.delete("E2");
                }
            }
            for (const [name, cap] of Object.entries(NATIONAL_SUPPORT_LIMITS)) {
                if (game.getVisibleUnits(player.name, "self", rules => rules.name === name).length >= cap) {
                    requests.delete(name);
                    cappedSupport.add(name);
                }
            }
        }
        const vehicleOptions = productionApi.getAvailableObjects(QueueType.Vehicles);
        for (const option of vehicleOptions) {
            if (!option.harvester) continue;
            const logic = BUILDING_NAME_TO_RULES.get(option.name);
            if (!logic) continue;
            if (context.difficulty === "brutal" && game.getVisibleUnits(player.name, "self", rules => rules.harvester).length > 0 &&
                game.getVisibleUnits(player.name, "self", rules => rules.refinery).length <= 1 &&
                !productionApi.getQueueData(QueueType.Vehicles).items.some(item => item.rules.name === option.name) &&
                (productionApi.getQueueData(QueueType.Structures).items.some(item =>
                    item.rules.refinery && item.rules.freeUnit === option.name) ||
                 productionApi.getAvailableObjects(QueueType.Structures).some(rules =>
                    rules.refinery && rules.freeUnit === option.name && (requests.get(rules.name)?.priority ?? 0) > 0))) continue;
            let priority = logic.getPriority(game, playerData, option, threatCache, context.difficulty);
            if (context.difficulty === "brutal") {
                const minerIds = game.getVisibleUnits(player.name, "self", rules => rules.harvester);
                const miners = minerIds.length;
                const refineries = game.getVisibleUnits(player.name, "self", rules => rules.refinery).length;
                const tick = game.getCurrentTick();
                const situation = readStrategicSituation(game, playerData);
                const core = countCoreTanks(situation);
                const thirdMinerDualRefineryCoreCount = sp(game, player.name, 'economy.thirdMinerDualRefineryCoreCount');
                // Protect the next Grizzly from an unfunded third miner in a nearby ground opening.
                if (option.name === "CMIN" && miners === 2 && refineries === 2 && situation.own.MTNK === thirdMinerDualRefineryCoreCount &&
                    !isSovietCountry(situation.country) && productionApi.getQueueData(QueueType.Vehicles).status === QueueStatus.Idle) {
                    const grizzly = vehicleOptions.find(rules => rules.name === "MTNK");
                    if (grizzly && playerData.credits < option.cost + grizzly.cost &&
                        minerIds.every(id => isObservedLivingUnit(game.getUnitData?.(id))) &&
                        getOpeningAirBudget(game, playerData) > 2 && !isConfirmedPassiveOpponent(game, playerData)) {
                        requests.delete(option.name);
                        continue;
                    }
                }
                const hasOreFields = !game.mapApi?.getAllTilesResourceData || (game.mapApi.getAllTilesResourceData()?.some(r =>
                    (r.ore > 0 || r.gems > 0) && (!game.mapApi.isVisibleTile || game.mapApi.isVisibleTile(r.tile, playerData.name))
                ) ?? true);
                const intruders = game.getVisibleUnits(player.name, "enemy", option => option.isSelectableCombatant && !option.harvester)
                    .map(id => game.getUnitData?.(id) ?? game.getGameObjectData?.(id)).filter((unit): unit is UnitData => !!unit &&
                        (unit.tile.rx - playerData.startLocation.x) ** 2 + (unit.tile.ry - playerData.startLocation.y) ** 2 <= sp(game, player.name, 'pressure.minerSiegeRadius') ** 2);
                const baseUnderSiege = intruders.length > 0;
                const minCoreBeforeMiner2 = isSovietCountry(playerData.country?.name) ? sp(game, player.name, 'production.secondMinerSovietCoreCount') : sp(game, player.name, 'production.secondMinerAlliedCoreCount');

                let minerPriority = 0;
                if (miners === 0) {
                    minerPriority = sp(game, player.name, 'economy.recoveryMinerPriority');
                } else if (miners < sp(game, player.name, 'economy.secondMinerCount') && core >= minCoreBeforeMiner2) {
                    minerPriority = sp(game, player.name, 'economy.secondMinerPriority');
                } else if (miners === sp(game, player.name, 'economy.thirdMinerPreviousCount') && !baseUnderSiege && hasOreFields && (core >= sp(game, player.name, 'economy.thirdMinerCoreCount') || (refineries >= 2 && core >= thirdMinerDualRefineryCoreCount))) {
                    minerPriority = sp(game, player.name, 'economy.thirdMinerPriority');
                } else if (miners === sp(game, player.name, 'economy.fourthMinerPreviousCount') && !baseUnderSiege && hasOreFields && (core >= sp(game, player.name, 'economy.fourthMinerCoreCount') || (refineries >= 2 && core >= sp(game, player.name, 'economy.fourthMinerDualRefineryCoreCount')))) {
                    minerPriority = sp(game, player.name, 'economy.fourthMinerPriority');
                }
                const minerCommitted = productionApi.getQueueData(QueueType.Vehicles).items.some(item => item.rules.name === option.name);
                minerPriority = Math.max(minerPriority, getHighScalingMinerPriority(game, playerData, miners, refineries, core, baseUnderSiege, hasOreFields, minerCommitted));
                // Allied miner booms donate the first-clash tank race in same-faction mirror games
                // (measured: the side that queues CMIN #3 at 3-5 tanks loses its armor, then the game).
                // Against any other opponent the tuned far/passive boom stays tuned on; replacement
                // miners (below 2) and Soviets (their boom is a measured win) keep their priority.
                if (this.alliedMirrorMinerHoldback(game, playerData)) minerPriority = 0;
                if (minerPriority > 0) {
                    priority = Math.max(priority, minerPriority);
                }
            }
            if (priority > (requests.get(option.name)?.priority ?? 0)) {
                requests.set(option.name, { priority, specificLocation: null });
            }
        }
        if (context.difficulty === "brutal") {
            const situation = readStrategicSituation(game, playerData);
            if (isSovietCountry(playerData.country?.name)) {
                const tick = game.getCurrentTick();
                if (situation.enemy.aircraft > 0) {
                    this.airResponseTarget = Math.max(this.airResponseTarget,
                        Math.min(sp(game, player.name, 'production.airResponseCap'), Math.max(sp(game, player.name, 'production.airResponseMinCount'), Math.ceil(situation.enemy.aircraft / sp(game, player.name, 'production.aircraftPerCounterFactor')))));
                    this.airResponseUntil = tick + sp(game, player.name, 'production.airResponseMemoryTicks');
                } else if (tick >= this.airResponseUntil) this.airResponseTarget = 0;
                const aa = productionApi.getAvailableObjects(QueueType.Vehicles).find(option => option.name === "HTK");
                if (aa && (situation.own.HTK ?? 0) < this.airResponseTarget && (requests.get(aa.name)?.priority ?? 0) < sp(game, player.name, 'production.airResponsePriority')) {
                    // Visible air pressure needs actual counters before another
                    // miner is sent out. Retain the observation briefly across fog.
                    requests.set(aa.name, { priority: sp(game, player.name, 'production.emergencyArmorPriority'), specificLocation: null });
                }
            }
            const emergencyAa = getEmergencyAntiAirRequest(game, playerData, productionApi.getAvailableObjects(QueueType.Vehicles), this.alliedAirMemory);
            if (emergencyAa && (requests.get(emergencyAa.name)?.priority ?? 0) < emergencyAa.priority) {
                requests.set(emergencyAa.name, { priority: emergencyAa.priority, specificLocation: null });
            }
            const infItems = productionApi.getQueueData(QueueType.Infantry).items;
            const rocketeerSupport = getAlliedRocketeerSupportRequest(game, playerData, productionApi.getAvailableObjects(QueueType.Infantry), infItems.some(i => i.rules.name === "JUMPJET"));
            if (rocketeerSupport && (requests.get(rocketeerSupport.name)?.priority ?? 0) < rocketeerSupport.priority) {
                requests.set(rocketeerSupport.name, { priority: rocketeerSupport.priority, specificLocation: null });
            }
            const giSupport = getAlliedGiSupportRequest(game, playerData, productionApi.getAvailableObjects(QueueType.Infantry), infItems.some(i => i.rules.name === "E1"));
            if (giSupport && (requests.get(giSupport.name)?.priority ?? 0) < giSupport.priority) {
                requests.set(giSupport.name, { priority: giSupport.priority, specificLocation: null });
            }
            injectBrutalRefineryBoomRequest(game, playerData, productionApi, requests);
            for (const dogName of ["DOG", "ADOG"]) {
                if (shouldCapMidGameDogs(game, player.name, dogName)) {
                    requests.delete(dogName);
                }
            }
            if (situation.harvesters >= 2 && situation.enemy.infantry >= sp(game, player.name, 'production.infantryResponseCount') &&
                (situation.own.MTNK ?? 0) + (situation.own.HTNK ?? 0) < Math.min(sp(game, player.name, 'production.infantryResponseArmorCap'), Math.max(sp(game, player.name, 'production.infantryResponseArmorMinCount'), Math.ceil(situation.enemy.infantry / sp(game, player.name, 'production.infantryPerArmorFactor'))))) {
                const tank = productionApi.getAvailableObjects(QueueType.Vehicles).find(option => option.name === "MTNK" || option.name === "HTNK");
                if (tank) requests.set(tank.name, { priority: sp(game, player.name, 'production.emergencyArmorPriority'), specificLocation: null });
            }
            if (situation.harvesters >= 1) {
                const core = countCoreTanks(situation);
                const tankName = isSovietCountry(playerData.country?.name) ? "HTNK" : "MTNK";
                const tank = productionApi.getAvailableObjects(QueueType.Vehicles).find(option => option.name === tankName);
                if (tank) {
                    const hasDualRefinery = (situation.own.NAREFN ?? 0) + (situation.own.GAREFN ?? 0) >= 2;
                    if ((core < 1 && situation.harvesters >= 1) || (core < sp(game, player.name, 'production.initialCoreTankCount') && (situation.harvesters >= 2 || hasDualRefinery))) {
                        requests.set(tank.name, { priority: sp(game, player.name, 'production.initialCorePriority'), specificLocation: null });
                    } else if (core < sp(game, player.name, 'production.mediumCoreTankCount') && (requests.get(tank.name)?.priority ?? 0) < sp(game, player.name, 'production.mediumCorePriority')) {
                        requests.set(tank.name, { priority: sp(game, player.name, 'production.mediumCorePriority'), specificLocation: null });
                    } else if (core < sp(game, player.name, 'production.largeCoreTankCount') && (requests.get(tank.name)?.priority ?? 0) < sp(game, player.name, 'production.largeCorePriority')) {
                        requests.set(tank.name, { priority: sp(game, player.name, 'production.largeCorePriority'), specificLocation: null });
                    } else if ((requests.get(tank.name)?.priority ?? 0) < sp(game, player.name, 'production.overflowCorePriority')) {
                        requests.set(tank.name, { priority: sp(game, player.name, 'production.overflowCorePriority'), specificLocation: null });
                    }
                }
                const activeVehName = productionApi.getQueueData(QueueType.Vehicles).items[0]?.rules.name;
                const techHeavy = getTechHeavyVehicleRequest(game, playerData, productionApi.getAvailableObjects(QueueType.Vehicles), activeVehName);
                if (techHeavy && (requests.get(techHeavy.name)?.priority ?? 0) < techHeavy.priority) {
                    requests.set(techHeavy.name, { priority: techHeavy.priority, specificLocation: null });
                }
            }
            if (!campaign) applyOperatingCashBandToRequests(game, playerData, productionApi, requests);
        }
        // Central budget brain (`发展发展和发展`): owns the next structure/vehicle start while
        // no defense is being scheduled, pausing discretionary armor so miner/building gaps get fed.
        const budgetPlan = context.difficulty === "brutal" ? computeBrutalBudget(context, campaign, { lastVehicleStartName: this.lastVehicleStartName }) : undefined;
        if (budgetPlan?.vehiclesName) {
            // Never pre-empt a live non-budget build; the request lands exactly when the line frees up.
            const head = productionApi.getQueueData(QueueType.Vehicles).items[0];
            if (productionApi.getQueueData(QueueType.Vehicles).status === QueueStatus.Idle || head?.rules.name === budgetPlan.vehiclesName) {
                requests.set(budgetPlan.vehiclesName, { priority: BUDGET_PRIORITY, specificLocation: null });
            }
        }
        if (budgetPlan?.structuresName) {
            requests.set(budgetPlan.structuresName, { priority: BUDGET_PRIORITY, specificLocation: null });
        }
        // Allied-vs-Soviet prism line (`敌多一台, 光棱来兜`): once known enemy armor exceeds ours and
        // their main ball is rolling toward us, build the prism tower through the armory stream —
        // since rhinos out-punch grizzlies, the only fight we win is the one from behind the wall.
        // Mirrors never fund this (measured: attrition games starve the mirror tank line dry).
        {
            const sovietSelf = isSovietCountry(playerData.country?.name);
            const mirrorRace = isMirrorRace(game, playerData);
            const ownNow = readStrategicSituation(game, playerData);
            const radarOwned = ((ownNow.own.AMRADR ?? 0) + (ownNow.own.GAAIRC ?? 0) + (ownNow.own.GASPYSAT ?? 0)) > 0;
            const prismAdvanceBall = !mirrorRace && !!playerData.startLocation && !!game.getPlayers &&
                ((): boolean => {
                    const ball = getEnemyMovementSummary(game, player.name).mainArmy;
                    return !!ball && ball.count >= 2 &&
                        ball.projectedPos.distanceTo(playerData.startLocation!) <= sp(game, player.name, 'pressure.armyApproachRadius');
                })();
            const enemyArmorKnown = game.getPlayers
                ? evaluateOpponentDoctrine(game, player.name).enemyTankCount
                : (ownNow.enemy.vehicles ?? 0);
            if (!sovietSelf && radarOwned && enemyArmorKnown >= countCoreTanks(ownNow) + 1 && prismAdvanceBall) {
                requests.set("ATESLA", { priority: Math.max(sp(game, player.name, 'economy.teslaPriority'), BUDGET_PRIORITY), specificLocation: null });
            }
        }
        this.queueStates = QUEUES.map((queueType) => {
            const options = productionApi.getAvailableObjects(queueType);
            const items = QueueController.getPrioritiesForBuildingOptions(options, requests);
            const topItem = items.length > 0 ? items[items.length - 1] : undefined;
            return {
                queue: queueType,
                items,
                // only if the top item has a  priority above zero
                topItem: topItem && topItem.priority > 0 ? topItem : undefined,
            };
        });
        const totalWeightAcrossQueues = this.queueStates
            .map((decision) => decision.topItem?.priority ?? 0)
            .reduce((pV, cV) => pV + cV, 0);
        const totalCostAcrossQueues = this.queueStates
            .map((decision) => decision.topItem?.unit.cost ?? 0)
            .reduce((pV, cV) => pV + cV, 0);
        const reserveRecruit = this.getSovietReserveRecruit(context, playerData, unitTypeRequests.get("E2"));
        const campaignOrders = campaign && this.planCampaignQueues(context, campaign, playerData, vehicleOptions, requests, reserveRecruit, budgetPlan);

        this.queueStates.forEach((decision) => {
            const campaignOrder = campaignOrders?.get(decision.queue);
            this.updateBuildQueue(
                game,
                productionApi,
                actionsApi,
                playerData,
                threatCache,
                requests,
                decision.queue,
                campaignOrder ? campaignOrder.decision : decision.topItem ?? (decision.queue === QueueType.Infantry ? reserveRecruit : undefined),
                totalWeightAcrossQueues,
                totalCostAcrossQueues,
                logger,
                cappedSupport,
                context.difficulty,
                campaignOrder,
            );
        });

        if (playerData.credits > 0 && game.getCurrentTick() > this.lastRepairCheckAt + REPAIR_CHECK_INTERVAL) {
            if (context.difficulty === "brutal") {
                manageSmartBuildingRepairs(game, playerData, productionApi, actionsApi);
            } else {
                game.getVisibleUnits(playerData.name, "self", (r) => r.repairable).forEach((unitId) => {
                    const unit = game.getUnitData(unitId);
                    if (!unit || !unit.hitPoints || !unit.maxHitPoints || unit.hasWrenchRepair) {
                        return;
                    }
                    if (unit.hitPoints < unit.maxHitPoints) {
                        actionsApi.toggleRepairWrench(unitId);
                    }
                });
            }
            this.lastRepairCheckAt = game.getCurrentTick();
        }

        // Emergency salvage: if we have 0 harvesters or 0 refineries and cannot afford replacement (< 800 credits),
        // sell non-essential auxiliary structures (tech lab, radar, or static defense) to recover cash.
        const tick = game.getCurrentTick();
        if (context.difficulty === "brutal" && playerData.credits < sp(game, player.name, 'economy.emergencySaleCredits') && tick > this.lastEmergencySaleAt + sp(game, player.name, 'economy.emergencySaleCooldownTicks')) {
            const situation = readStrategicSituation(game, playerData);
            const needsEmergencyCash = situation.harvesters === 0 || ((situation.own.NAREFN ?? 0) + (situation.own.GAREFN ?? 0) === 0);
            if (needsEmergencyCash) {
                const auxiliaryRules = (r: TechnoRules) =>
                    ["NATECH", "GATECH", "NARADR", "AMRADR", "GAAIRC"].includes(r.name) ||
                    ((r.name === "NALASR" || r.name === "GAPILL") && situation.harvesters === 0);
                const candidates = game.getVisibleUnits(playerData.name, "self", auxiliaryRules);
                if (candidates.length > 0) {
                    const sellId = candidates[0];
                    logger(`Emergency cash liquidation: selling building ${sellId} to break deadlock`);
                    actionsApi.sellBuilding?.(sellId);
                    this.lastEmergencySaleAt = tick;
                }
            }
        }
    }

    /** Allied miner booms donate the first-clash tank race in same-faction mirror games
     * (measured: the side that queues CMIN #3 at 3-5 tanks loses its armor, then the game).
     * Mirrors of any other faction, replacement miners (below 2) and every Soviet boom stay on.
     * After the first-clash window the boom unlocks again: staying at two miners loses mirrors
     * to the baseline's ungated boom in the long war of attrition (measured big-map autopsy). */
    private alliedMirrorMinerHoldback(game: GameApi, playerData: PlayerData): boolean {
        return !isSovietCountry(playerData.country?.name) &&
            game.getCurrentTick() < sp(game, playerData.name, 'assault.lateGameTick') &&
            !!game.getPlayers?.()?.some(name => name !== playerData.name &&
                !game.areAlliedPlayers(playerData.name, name) && !isSovietCountry(game.getPlayerData(name).country?.name)) &&
            readStrategicSituation(game, playerData).harvesters >= sp(game, playerData.name, 'economy.secondMinerCount') &&
            countCoreTanks(readStrategicSituation(game, playerData)) < sp(game, playerData.name, 'economy.fourthMinerCoreCount');
    }

    private planCampaignQueues(
        context: SupabotContext, campaign: BrutalCampaignPlan, playerData: PlayerData,
        vehicleOptions: TechnoRules[], requests: ReadonlyMap<string, UnitRequest>, reserveRecruit?: TechnoRulesWithPriority,
        budgetPlan?: BrutalBudgetPlan,
    ): Map<QueueType, CampaignQueueOrder> {
        const { game, player } = context;
        const situation = readStrategicSituation(game, playerData);
        const refineries = (situation.own.GAREFN ?? 0) + (situation.own.NAREFN ?? 0);
        const factories = (situation.own.GAWEAP ?? 0) + (situation.own.NAWEAP ?? 0);
        const soviet = isSovietCountry(situation.country);
        const alliedMirrorMinerHoldback = this.alliedMirrorMinerHoldback(game, playerData);
        const tankName = soviet ? "HTNK" : "MTNK";
        const tank = vehicleOptions.find(rule => rule.name === tankName);
        const tankPriority = tank ? requests.get(tank.name)?.priority ?? 0 : 0;
        const fallbackTank = tank && tankPriority > 0 ? { unit: tank, priority: tankPriority } : undefined;

        const holding = campaign.intent === "defend" || campaign.intent === "recover";
        const unlockThirdMinerStream = shouldStreamEssentialThirdMiner(
            game, playerData, refineries, factories, situation.harvesters, countCoreTanks(situation), holding, !!campaign.homeThreat,
        );
        const developmentOf = (unit: TechnoRules): CampaignDevelopment | undefined => {
            if (unit.harvester && situation.harvesters >= 2 && !unlockThirdMinerStream) return "miner";
            if (unit.refinery && refineries >= 2) return "refinery";
            if (unit.weaponsFactory && factories > 0) return "factory";
            if (TECH_LAB_STRUCTURES.has(unit.name)) return "tech";
        };
        const contact = holding && isImminentCampaignContact(campaign.homeThreat?.eta) ? campaign.homeThreat : undefined;
        const counter = contact && contact.air > 0 ? vehicleOptions.find(rule => rule.name === (soviet ? "HTK" : "FV")) : undefined;
        const localCounterRadius = sp(game, player.name, 'defense.armedBaseIntruderRadius');
        const localDefense = contact ? game.getVisibleUnits(player.name, "self", rule => AIR_COUNTERS.has(rule.name) || CORE_VEHICLES.has(rule.name))
            .map(id => game.getUnitData(id)).filter(isObservedLivingUnit)
            .filter(unit => unit.tile && new Vector2(unit.tile.rx, unit.tile.ry).distanceToSquared(contact.asset) <= localCounterRadius ** 2) : [];
        const localCounters = localDefense.filter(unit => AIR_COUNTERS.has(unit.name)).length;
        const emergency = contact && (counter && localCounters < contact.air ? counter : contact.ground > 0 ? tank : undefined);
        const emergencyPriority = sp(game, player.name, 'production.emergencyArmorPriority');
        const emergencyRole = emergency && (AIR_COUNTERS.has(emergency.name) ? AIR_COUNTERS : CORE_VEHICLES);
        const groundSurvival = contact && contact.ground >= 2 && emergencyRole === CORE_VEHICLES &&
            localDefense.filter(unit => CORE_VEHICLES.has(unit.name)).length < 2;
        const snapshots = new Map(this.queueStates.map(({ queue }) => [queue, player.production.getQueueData(queue)]));
        const structures = snapshots.get(QueueType.Structures)!;
        const infantrySnapshot = snapshots.get(QueueType.Infantry)!;
        this.recoverySupportHeld &&= infantrySnapshot.status === QueueStatus.OnHold && infantrySnapshot.items[0]?.rules.name === "JUMPJET";
        const replacement = structures.items[0]?.rules ?? (structures.status === QueueStatus.Idle
            ? this.queueStates.find(state => state.queue === QueueType.Structures)?.topItem?.unit : undefined);
        const rebuildingFactory = campaign.intent === "recover" && !factories && replacement?.weaponsFactory;
        // Native availability hides tanks until their producer is back. Use the
        // public rule for the reserve only; the build request still needs a factory.
        const firstArmorReserve = rebuildingFactory ? game.rulesApi?.vehicleRules?.get(tankName)?.cost ?? 0 : 0;
        let cashBand = shouldHoldBootstrapTankForDevelopment(
            game,
            playerData,
            campaign.intent,
            !!campaign.homeThreat,
            campaign.incomePerTick,
            structures.status === QueueStatus.Idle,
            campaign.development,
            tank?.cost,
        );
        if (!holding && !campaign.homeThreat && !playerData.power?.isLowPower && campaign.incomePerTick > 0) {
            const outstanding = [...snapshots.values()].reduce((total, snapshot) => total + remainingQueueCost(snapshot), 0);
            if (isOperatingCashBandActive(game, playerData, playerData.credits - outstanding)) {
                const ready = game.getVisibleUnits(player.name, "self", rule => rule.refinery || rule.weaponsFactory)
                    .map(id => game.getUnitData(id)).filter(isObservedLivingUnit)
                    .filter(unit => Number(unit.buildStatus) === BuildStatus.Ready && unit.isPoweredOn !== false);
                cashBand = ready.filter(unit => unit.rules.refinery).length >= 2 && ready.filter(unit => unit.rules.weaponsFactory).length >= 2;
            }
        }

        const orders = new Map<QueueType, CampaignQueueOrder>();
        const spends: CampaignQueueSpend[] = [];
        let chosenMiner: CampaignQueueSpend | undefined;
        for (const state of this.queueStates) {
            const { queue, topItem } = state;
            const snapshot = snapshots.get(queue)!;
            const head = snapshot.items[0]?.rules as TechnoRules | undefined;
            let decision = topItem ?? (queue === QueueType.Infantry ? reserveRecruit : undefined);
            if (queue === QueueType.Infantry && head && this.recoverySupportHeld) {
                decision = { unit: head, priority: Math.max(1, requests.get(head.name)?.priority ?? 0) };
            }
            let replaceForDefense = false;
            const committedMiner = head?.harvester && refineries > 0 &&
                (situation.harvesters <= sp(game, player.name, 'economy.thirdMinerPreviousCount') || campaign.development === "miner");
            if (queue === QueueType.Vehicles && emergency && contact) {
                if (head && emergencyRole?.has(head.name)) decision = { unit: head, priority: emergencyPriority };
                else {
                    const groundCommitment = head && CORE_VEHICLES.has(head.name) && contact.ground > 0 && contact.air === 1;
                    if (head && !groundCommitment && (snapshot.status === QueueStatus.Active || snapshot.status === QueueStatus.OnHold)) {
                        const competingCosts = this.queueStates.reduce((cost, entry) => entry.queue === QueueType.Vehicles ? cost :
                            cost + remainingQueueCost(snapshots.get(entry.queue)!), 0);
                        replaceForDefense = shouldSwitchCampaignVehicle(game, playerData, snapshot, emergency,
                            contact.asset, contact.eta, competingCosts, campaign.incomePerTick, !!groundSurvival);
                    }
                    decision = !head || replaceForDefense ? { unit: emergency, priority: emergencyPriority } :
                        { unit: head, priority: Math.max(1, requests.get(head.name)?.priority ?? 0) };
                }
            } else if (queue === QueueType.Vehicles && head && committedMiner) {
                // The economic commitment outlives a short-lived mission or tank-count request.
                decision = { unit: head, priority: Math.max(requests.get(head.name)?.priority ?? 0,
                    sp(game, player.name, 'economy.thirdMinerPriority')) };
            } else if (queue === QueueType.Vehicles && head && (requests.get(head.name)?.priority ?? 0) > 0 &&
                (head.harvester || CORE_VEHICLES.has(head.name) || AIR_COUNTERS.has(head.name))) {
                decision = { unit: head, priority: requests.get(head.name)!.priority };
            } else if (queue === QueueType.Vehicles && !head && !holding && campaign.development === "miner") {
                const miner = vehicleOptions.find(rule => rule.name === (soviet ? "HARV" : "CMIN"));
                if (miner && situation.harvesters >= 2 && !alliedMirrorMinerHoldback) decision = { unit: miner, priority: sp(game, player.name, 'economy.thirdMinerPriority') };
            }

            const development = decision && developmentOf(decision.unit);
            const blockSecondMinerUnderAttack = !head && queue === QueueType.Vehicles && !!decision?.unit.harvester &&
                situation.harvesters >= 1 && holding && !!fallbackTank;
            if ((!head && development && (holding || development !== campaign.development)) || blockSecondMinerUnderAttack) {
                // A unit the budget brain just ordered stays committed; only free decisions fall back to defense.
                const budgetForced = budgetPlan && decision && (decision.unit.name === budgetPlan.vehiclesName ||
                    decision.unit.name === budgetPlan.structuresName) ? decision : undefined;
                decision = budgetForced ?? (queue === QueueType.Vehicles ? fallbackTank : undefined);
            }
            const unit = head ?? decision?.unit;
            const recoveryAirDefense = rebuildingFactory && queue === QueueType.Infantry && contact && contact.air > localCounters &&
                unit?.name === "JUMPJET" && canFireAtAircraft(game, unit);
            if (recoveryAirDefense && head) decision = { unit: head, priority: emergencyPriority };
            const imminentDefense = recoveryAirDefense || !!emergency && queue === QueueType.Vehicles && (!head || replaceForDefense || !!emergencyRole?.has(head.name)) ||
                queue === QueueType.Armory && !!contact && (decision?.priority ?? 0) >= emergencyPriority;
            const essential = unit && (CORE_VEHICLES.has(unit.name) || unit.harvester && (situation.harvesters < 2 || unlockThirdMinerStream) ||
                unit.refinery && (!refineries || (refineries < 2 && factories > 0)) || unit.weaponsFactory && !factories || unit.power > 0 && playerData.power?.isLowPower ||
                budgetPlan !== undefined && (unit.name === budgetPlan.structuresName || unit.name === budgetPlan.vehiclesName));
            const tier = imminentDefense ? "emergency" : essential ? "essential" : unit && developmentOf(unit) ? "development" : "support";
            const defer = cashBand && snapshot.status === QueueStatus.Idle && !imminentDefense && decision &&
                isCashBandDiscretionaryOrder(queue, decision.unit.name, decision.priority);
            const spend: CampaignQueueSpend = { queue, snapshot, priority: defer ? 0 : decision?.priority ?? 0,
                price: decision?.unit.cost ?? 0, tier,
                developmentForecastTicks: development === campaign.development ? campaign.developmentForecastTicks : undefined };
            if (!head && tier === "development" && queue === QueueType.Vehicles && fallbackTank) chosenMiner = spend;
            spends.push(spend);
            // Broke games trickle-pay an active tank for hundreds of ticks, so a budget-forced
            // replacement miner (`矿车断粮优先补`) can never see the queue idle. Dequeueing the
            // trickled head refunds what was paid and the idle queue starts the miner next cycle.
            const replaceForBudgetMiner = queue === QueueType.Vehicles && !!head && !!budgetPlan?.vehiclesName &&
                head.name !== budgetPlan.vehiclesName &&
                vehicleOptions.some(option => option.name === budgetPlan.vehiclesName && option.harvester) &&
                situation.harvesters < Math.max(2, refineries);
            orders.set(queue, { snapshot, decision, admitted: false, replaceForDefense, replaceForBudgetMiner });
        }
        const reserve = Math.max(campaign.reserveCredits, tank?.cost ?? 0, firstArmorReserve);
        let admitted = admitCampaignProduction(spends, playerData.credits, campaign.incomePerTick, reserve);
        // A replacement miner for a broken mining line (<2 harvesters) is essential survival
        // spending: swapping it for the next tank keeps the line unfunded forever. Let its
        // essential tier finance from the income stream instead of the tank reserve.
        // The same applies to a mirror mining line exhausted below the third ladder count in
        // the long attrition war (`衰竭的镜像矿线`).
        const exhaustedMirrorMinerLine = !isSovietCountry(playerData.country?.name) &&
            game.getCurrentTick() >= sp(game, playerData.name, 'assault.lateGameTick') &&
            !!game.getPlayers?.()?.some(name => name !== player.name && !game.areAlliedPlayers(player.name, name) &&
                !isSovietCountry(game.getPlayerData(name).country?.name)) &&
            situation.harvesters <= sp(game, playerData.name, 'economy.thirdMinerPreviousCount');
        const replacingBrokenMiner = (situation.harvesters < 2 || exhaustedMirrorMinerLine) && !!orders.get(QueueType.Vehicles)?.decision?.unit.harvester;
        if (chosenMiner && fallbackTank && !admitted.has(QueueType.Vehicles) && !replacingBrokenMiner &&
            (!cashBand || !isCashBandDiscretionaryOrder(QueueType.Vehicles, fallbackTank.unit.name, fallbackTank.priority))) {
            // Keep the next tank available when the selected investment cannot pay its floor.
            chosenMiner.priority = fallbackTank.priority;
            chosenMiner.price = fallbackTank.unit.cost;
            chosenMiner.tier = "essential";
            orders.get(QueueType.Vehicles)!.decision = fallbackTank;
            admitted = admitCampaignProduction(spends, playerData.credits, campaign.incomePerTick, reserve);
        }
        const infantry = orders.get(QueueType.Infantry);
        if (firstArmorReserve > 0 && infantry?.snapshot.status === QueueStatus.Active &&
            infantry.snapshot.items[0]?.rules.name === "JUMPJET" &&
            spends.find(spend => spend.queue === QueueType.Infantry)?.tier === "support" && remainingQueueCost(infantry.snapshot) > 0) {
            const outstanding = spends.reduce((total, spend) => total + remainingQueueCost(spend.snapshot), 0);
            if (playerData.credits < outstanding + reserve) {
                infantry.holdForFunding = true;
                this.recoverySupportHeld = true;
            }
        }
        const vehicle = orders.get(QueueType.Vehicles);
        if (contact && vehicle?.decision && emergencyRole?.has(vehicle.decision.unit.name) && !vehicle.replaceForDefense &&
            (vehicle.snapshot.status === QueueStatus.Active || admitted.has(QueueType.Vehicles))) {
            const unpaidVehicle = vehicle.snapshot.status === QueueStatus.Idle ? vehicle.decision.unit.cost : remainingQueueCost(vehicle.snapshot);
            const earlierPayment = spends.filter(spend => spend.queue < QueueType.Vehicles &&
                (spend.snapshot.status === QueueStatus.Active || admitted.has(spend.queue)))
                .map(spend => ({ spend, unpaid: spend.snapshot.status === QueueStatus.Idle ? spend.price : remainingQueueCost(spend.snapshot) }));
            const available = playerData.credits + campaign.incomePerTick * Math.max(0, contact.eta);
            let required = unpaidVehicle + earlierPayment.reduce((cost, item) => cost + item.unpaid, 0);
            if (unpaidVehicle > 0 && required > available) {
                const optionalHeads = earlierPayment.filter(({ spend, unpaid }) => {
                    const rules = spend.snapshot.items[0]?.rules;
                    return unpaid > 0 && spend.tier === "development" && rules &&
                        (rules.weaponsFactory || ADVANCED_STRUCTURES.has(rules.name) ||
                            rules.refinery && refineries >= 2 && situation.harvesters > 2 && campaign.intent !== "recover");
                }).sort((a, b) => a.spend.priority - b.spend.priority || a.spend.queue - b.spend.queue);
                for (const { spend, unpaid } of optionalHeads) {
                    orders.get(spend.queue)!.holdForFunding = true;
                    admitted.delete(spend.queue);
                    required -= unpaid;
                    if (required <= available) break;
                }
            }
        }
        if (campaign.intent === "develop" || campaign.intent === "press") {
            this.planPowerForApprovedBuildings(game, playerData, player.production, campaign.incomePerTick, reserve,
                !campaign.homeThreat, orders, spends, admitted);
        }
        applySurplusStructureStreamAndGovernor(
            game,
            playerData,
            player.production,
            campaign,
            this.queueStates,
            requests,
            orders,
            admitted,
            (rule) => getQueuePlacementFallback(game, playerData, rule),
        );
        for (const queue of admitted) orders.get(queue)!.admitted = true;
        return orders;
    }

    private planPowerForApprovedBuildings(
        game: GameApi, player: PlayerData, production: ProductionApi, incomePerTick: number, reserve: number,
        canDeferNewDefense: boolean, orders: Map<QueueType, CampaignQueueOrder>,
        spends: readonly CampaignQueueSpend[], admitted: Set<QueueType>,
    ): void {
        const structures = orders.get(QueueType.Structures)!;
        const power = player.power;
        if (!power || power.isLowPower || power.total <= 0) return;

        const armory = orders.get(QueueType.Armory)!;
        const spare = power.total - power.drain;
        // Existing Armory commitments finish on their original schedule. Placed loads already count in drain.
        const armoryDrain = canDeferNewDefense && armory.snapshot.status === QueueStatus.Idle && admitted.has(QueueType.Armory)
            ? Math.max(0, -(armory.decision?.unit.power ?? 0)) : 0;
        const armoryShortage = armoryDrain - spare;

        const approvedStructure = admitted.has(QueueType.Structures) ? structures.decision : undefined;
        if (structures.snapshot.status !== QueueStatus.Idle || (structures.decision?.unit.power ?? 0) > 0) {
            const head = structures.snapshot.items[0]?.rules as TechnoRules | undefined;
            const plant = head ?? approvedStructure?.unit;
            const buildingPlant = !!head && structures.snapshot.status === QueueStatus.Active;
            if (armoryShortage > 0 && plant && plant.power >= armoryShortage &&
                (buildingPlant || (structures.snapshot.status === QueueStatus.Ready || admitted.has(QueueType.Structures)) &&
                    getQueuePlacementFallback(game, player, plant))) {
                admitted.delete(QueueType.Armory);
            }
            return;
        }

        const structureDrain = Math.max(0, -(approvedStructure?.unit.power ?? 0));
        const shortage = structureDrain + armoryDrain - spare;
        if (!(shortage > 0)) return;

        const reservedPayments = spends.reduce((total, spend) => total + remainingQueueCost(spend.snapshot) +
            (spend.snapshot.status === QueueStatus.Idle && admitted.has(spend.queue) ? spend.price : 0), 0);
        const priority = Math.max(1, approvedStructure?.priority ?? 0, armoryDrain > 0 ? armory.decision?.priority ?? 0 : 0);
        for (const plant of production.getAvailableObjects(QueueType.Structures)) {
            if (!isDemandManagedPowerPlant(plant) || !(plant.power >= shortage) ||
                !canFundCampaignDevelopment(player.credits - reservedPayments, incomePerTick, plant.cost, reserve) ||
                !getQueuePlacementFallback(game, player, plant)) continue;
            // Reserve the approved load's budget but use the shared Structures slot for the plant first.
            structures.decision = { unit: plant, priority };
            admitted.add(QueueType.Structures);
            if (armoryShortage > 0) admitted.delete(QueueType.Armory);
            return;
        }
    }

    private getSovietReserveRecruit(context: SupabotContext, playerData: PlayerData, request?: UnitRequest): TechnoRulesWithPriority | undefined {
        const { game, player } = context;
        const production = player.production;
        if (context.difficulty !== "brutal" || !isSovietCountry(playerData.country?.name) ||
            request?.priority !== BASE_RESERVE_CONSCRIPT_PRIORITY || request.mission?.getUniqueName() !== "baseReserve" ||
            sp(game, player.name, 'assault.tankOpening') !== 1 ||
            game.getCurrentTick() < sp(game, player.name, 'assault.tankOpeningUntil') ||
            playerData.power?.isLowPower) return undefined;

        const situation = readStrategicSituation(game, playerData);
        if (!hasEstablishedEconomy(situation) || (situation.own.E2 ?? 0) >= getBasicInfantryBudget("E2", context.difficulty).reserve ||
            this.queueStates.some(state => state.queue === QueueType.Infantry && state.topItem) ||
            production.getQueueData(QueueType.Infantry).status !== QueueStatus.Idle) return undefined;

        const readyEconomy = game.getVisibleUnits(player.name, "self", rules => rules.refinery || rules.weaponsFactory)
            .map(id => game.getUnitData(id))
            .filter(isObservedLivingUnit)
            .filter(unit => Number(unit.buildStatus) === BuildStatus.Ready && unit.isPoweredOn !== false);
        if (!readyEconomy.some(unit => unit.rules.refinery) || !readyEconomy.some(unit => unit.rules.weaponsFactory)) return undefined;
        const unit = production.getAvailableObjects(QueueType.Infantry).find(rule => rule.name === "E2");
        if (!unit) return undefined;

        if (context.campaign && context.campaign.intent !== "opening") return { unit, priority: request.priority };

        // The public queue gives full costs and quantities. Keep room for both
        // the current queues and the usual next decisions before adding a recruit.
        const committedBudget = this.queueStates.reduce((total, state) => {
            const queued = production.getQueueData(state.queue);
            const queuedCost = queued.items.reduce((cost, item) => cost + item.rules.cost * item.quantity, 0);
            return total + Math.max(queuedCost, state.topItem?.unit.cost ?? 0);
        }, 0);
        return playerData.credits >= committedBudget + unit.cost ? { unit, priority: request.priority } : undefined;
    }

    private updateBuildQueue(
        game: GameApi,
        productionApi: ProductionApi,
        actionsApi: ActionsApi,
        playerData: PlayerData,
        threatCache: GlobalThreat | null,
        unitTypeRequests: Map<string, UnitRequest>,
        queueType: QueueType,
        decision: TechnoRulesWithPriority | undefined,
        totalWeightAcrossQueues: number,
        totalCostAcrossQueues: number,
        logger: (message: string) => void,
        cappedSupport: ReadonlySet<string>,
        difficulty?: "normal" | "brutal",
        campaignOrder?: CampaignQueueOrder,
    ): void {
        const myCredits = playerData.credits;
        // With five or six queues, every queue can fall below 25%. Always
        // let the highest-priority queue progress rather than holding all of them.
        const highestPriority = Math.max(0, ...this.queueStates.map(state => state.topItem?.priority ?? 0));
        const minimumPriority = highestPriority >= (difficulty === "brutal" ? sp(game, playerData.name, 'production.emergencyQueuePriorityThreshold') : 85) ? (difficulty === "brutal" ? sp(game, playerData.name, 'production.emergencyQueueMinimumPriority') : 60) : Math.min(totalWeightAcrossQueues * (difficulty === "brutal" ? sp(game, playerData.name, 'production.queueWeightRatio') : 0.25), highestPriority);

        const queueData = campaignOrder?.snapshot ?? productionApi.getQueueData(queueType);
        const currentItem = queueData.items[0];
        if (currentItem && cappedSupport.has(currentItem.rules.name)) {
            // Concurrent waves and decaying mission requests must not exceed
            // the global specialist cap once another factory delivers a unit.
            actionsApi.unqueueFromProduction(queueType, currentItem.rules.name, currentItem.rules.type, currentItem.quantity);
            return;
        }
        if (decision && currentItem && (campaignOrder?.replaceForDefense || campaignOrder?.replaceForBudgetMiner) &&
            (queueData.status === QueueStatus.Active || queueData.status === QueueStatus.OnHold)) {
            logger(`Dequeueing queue ${queueTypeToName(queueData.type)} unit ${currentItem.rules.name} because ${decision.unit.name} is the earlier funded ${campaignOrder?.replaceForDefense ? "defense response" : "miner shortfall replacement"}.`);
            actionsApi.unqueueFromProduction(queueType, currentItem.rules.name, currentItem.rules.type, 1);
            return;
        }
        if (campaignOrder?.holdForFunding) {
            if (queueData.status === QueueStatus.Active) actionsApi.pauseProduction(queueType);
            return;
        }
        if (queueData.status == QueueStatus.Idle) {
            this.placementFailures.clear();
            // Start building the decided item.
            const minStructurePrio = difficulty === "brutal" ? sp(game, playerData.name, 'production.affordableBuildingMinimumPriority') : 18;
            const canStreamBuilding = difficulty === "brutal" && isBuildingQueue(queueType) && decision !== undefined &&
                decision.priority >= minStructurePrio &&
                canStreamStructureQueue(game, playerData, decision.unit, myCredits, sp(game, playerData.name, 'production.buildingLiquidityCredits'));
            const canAffordBuilding = isBuildingQueue(queueType) && decision !== undefined && decision.priority >= minStructurePrio && myCredits >= decision.unit.cost + (difficulty === "brutal" ? sp(game, playerData.name, 'production.buildingCostMargin') : 400);
            if (decision !== undefined && (campaignOrder ? campaignOrder.admitted :
                canAffordBuilding || canStreamBuilding || !(totalCostAcrossQueues > myCredits && decision.priority < minimumPriority))) {
                logger(`Decision (${queueTypeToName(queueType)}): ${decision.unit.name}`);
                actionsApi.queueForProduction(queueType, decision.unit.name, decision.unit.type, 1);
                if (queueType === QueueType.Vehicles) this.lastVehicleStartName = decision.unit.name;
            }
        } else if (queueData.status == QueueStatus.Ready && queueData.items.length > 0) {
            if (isBuildingQueue(queueType)) {
                const readyUnit = queueData.items[0].rules;
                if (difficulty === "brutal" && isHoldingHeistBunker(game, playerData.name, readyUnit.name)) {
                    this.placementFailures.delete(readyUnit.name);
                    return;
                }
                const failures = this.placementFailures.get(readyUnit.name) ?? 0;
                this.placementFailures.set(readyUnit.name, failures + 1);

                // If too many failures, cancel the building to unblock the queue
                if (failures >= (difficulty === "brutal" ? sp(game, playerData.name, 'production.maxPlacementFailuresCap') : PLACEMENT_FAILURE_CANCEL_THRESHOLD)) {
                    logger(`Cancelling ready ${readyUnit.name} after ${failures} placement failures`);
                    actionsApi.unqueueFromProduction(queueType, readyUnit.name, readyUnit.type, 1);
                    this.placementFailures.delete(readyUnit.name);
                    return;
                }

                const currentRequest = unitTypeRequests.get(readyUnit.name);
                let placeX = currentRequest?.specificLocation?.x;
                let placeY = currentRequest?.specificLocation?.y;

                // Check if the suggested location is valid
                let canPlace = placeX !== undefined && placeY !== undefined &&
                    game.canPlaceBuilding(playerData.name, readyUnit.name, { rx: placeX, ry: placeY });

                if (!canPlace || failures >= (difficulty === "brutal" ? sp(game, playerData.name, 'production.placementRetryCount') : PLACEMENT_FAILURE_RETRY_THRESHOLD)) {
                    // After threshold, find an alternative placement location
                    const altLocation = getQueuePlacementFallback(game, playerData, readyUnit);
                    if (altLocation) {
                        logger(`Retrying ${readyUnit.name} at alternative location (${altLocation.rx},${altLocation.ry}) after ${failures} failures`);
                        placeX = altLocation.rx;
                        placeY = altLocation.ry;
                        canPlace = true;
                    } else {
                        logger(`Cannot find alternative location for ${readyUnit.name} (failure #${failures + 1})`);
                    }
                }

                if (canPlace && placeX !== undefined && placeY !== undefined) {
                    actionsApi.placeBuilding(readyUnit.name, placeX, placeY);
                }
                return;
            }
        } else if (queueData.status == QueueStatus.Active && queueData.items.length > 0 && decision != null) {
            this.placementFailures.clear();
            // Consider cancelling if something else is significantly higher priority than what is currently being produced.

            const currentProduction = queueData.items[0].rules;
            // Never unqueue buildings once active; only allow cancelling non-buildings for emergency priorities
            if (!isBuildingQueue(queueType) &&
                (decision.unit.name !== currentProduction.name || decision.unit.type !== currentProduction.type)) {
                // Changing our mind.
                const currentRequest = unitTypeRequests.get(currentProduction.name);
                const currentItemPriority = currentRequest ? currentRequest.priority : 0;
                const newItemPriority = decision.priority;
                // Only cancel if current item is explicitly obsolete/capped (0 priority) and new item is an emergency (>= 80),
                // or if new item is genuinely more than 2x higher priority than the active request.
                if (currentItemPriority === 0 ? newItemPriority >= (difficulty === "brutal" ? sp(game, playerData.name, 'production.obsoleteUnitReplacementPriority') : 80) : newItemPriority > currentItemPriority * (difficulty === "brutal" ? sp(game, playerData.name, 'production.unitReplacementPriorityFactor') : 2)) {
                    logger(
                        `Dequeueing queue ${queueTypeToName(queueData.type)} unit ${currentProduction.name} because ${
                            decision.unit.name
                        } has 2x higher priority.`,
                    );
                    actionsApi.unqueueFromProduction(queueData.type, currentProduction.name, currentProduction.type, 1);
                }
            } else {
                // Not changing our mind, but maybe other queues are more important for now.
                // Do not pause if we can easily afford this unit, or if it is an active military response
                const isVitalBuilding = isBuildingQueue(queueType) && currentProduction && (currentProduction.refinery || currentProduction.weaponsFactory);
                if (!campaignOrder && !isVitalBuilding && totalCostAcrossQueues > myCredits && myCredits < (isBuildingQueue(queueType) ? (difficulty === "brutal" ? sp(game, playerData.name, 'production.buildingLiquidityCredits') : 200) : decision.unit.cost) && decision.priority < minimumPriority) {
                    logger(
                        `Pausing queue ${queueTypeToName(queueData.type)} because weight is low (${
                            decision.priority
                        }/${totalWeightAcrossQueues})`,
                    );
                    actionsApi.pauseProduction(queueData.type);
                }
            }
        } else if (queueData.status == QueueStatus.OnHold) {
            const currentItem = queueData.items[0];
            const currentPriority = currentItem ? (unitTypeRequests.get(currentItem.rules.name)?.priority ?? 0) : 0;
            // Never cancel an in-progress building queue item; only cancel non-buildings whose priority dropped to 0
            if (currentItem && !isBuildingQueue(queueData.type) && currentPriority === 0 && (!decision || decision.priority === 0)) {
                logger(`Cancelling held ${currentItem.rules.name} in queue ${queueTypeToName(queueData.type)} because priority dropped to 0`);
                actionsApi.unqueueFromProduction(queueData.type, currentItem.rules.name, currentItem.rules.type, currentItem.quantity);
                return;
            }
            if (campaignOrder) {
                if (campaignOrder.admitted) actionsApi.resumeProduction(queueData.type);
                return;
            }
            // Consider resuming queue if priority is high relative to other queues or if we can afford this item.
            const affordable = isBuildingQueue(queueData.type) ? myCredits >= (difficulty === "brutal" ? sp(game, playerData.name, 'production.buildingLiquidityCredits') : 200) : (decision && myCredits >= decision.unit.cost);
            if (totalWeightAcrossQueues === 0 || myCredits >= totalCostAcrossQueues ||
                (decision && affordable && decision.priority >= (difficulty === "brutal" ? sp(game, playerData.name, 'production.minimumResumePriority') : 15))) {
                logger(`Resuming queue ${queueTypeToName(queueData.type)} because credits are high or item is affordable`);
                actionsApi.resumeProduction(queueData.type);
            } else if (decision && decision.priority >= minimumPriority) {
                logger(
                    `Resuming queue ${queueTypeToName(queueData.type)} because weight is high (${
                        decision.priority
                    }/${totalWeightAcrossQueues})`,
                );
                actionsApi.resumeProduction(queueData.type);
            }
        }
    }

    private static getPrioritiesForBuildingOptions(
        options: TechnoRules[],
        unitTypeRequests: Map<string, UnitRequest>,
    ): TechnoRulesWithPriority[] {
        let priorityQueue: TechnoRulesWithPriority[] = [];
        options.forEach((option) => {
            const priority = unitTypeRequests.get(option.name)?.priority ?? 0;
            if (priority > 0) {
                priorityQueue.push({ unit: option, priority });
            }
        });

        priorityQueue = priorityQueue.sort((a, b) => a.priority - b.priority);
        return priorityQueue;
    }

    public getGlobalDebugText(gameApi: GameApi, productionApi: ProductionApi) {
        const productionState = QUEUES.reduce((prev, queueType) => {
            if (productionApi.getQueueData(queueType).size === 0) {
                return prev;
            }
            const paused = productionApi.getQueueData(queueType).status === QueueStatus.OnHold;
            return (
                prev +
                " [" +
                queueTypeToName(queueType) +
                (paused ? " PAUSED" : "") +
                ": " +
                productionApi
                    .getQueueData(queueType)
                    .items.map((item) => item.rules.name + (item.quantity > 1 ? "x" + item.quantity : "")) +
                "]"
            );
        }, "");

        const queueStates = this.queueStates
            .filter((queueState) => queueState.items.length > 0)
            .map((queueState) => {
                const queueString = queueState.items
                    .map((item) => item.unit.name + "(" + Math.round(item.priority * 10) / 10 + ")")
                    .join(", ");
                return `${queueTypeToName(queueState.queue)} Prios: ${queueString}\n`;
            })
            .join("");

        return `Production: ${productionState}\n${queueStates}`;
    }
}
