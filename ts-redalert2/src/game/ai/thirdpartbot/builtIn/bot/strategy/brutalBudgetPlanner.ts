import { QueueStatus, QueueType, TechnoRules } from "../../game-api";
import { SupabotContext } from "../logic/common/context";
import { getVisibleResourcePatches } from "../logic/building/baseStretchPlacement";
import { getEnemyMovementSummary, getKnownEnemyBuildings } from "../logic/common/enemyIntel";
import { evaluateOpponentDoctrine } from "../logic/common/opponentDoctrine";
import { isSovietCountry } from "./basicInfantryBudget";
import type { BrutalCampaignPlan } from "./campaignPlan";
import { readStrategicSituation } from "./nationalComposition";
import { sp } from "./params";
import { readBrutalGameState, type BrutalGameState } from "./brutalGameStateModel";
import { scoreDevelopmentOptions, type UnitCosts } from "./brutalDecisionEngine";

/**
 * Brutal development-first budget brain (`发展发展和发展`).
 *
 * Owns exactly one question per tick: what is the next thing the base should
 * start (building or vehicle) while no defense is being scheduled, and should
 * military vehicle spending pause so the development gap gets fed? Missions
 * keep their own tactical autonomy; this planner only routes the budget.
 *
 * Numbers come from the verified 1.006 rules economy, not per-match tuning:
 * - One full-power War Factory line burns 25 credits/game-second; one yellow
 *   miner returns ~10 credits/game-second → keep `MINERS_PER_FACTORY_LINE`
 *   miners per line (`红警1006高手战术与AI规则.pdf` §2.2). Power margins keep
 *   flowing through the existing campaign power investment path; the planner
 *   does not duplicate that decision.
 * - Wounded veterans are free armor after a Service Depot visit → queue a depot
 *   once `DEPOT_DAMAGED_COUNT` damaged core vehicles exist (V2 hire/payback).
 */
export const BUDGET_PRIORITY = 135;

const MINERS_PER_FACTORY_LINE = 2.5;
const MINER_TARGET_CAP = 6;
const DAMAGED_HP_RATIO = 0.7;
const DEPOT_DAMAGED_COUNT = 2;
const FACTORY_LIMIT = 3;
const FACTORY_2_MINERS = 4;
const FACTORY_3_MINERS = 6;
const CORE_VEHICLES = new Set(["MTNK", "HTNK", "MGTK", "APOC", "SREF"]);
const ENEMY_BALL_NEAR_RADIUS = 38;
const MINER_GAP_BONUS_CAP = 2;
const STABILITY_TICK = 5400;
const ARMOR_MARGIN = 2;
/** Mirror-race structure valve: below this many physical miners a 2000-credit structure is the
 * tank missing from the clash; at or above it the economy already feeds both lines (measured:
 * mirror winners boom from 5 miners, mirror losers boom from 2-3). */
const MIRRORED_BOOM_VALVE_MINERS = 4;
const LIQUIDITY_RESERVE = 400;

export interface BrutalBudgetPlan {
    /** Force this name as the next Structures-queue item when the queue goes idle. */
    structuresName?: string;
    /** Force this name as the next Vehicles-queue item when the queue goes idle. */
    vehiclesName?: string;
    reasons: string[];
}

export interface BrutalBudgetContextExtras {
    /** Name of the most recently started Vehicles-queue item; the budget alternates development with armor. */
    lastVehicleStartName?: string;
}

const isCoreVehicle = (name: string) => CORE_VEHICLES.has(name);

export function computeBrutalBudget(context: SupabotContext, campaign: BrutalCampaignPlan | undefined,
    extras?: BrutalBudgetContextExtras): BrutalBudgetPlan | undefined {
    const { game, player } = context;
    if (context.difficulty !== "brutal") return undefined;
    // While defense owns the schedule the budget brain stays out; no plan == no override.
    if (campaign?.homeThreat || campaign?.intent === "defend" || campaign?.intent === "recover") return undefined;

    const playerData = game.getPlayerData(player.name);
    const situation = readStrategicSituation(game, playerData);
    const soviet = isSovietCountry(playerData.country?.name);
    const minerName = soviet ? "HARV" : "CMIN";
    const refineryName = soviet ? "NAREFN" : "GAREFN";
    const depotName = soviet ? "NADEPT" : "GADEPT";
    const factoryName = soviet ? "NAWEAP" : "GAWEAP";

    const production = player.production;
    const structuresQueue = production.getQueueData(QueueType.Structures);
    const vehiclesQueue = production.getQueueData(QueueType.Vehicles);
    const structuresOptions = production.getAvailableObjects(QueueType.Structures);
    const vehicleOptions = production.getAvailableObjects(QueueType.Vehicles);
    const queuedBuildings = new Set(structuresQueue.items.map(item => item.rules.name));
    const queuedMiners = vehiclesQueue.items.filter(item => item.rules.name === minerName).length;

    // === Global state snapshot (all features the scores consume) ===
    const start = playerData.startLocation;
    const doctrine = game.getPlayers ? evaluateOpponentDoctrine(game, playerData.name) : undefined;
    const enemyMainBallSummary = game.getPlayers && start ? getEnemyMovementSummary(game, playerData.name).mainArmy : undefined;
    const pretendEnemyMainBall = enemyMainBallSummary ? {
        centroid: enemyMainBallSummary.centroid,
        projectedPos: enemyMainBallSummary.projectedPos,
        count: enemyMainBallSummary.count,
        velocity: enemyMainBallSummary.velocity as any,
    } : undefined;
    const armorCount = ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].reduce((sum, name) => sum + (situation.own[name] ?? 0), 0);
    const knownEnemyArmor = game.getPlayers ? Math.max(situation.enemy.vehicles, doctrine ? doctrine.enemyTankCount : 0) : situation.enemy.vehicles;
    const oreAvailable = !game.mapApi?.getAllTilesResourceData ||
        (game.mapApi.getAllTilesResourceData().some(resource => (resource.ore > 0 || resource.gems > 0) &&
            (!game.mapApi.isVisibleTile || game.mapApi.isVisibleTile(resource.tile, playerData.name))) ?? true);
    const siegeRadius = sp(game, player.name, 'pressure.minerSiegeRadius');
    const underSiege = !!start && game.getVisibleUnits(player.name, "enemy", rules => rules.isSelectableCombatant && !rules.harvester)
        .some(id => {
            const unit = game.getUnitData(id);
            return !!unit?.tile && (unit.tile.rx - start.x) ** 2 + (unit.tile.ry - start.y) ** 2 <= siegeRadius ** 2;
        });
    const rememberedDefences = typeof game.getUnitData === "function" ? getKnownEnemyBuildings(game, playerData.name).filter(defence => defence.isArmedDefense) : [];
    const resourceData = game.mapApi?.getAllTilesResourceData?.();
    const contestedOre = rememberedDefences.length > 0 &&
        (!resourceData || getVisibleResourcePatches(game, playerData).some(patch => patch.oreValue + patch.gemValue >= 1000 &&
            rememberedDefences.some(defence =>
                Math.hypot(defence.tile.rx - patch.center.x, defence.tile.ry - patch.center.y) <=
                (defence.name === "GTGCAN" ? 18 : 12))));
    const patches = getVisibleResourcePatches(game, playerData);
    const bestOpenPatch = patches
        .filter(patch => !patch.isServed && patch.oreValue + patch.gemValue >= 1000 && patch.distToRefinery <= 18)
        .sort((a, b) => (b.oreValue + b.gemValue) - (a.oreValue + a.gemValue))[0];

    const state: BrutalGameState = {
        tick: game.getCurrentTick(),
        credits: playerData.credits,
        incomePerTick: campaign?.incomePerTick ?? 0,
        soviet,
        miners: situation.harvesters + queuedMiners,
        refineries: (situation.own.GAREFN ?? 0) + (situation.own.NAREFN ?? 0),
        factories: (situation.own.GAWEAP ?? 0) + (situation.own.NAWEAP ?? 0),
        depots: (situation.own.GADEPT ?? 0) + (situation.own.NADEPT ?? 0),
        oreAvailable,
        servedOreValue: patches.filter(patch => patch.isServed).reduce((sum, patch) => sum + patch.oreValue + patch.gemValue, 0),
        openOreValue: patches.filter(patch => !patch.isServed).reduce((sum, patch) => sum + patch.oreValue + patch.gemValue, 0),
        bestOpenPatch,
        armorCount,
        infantryCount: situation.own.E1 ?? situation.own.E2 ?? 0,
        dogCount: (situation.own.DOG ?? 0) + (situation.own.ADOG ?? 0),
        aaCount: (situation.own.FV ?? 0) + (situation.own.HTK ?? 0),
        airCount: (situation.own.BEAG ?? 0) + (situation.own.ORCA ?? 0) + (situation.own.ZEP ?? 0),
        ...((): { damagedCoreCount: number; damagedArmorValueEstimate: number } => {
            const damaged = game
                .getVisibleUnits(player.name, "self", rules => CORE_VEHICLES.has(rules.name))
                .map(id => ((game.getUnitData?.(id) ?? game.getGameObjectData?.(id)) as any))
                .filter((unit): unit is NonNullable<typeof unit> => !!unit && (typeof unit.hitPoints === "number" && typeof unit.maxHitPoints === "number" &&
                    unit.maxHitPoints > 0 && unit.hitPoints < unit.maxHitPoints * 0.7 || unit.hasActiveParasite === true));
            return {
                damagedCoreCount: damaged.length,
                damagedArmorValueEstimate: damaged.reduce((sum, unit) =>
                    sum + (unit.hasActiveParasite ? (unit.rules.cost ?? 900) : (1 - unit.hitPoints! / unit.maxHitPoints!) * (unit.rules.cost ?? 900)), 0),
            };
        })(),
        enemyArmorKnown: knownEnemyArmor,
        enemyInfantryCount: situation.enemy.infantry,
        enemyAirKnown: situation.enemy.aircraft,
        enemyMinerCount: doctrine?.enemyMinerCount ?? 0,
        enemyMainBall: pretendEnemyMainBall,
        doctrine,
        situation,
    };
    if (!state.factories) return undefined; // The opening chain is handled by the existing build order.

    // === Formula gates (measured, not scene rules) ===
    // 1. Military-first liquidity: any forced purchase must leave the next main tank buyable
    //    (`发展不打断主战节奏`); survival against the known enemy armor comes from intel, and
    //    the engine's expected-value terms decide whether the purchase is worth it at all.
    const stability = state.tick >= STABILITY_TICK && knownEnemyArmor <= armorCount + ARMOR_MARGIN;
    if (!stability) return undefined;
    // Mirror race (`势均力敌时不眨眼`): in same-faction games a big structure queued before the
    // mining lines carry the economy is precisely the tanks missing from the deciding clash.
    // The ladder/miner boom stays on; big structures hold until physical miners reach the valve.
    const mirrorRace = !!game.getPlayers?.()?.some(name => name !== player.name &&
        !game.areAlliedPlayers(player.name, name) && isSovietCountry(game.getPlayerData(name).country?.name) === soviet);
    const enemyBallNear = !!pretendEnemyMainBall && !!start && pretendEnemyMainBall.count >= 2 &&
        pretendEnemyMainBall.projectedPos.distanceTo(start) <= ENEMY_BALL_NEAR_RADIUS;
    const punishRush = doctrine?.doctrine === "rush_punish_greed";
    const tankCost = vehicleOptions.find(option => ["MTNK", "HTNK"].includes(option.name))?.cost ?? 900;
    const canAffordAfterPurchase = (cost: number) => playerData.credits >= cost + tankCost + LIQUIDITY_RESERVE;
    const costs: UnitCosts = {
        minerCost: vehicleOptions.find(option => option.name === minerName)?.cost ?? 1400,
        refineryCost: structuresOptions.find(option => option.name === refineryName)?.cost ?? 2000,
        depotCost: structuresOptions.find(option => option.name === depotName)?.cost ?? 2000,
        factoryCost: structuresOptions.find(option => option.name === factoryName)?.cost ?? 2000,
        tankCost,
    };
    const options = scoreDevelopmentOptions(state, costs);
    const sideName = (kind: "miner" | "refinery" | "depot" | "factory") =>
        kind === "miner" ? minerName : kind === "refinery" ? refineryName : kind === "depot" ? depotName : factoryName;
    const reasonPrefix = "budget-engine";

    const plan: BrutalBudgetPlan = { reasons: options.map(option => `${reasonPrefix}:${option.kind}=${option.expectedNetGain.toFixed(0)}`) };

    // Vehicles: best expected-value miner option, gated by measured fight-rhythm rules.
    // A broken mining line is the one purchase that bypasses the liquidity reserve
    // (`矿车断粮优先补`): when miners fall below one per refinery (floor two), the tank reserve
    // itself is the poverty loop — every income window gets eaten at tank price and the
    // replacement miner never funds; count physical miners only, since a queued-but-stuck
    // miner is exactly the unfunded slot this rule exists to break through.
    // Threat vetoes below stay armed.
    const minerOption = options.find(option => option.kind === "miner");
    // Exhausted mirror mining line: in same-faction mirrors the long attrition war still locks
    // harvesters at two after the first clash (measured big-map autopsy); below three miners the
    // replacement is survival spending again, armor ladder notwithstanding.
    const exhaustedMirrorMining = mirrorRace && !soviet && state.tick >= sp(game, player.name, 'assault.lateGameTick') &&
        situation.harvesters <= sp(game, player.name, 'economy.thirdMinerPreviousCount');
    const minerShortfall = state.oreAvailable && (situation.harvesters < Math.max(2, state.refineries) || exhaustedMirrorMining);
    const alternatesToMiner = minerShortfall || extras?.lastVehicleStartName !== minerName;
    if (minerOption && minerOption.expectedNetGain > 0 && alternatesToMiner &&
        (minerShortfall || canAffordAfterPurchase(costs.minerCost)) && !underSiege && !contestedOre && !enemyBallNear && !punishRush &&
        !(state.enemyAirKnown > 0 && state.aaCount < state.enemyAirKnown) &&
        vehicleOptions.some(option => option.name === minerName)) {
        plan.vehiclesName = minerName;
        plan.reasons.push(minerShortfall ? `${reasonPrefix}:miner-shortfall<${Math.max(2, state.refineries)}` : `${reasonPrefix}:${minerOption.reason}`);
    }


    // Structures: best positive-scoring structure option, gated by availability, queued state
    // and the same liquidity discipline.
    for (const option of options) {
        if (option.kind === "miner") continue;
        if (mirrorRace && situation.harvesters < MIRRORED_BOOM_VALVE_MINERS) continue;
        const name = sideName(option.kind);
        if (option.expectedNetGain <= 0 || queuedBuildings.has(name) || !canAffordAfterPurchase(
            option.kind === "refinery" ? costs.refineryCost : option.kind === "depot" ? costs.depotCost : costs.factoryCost)) continue;
        if (!structuresOptions.some(rules => rules.name === name)) continue;
        if (option.kind === "refinery" && contestedOre) continue;
        if ((option.kind === "factory" || option.kind === "depot") && (punishRush || enemyBallNear || underSiege)) continue;
        plan.structuresName = name;
        plan.reasons.push(`${reasonPrefix}:${option.reason}`);
        break;
    }

    return plan;
}
